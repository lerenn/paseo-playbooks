import { describe, expect, it, vi } from "vitest";
import { answerLost, block, history, playbook, RESULT, setup } from "../test/step-host-fixture";

import type { Playbook, Role, Step } from "../shared/types";
import { remoteStepSystemPrompt } from "./prompts";
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type Ctx = Awaited<ReturnType<typeof setup>>;
const REUSE = playbook({ retries: 3 }).replace("prompt:", "reentry: { reuse_agent: true }, prompt:");
const GATE = `
title: Release
steps:
  - id: ship
    gate: { question: "Ship it?", decider: { by: role, role: reviewer, agent: { tier: gpu } } }
`;
const text = (agent: { sent: string[] }, index = -1) => agent.sent.at(index)!;

/** From now on a prompt to an agent of the host never leaves the plugin, which waits. `repair` ends that; `sending` tells that one was tried. */
function holdPrompts(remote: Ctx["remote"], hold = (_text: string) => true) {
  const original = remote.api.agents.ref;
  const create = remote.create.getMockImplementation()!;
  const state = { sending: false };
  const held = (send: (text: string) => Promise<void>) => (prompt: string) => (hold(prompt) ? ((state.sending = true), new Promise<never>(() => undefined)) : send(prompt));
  remote.api.agents.ref = (id: string) => ({ ...original(id), send: held(original(id).send) });
  remote.create.mockImplementation(async (options) => {
    const agent = await create(options);
    return { ...agent, send: held(agent.send) };
  });
  return { state, repair: () => {
    remote.api.agents.ref = original;
    remote.create.mockImplementation(create);
  } };
}
/** A first attempt that said `first` and that the manager called a failure: the step is ready to go on with the same agent. */
async function reentered(first: Record<string, unknown>) {
  const ctx = await setup({ source: REUSE });
  await ctx.runtime.startStep("m", "run_x", "work", "");
  ctx.remote.end("remote-1", block(first));
  await ctx.settled("reported");
  await ctx.runtime.completeStep("m", "run_x", "work", { outcome: "failure" });
  await ctx.settled("ready");
  return ctx;
}
/** The plugin stops while `act` waits for the host to take its prompt, and comes back. */
async function cutWhile(ctx: Ctx, act: () => Promise<unknown>) {
  const { state, repair } = holdPrompts(ctx.remote);
  void act().catch(() => undefined);
  await vi.waitFor(() => expect(state.sending).toBe(true));
  await ctx.runtime.dispose();
  repair();
}

describe("a prompt the plugin saved and did not send before it stopped", () => {
  it("N1: a reused agent's old result does not answer the new attempt; the prompt is sent", async () => {
    const ctx = await reentered({ ...RESULT, summary: "attempt 1" });
    const { runtime, remote, open, step, settled } = ctx;
    await cutWhile(ctx, () => runtime.startStep("m", "run_x", "work", ""));
    expect(step().attempts).toHaveLength(2);
    await open();
    const agent = remote.agents.get("remote-1")!;
    await vi.waitFor(() => expect(agent.sent).toHaveLength(2));
    await wait(60);
    expect(step()).toMatchObject({ status: "running", attempts: [{}, { report: null }] });
    expect(text(agent)).toMatch(/This is attempt 2 of this step/);
    remote.end("remote-1", block({ ...RESULT, summary: "attempt 2" }));
    await settled("reported");
    expect(step().attempts.map((attempt) => attempt.report?.summary)).toEqual(["attempt 1", "attempt 2"]);
    expect(agent.sent).toHaveLength(2);
  });

  it("N5: a saved nudge is not answered by the result before it; it is sent", async () => {
    const ctx = await setup();
    const { runtime, remote, open, step, settled, store } = ctx;
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block({ ...RESULT, summary: "before the nudge" }));
    await settled("reported");
    await cutWhile(ctx, () => runtime.nudgeStep("run_x", "work", "One more thing"));
    expect(step().status).toBe("running");
    await open();
    const agent = remote.agents.get("remote-1")!;
    await vi.waitFor(() => expect(agent.sent).toHaveLength(2));
    await wait(60);
    expect(history(store, "step_reported")).toHaveLength(1);
    expect(text(agent)).toContain("One more thing");
    remote.end("remote-1", block({ ...RESULT, summary: "after it" }));
    await vi.waitFor(() => expect(step()).toMatchObject({ status: "reported", attempts: [{ report: { summary: "after it" } }] }));
  });

  it("is sent to a fresh agent, which had nothing to do", async () => {
    const ctx = await setup();
    await cutWhile(ctx, () => ctx.runtime.startStep("m", "run_x", "work", ""));
    await ctx.open();
    await vi.waitFor(() => expect(ctx.remote.agents.get("remote-1")!.sent).toHaveLength(1));
    expect(text(ctx.remote.agents.get("remote-1")!)).toContain("Work in /home/me/repo");
    ctx.remote.end("remote-1", block(RESULT));
    await ctx.settled("reported");
    expect(ctx.step().attempts[0]!.report).toMatchObject({ outcome: "success" });
    expect(ctx.remote.create).toHaveBeenCalledTimes(1);
  });

  it("is sent to the agent of another model, once the one before it stopped", async () => {
    const ctx = await setup();
    await ctx.runtime.startStep("m", "run_x", "work", "");
    await cutWhile(ctx, () => ctx.runtime.nudgeStep("run_x", "work", "Go on", false, { target: "claude/remote-only" }));
    expect(ctx.step().attempts[0]!.agentId).toBe("remote-2");
    await ctx.open();
    const agent = ctx.remote.agents.get("remote-2")!;
    await vi.waitFor(() => expect(agent.sent).toHaveLength(1));
    expect(text(agent)).toMatch(/remote-1.*Message from the Playbook Manager:\nGo on/s);
    expect(ctx.remote.agents.get("remote-1")!.status).toBe("idle");
  });

  it("is sent to a gate's decider", async () => {
    const ctx = await setup({ source: GATE });
    const { state, repair } = holdPrompts(ctx.remote);
    await ctx.runtime.requestGate("m", "run_x", "ship", "Ship 1.2?", "");
    await vi.waitFor(() => expect(state.sending).toBe(true));
    await ctx.runtime.dispose();
    repair();
    await ctx.open();
    const agent = ctx.remote.agents.get("remote-1")!;
    await vi.waitFor(() => expect(agent.sent).toHaveLength(1));
    expect(text(agent)).toContain("Ship 1.2?");
    expect(text(agent)).not.toMatch(/without a usable decision/);
    ctx.remote.end("remote-1", block({ decision: "approved", comment: "Fine" }));
    await vi.waitFor(() => expect(ctx.store.get("run_x")!.gates[0]!.status).toBe("approved"));
    expect(ctx.remote.create).toHaveBeenCalledTimes(1);
  });

  it("is not sent again when the host has it, and its own result counts", async () => {
    const ctx = await reentered({ ...RESULT, summary: "attempt 1" });
    const { runtime, remote, open, settled, step } = ctx;
    // It arrives, and the plugin stops before it hears that.
    const original = remote.api.agents.ref;
    let arrived = false;
    remote.api.agents.ref = (id: string) => ({ ...original(id), send: async (prompt: string) => {
      await original(id).send(prompt);
      arrived = true;
      await new Promise(() => undefined);
    } });
    void runtime.startStep("m", "run_x", "work", "").catch(() => undefined);
    await vi.waitFor(() => expect(arrived).toBe(true));
    await runtime.dispose();
    remote.api.agents.ref = original;
    remote.end("remote-1", block({ ...RESULT, summary: "attempt 2" }));
    await open();
    await settled("reported");
    expect(remote.agents.get("remote-1")!.sent).toHaveLength(2);
    expect(step().attempts[1]!.report).toMatchObject({ summary: "attempt 2" });
    expect(step().attempts[1]!.owed).toBeUndefined();
  });

  it("waits while the conversation cannot be read, and fails the step under the usual limit", async () => {
    const ctx = await reentered({ ...RESULT, summary: "attempt 1" });
    await cutWhile(ctx, () => ctx.runtime.startStep("m", "run_x", "work", ""));
    ctx.remote.state.onTimeline = async () => {
      throw new Error("timeline is unavailable");
    };
    await ctx.open();
    await ctx.settled("reported");
    expect(ctx.step().attempts[1]!.report).toMatchObject({ outcome: "failure", summary: expect.stringMatching(/lost contact.*timeline is unavailable/) });
    expect(ctx.remote.agents.get("remote-1")!.sent).toHaveLength(1);
  });

  it("is not sent while the run is paused, only once it goes on", async () => {
    const ctx = await setup();
    await cutWhile(ctx, () => ctx.runtime.startStep("m", "run_x", "work", ""));
    const next = await ctx.reopen((saved) => void Object.assign(saved, { pausedAt: new Date().toISOString() }));
    await wait(80);
    expect(ctx.remote.agents.get("remote-1")!.sent).toHaveLength(0);
    expect(next.store.get("run_x")!.steps.work!.status).toBe("running");
    await next.store.mutate("run_x", (run) => void (run.pausedAt = null));
    await vi.waitFor(() => expect(ctx.remote.agents.get("remote-1")!.sent).toHaveLength(1));
  });
});

describe("a prompt whose answer was lost", () => {
  it("a nudge that did not arrive is sent again, and the result before it is not taken for its answer", async () => {
    const { runtime, remote, step, settled, store } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block({ ...RESULT, summary: "before" }));
    await settled("reported");
    const original = remote.api.agents.ref;
    remote.api.agents.ref = (id: string) => ({ ...original(id), send: async () => {
      remote.api.agents.ref = original;
      throw answerLost();
    } });
    await expect(runtime.nudgeStep("run_x", "work", "One more thing")).rejects.toThrow(/sends it again.*do not repeat it/s);
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.sent).toHaveLength(2));
    expect(step()).toMatchObject({ status: "running" });
    expect(history(store, "step_reported")).toHaveLength(1);
    expect(history(store, "remote_prompt_resent")).toHaveLength(1);
  });

  it("a nudge the host refuses gives the step back as it was, without reading its old result", async () => {
    const { runtime, remote, step, settled, store } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    const before = structuredClone(step());
    remote.agents.get("remote-1")!.refuses = "sendAgentMessage rejected";
    await expect(runtime.nudgeStep("run_x", "work", "Also the docs")).rejects.toThrow(/rejected/);
    await wait(60);
    expect(step()).toEqual(before);
    expect(history(store, "step_reported")).toHaveLength(1);
  });
});

describe("what the mark leaves behind", () => {
  it("is cleared once the host has the prompt, and a run saved without it is treated as before", async () => {
    const { runtime, remote, reopen, step } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    expect(step().attempts[0]).not.toHaveProperty("owed");
    remote.end("remote-1", block(RESULT));
    await runtime.dispose();
    const next = await reopen((saved) => {
      const work = (saved as unknown as { steps: { work: { status: string; attempts: Array<Record<string, unknown>> } } }).steps.work;
      work.status = "running";
      Object.assign(work.attempts[0]!, { endedAt: null, report: null, turnEnd: null });
      delete work.attempts[0]!.prompts;
    });
    await vi.waitFor(() => expect(next.store.get("run_x")!.steps.work!.status).toBe("reported"));
    expect(remote.agents.get("remote-1")!.sent).toHaveLength(1);
  });

  it("a local attempt has none of it", async () => {
    const { runtime, step, local } = await setup({ source: playbook({ tier: "here" }) });
    await runtime.startStep("m", "run_x", "work", "");
    expect(step().attempts[0]).not.toHaveProperty("owed");
    expect(step().attempts[0]).not.toHaveProperty("prompts");
    expect(local.agents.get(step().attempts[0]!.agentId)!.sent.join()).not.toContain("[playbooks prompt");
  });
});

describe("role resources on another host", () => {
  it("points the agent at the files of the host's checkout", () => {
    const role = { id: "worker", title: "Worker", instructions: "Work.", resources: [{ kind: "skill", name: "links", folder: ".paseo/plugins/playbooks/profiles/docs", description: "Check links", digest: "0" }] } as unknown as Role;
    const step = { id: "work", outcomes: ["success"], outputs: {} } as unknown as Step;
    const prompt = remoteStepSystemPrompt({ title: "Release" } as unknown as Playbook, step, role, { serverId: "gpu", cwd: "/srv/repo" });
    expect(prompt).toContain("- skill links: Check links (/srv/repo/.paseo/plugins/playbooks/profiles/docs/skills/links/SKILL.md)");
  });
});
