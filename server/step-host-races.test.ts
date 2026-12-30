import { describe, expect, it, vi } from "vitest";
import { answerLost, block, connectionLost, history, playbook, RESULT, setup } from "../test/step-host-fixture";

type Ctx = Awaited<ReturnType<typeof setup>>;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const turns = async (count: number) => {
  for (let n = 0; n < count; n++) await new Promise((resolve) => setImmediate(resolve));
};
const target = (model: string) => `    - { provider: ${model.split("/")[0]}, model: ${model.split("/")[1]}, mode: bypassPermissions, host: { serverId: srv_gpu, cwd: /home/me/repo } }\n`;
const TWO = `tiers:\n  gpu:\n${target("claude/one")}${target("codex/two")}`;
const LIMIT = "You've hit your weekly limit · resets 3pm";
const now = () => new Date().toISOString();

describe("R4: a nudge while the end of a turn is recorded", () => {
  it.each(Array.from({ length: 24 }, (_, n) => n))("is answered by its own turn, or refused (%i event-loop turns after the end)", async (delay) => {
    const { runtime, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    const agent = remote.agents.get("remote-1")!;
    agent.usage = { inputTokens: 1 };
    await vi.waitFor(() => expect(agent.finish).toHaveLength(1));
    remote.end("remote-1", block({ ...RESULT, summary: "old" }));
    await turns(delay);
    const nudged = await runtime.nudgeStep("run_x", "work", "One more thing").then(() => true, () => false);
    if (!nudged) return settled("reported");
    expect(agent.sent).toHaveLength(2);
    await wait(30);
    expect(step().status).toBe("running");
    remote.end("remote-1", block({ ...RESULT, summary: "new" }));
    await vi.waitFor(() => expect(step()).toMatchObject({ status: "reported", attempts: [{ report: { summary: "new" } }] }));
  });

  it("the same when the nudge is being saved as the result is checked", async () => {
    const { runtime, remote, step } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    const agent = remote.agents.get("remote-1")!;
    await vi.waitFor(() => expect(agent.finish).toHaveLength(1));
    let nudged: Promise<boolean> | null = null;
    // The last thing the plugin asks before it records: what the agent spent.
    remote.state.onRefresh = async () => {
      if (nudged || !agent.entries.some((entry) => entry.item.text.includes('"old"'))) return;
      nudged = runtime.nudgeStep("run_x", "work", "One more thing").then(() => true, () => false);
      // It is on its way to the disk.
      for (let n = 0; n < 12; n++) await Promise.resolve();
    };
    remote.end("remote-1", block({ ...RESULT, summary: "old" }));
    await vi.waitFor(() => expect(nudged).not.toBeNull());
    expect(await nudged).toBe(true);
    await wait(40);
    expect(agent.sent).toHaveLength(2);
    expect(step().status).toBe("running");
    remote.end("remote-1", block({ ...RESULT, summary: "new" }));
    await vi.waitFor(() => expect(step()).toMatchObject({ status: "reported", attempts: [{ report: { summary: "new" } }] }));
  });
});

/** What is queued in the store in between: it is on its way to the disk when the new agent is there. */
const between: Array<[string, (ctx: Ctx) => unknown]> = [
  ["a cancel", ({ runtime }) => runtime.cancelRun("run_x", "stop", null)],
  ["a complete_step", ({ runtime }) => runtime.completeStep("m", "run_x", "work", { outcome: "success", outputs: { branch: "feat/x" } })],
  ["a report", ({ store }) => store.mutate("run_x", (run) => void (run.steps.work!.attempts[0]!.report = { outcome: "success", summary: "done", outputs: { branch: "feat/x" } }))],
];
function atCreation(ctx: Ctx, act: (ctx: Ctx) => unknown) {
  const create = ctx.remote.create.getMockImplementation()!;
  const state: { acted: Promise<unknown> | null } = { acted: null };
  ctx.remote.create.mockImplementation(async (options) => {
    const agent = await create(options);
    state.acted ??= Promise.resolve(act(ctx)).catch((error: Error) => error);
    return agent;
  });
  return state;
}
const untouched = async (ctx: Ctx, state: { acted: Promise<unknown> | null }) => {
  await vi.waitFor(() => expect(state.acted).not.toBeNull());
  expect(await state.acted).not.toBeInstanceOf(Error);
  const work = structuredClone(ctx.step());
  await wait(60);
  expect(ctx.step().attempts[0]!.agentId).toBe("remote-1");
  expect(ctx.step()).toMatchObject({ status: work.status === "running" ? "reported" : work.status, attempts: [{ target: work.attempts[0]!.target }] });
  // R10: the agent that was to take over is archived on its host.
  await vi.waitFor(() => expect(ctx.remote.agents.get("remote-2")!.archivedAt).toBe("now"));
  expect(ctx.remote.agents.get("remote-2")!.sent).toEqual([]);
};

describe("R5 and R10: a step that changes while another agent is created for it", () => {
  it.each(between)("a fallback does not overwrite %s", async (name, act) => {
    const ctx = await setup({ defaults: TWO });
    await ctx.runtime.startStep("m", "run_x", "work", "");
    const state = atCreation(ctx, act);
    ctx.remote.end("remote-1", LIMIT);
    await untouched(ctx, state);
    if (name === "a cancel") expect(ctx.store.get("run_x")!.status).toBe("canceled");
    if (name === "a report") expect(ctx.step().attempts[0]!.report).toMatchObject({ summary: "done" });
  });

  it.each(between.filter(([name]) => name !== "a report"))("a move does not overwrite %s", async (_name, act) => {
    const ctx = await setup();
    await ctx.runtime.startStep("m", "run_x", "work", "");
    const state = atCreation(ctx, act);
    await expect(ctx.runtime.nudgeStep("run_x", "work", "", false, { target: "claude/remote-only" })).rejects.toThrow();
    await untouched(ctx, state);
  });

  it("a move does not take over from an agent that was itself replaced", async () => {
    const ctx = await setup();
    await ctx.runtime.startStep("m", "run_x", "work", "");
    const state = atCreation(ctx, ({ store }) => store.mutate("run_x", (run) => void (run.steps.work!.attempts[0]!.agentId = "remote-9")));
    await expect(ctx.runtime.nudgeStep("run_x", "work", "", false, { target: "claude/remote-only" })).rejects.toThrow(/changed/);
    await state.acted;
    expect(ctx.step().attempts[0]!.agentId).toBe("remote-9");
    await vi.waitFor(() => expect(ctx.remote.agents.get("remote-2")!.archivedAt).toBe("now"));
  });

  it("R10: the fresh agent of a refused reuse is archived when the step changed", async () => {
    const source = playbook().replace("prompt:", "reentry: { reuse_agent: true }, prompt:");
    const ctx = await setup({ source });
    await ctx.runtime.startStep("m", "run_x", "work", "");
    ctx.remote.end("remote-1", block({ outcome: "failure", summary: "no", branch: null, outputs: {} }));
    await ctx.settled("reported");
    await ctx.runtime.completeStep("m", "run_x", "work", { outcome: "failure" });
    ctx.remote.agents.get("remote-1")!.refuses = "session not found";
    const state = atCreation(ctx, ({ runtime }) => runtime.cancelRun("run_x", "stop", null));
    await expect(ctx.runtime.startStep("m", "run_x", "work", "")).rejects.toThrow();
    await state.acted;
    await vi.waitFor(() => expect(ctx.remote.agents.get("remote-2")!.archivedAt).toBe("now"));
    expect(ctx.remote.agents.get("remote-2")!.sent).toEqual([]);
    expect(ctx.store.get("run_x")!.status).toBe("canceled");
  });
});

describe("R8: the reminder to report", () => {
  const reminding = async (send: (original: (text: string) => Promise<void>, text: string) => Promise<void>) => {
    const ctx = await setup();
    await ctx.runtime.startStep("m", "run_x", "work", "");
    const original = ctx.remote.api.agents.ref;
    ctx.remote.api.agents.ref = (id: string) => ({ ...original(id), send: (text: string) => send(original(id).send, text) });
    ctx.remote.end("remote-1", "I think I am done.");
    return { ...ctx, agent: ctx.remote.agents.get("remote-1")!, repair: () => void (ctx.remote.api.agents.ref = original) };
  };

  it("is followed when its answer was lost: the result it brings counts", async () => {
    const { remote, agent, step } = await reminding(async (send, text) => {
      await send(text);
      throw answerLost();
    });
    await vi.waitFor(() => expect(agent.sent).toHaveLength(2));
    await wait(40);
    expect(step().status).toBe("running");
    remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(step()).toMatchObject({ status: "reported", attempts: [{ report: { outcome: "success" } }] }));
    expect(agent.sent).toHaveLength(2);
  });

  it("is sent again when it did not arrive, and the turn before it is not read twice", async () => {
    let lost = 0;
    const { agent, step, store } = await reminding(async (send, text) => {
      if (lost++ === 0) throw answerLost();
      await send(text);
    });
    await vi.waitFor(() => expect(agent.sent).toHaveLength(2));
    expect(agent.sent[1]).toMatch(/without a usable result.*\[playbooks prompt run_x\/work\/1\/2\]$/s);
    expect(step()).toMatchObject({ status: "running", attempts: [{ reminded: true }] });
    expect(history(store, "remote_result_refused")).toHaveLength(1);
  });

  it("that surely never left ends the step as before", async () => {
    const { step, settled } = await reminding(async () => Promise.reject(connectionLost()));
    await settled("reported");
    expect(step().attempts[0]!.report).toBeNull();
    expect(step().attempts[0]).not.toHaveProperty("owed");
  });
});
