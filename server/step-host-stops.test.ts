import { describe, expect, it, vi } from "vitest";
import { block, history, playbook, RESULT, setup } from "../test/step-host-fixture";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type Ctx = Awaited<ReturnType<typeof setup>>;
const FAILED = { outcome: "failure", summary: "no", branch: null, outputs: {} };
const atWork = ({ agents }: Ctx["remote"]) => [...agents.values()].filter((agent) => agent.status === "running" && !agent.archivedAt).map((agent) => agent.id);
const working = async (options: Parameters<typeof setup>[0] = {}) => {
  const ctx = await setup(options);
  await ctx.runtime.startStep("m", "run_x", "work", "");
  await vi.waitFor(() => expect(ctx.remote.agents.get("remote-1")!.finish).toHaveLength(1));
  return ctx;
};
/** The plugin gave up a first attempt whose agent does not stop: its host is back, and the agent still works. */
async function givenUp(options: Parameters<typeof setup>[0] = {}) {
  const ctx = await working(options);
  ctx.remote.state.ignoreStops = true;
  ctx.remote.drop("connection lost");
  await ctx.settled("reported");
  ctx.remote.state.down = null;
  await ctx.runtime.completeStep("m", "run_x", "work", { outcome: "failure" });
  await ctx.settled("ready");
  expect(atWork(ctx.remote)).toEqual(["remote-1"]);
  return ctx;
}

describe("R1: an agent whose stop its host did not confirm", () => {
  it("is asked again until it stopped, with one line for each in the history", async () => {
    const { runtime, store, remote } = await working();
    remote.state.down = "host is asleep";
    await runtime.cancelRun("run_x", "stop", null);
    await vi.waitFor(() => expect(history(store, "remote_agent_left")).toHaveLength(1));
    await wait(80);
    expect(history(store, "remote_agent_left")).toEqual([expect.stringMatching(/remote-1 on host "srv_gpu".*host is asleep/)]);
    expect(store.get("run_x")!.remoteStops).toMatchObject([{ agentId: "remote-1" }]);
    remote.state.down = null;
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.archivedAt).toBe("now"));
    await vi.waitFor(() => expect(store.get("run_x")!.remoteStops).toBeUndefined());
    expect(history(store, "remote_agent_stopped")).toEqual([expect.stringMatching(/remote-1 on host "srv_gpu"/)]);
  });

  it("is not taken for stopped when it goes on after its host said yes", async () => {
    const { runtime, store, remote } = await working();
    remote.state.ignoreStops = true;
    await runtime.cancelRun("run_x", "stop", null);
    await vi.waitFor(() => expect(history(store, "remote_agent_left")).toHaveLength(1));
    expect(store.get("run_x")!.remoteStops).toHaveLength(1);
    remote.state.ignoreStops = false;
    await vi.waitFor(() => expect(atWork(remote)).toEqual([]));
  });

  it("counts as stopped when its host does not know it", async () => {
    const { runtime, store, remote } = await working();
    remote.agents.delete("remote-1");
    await runtime.cancelRun("run_x", "stop", null);
    await vi.waitFor(() => expect(store.get("run_x")!.remoteStops).toBeUndefined());
    expect(history(store, "remote_agent_left")).toEqual([]);
  });

  it("is asked for 24 hours, then only when the plugin starts", async () => {
    const { runtime, remote, reopen } = await working();
    remote.state.down = "host is asleep";
    await runtime.cancelRun("run_x", "stop", null);
    await runtime.dispose();
    const refreshes = vi.fn(async () => undefined);
    remote.state.onRefresh = refreshes;
    const next = await reopen((saved) => {
      for (const stop of (saved as unknown as { remoteStops: Array<{ since?: string }> }).remoteStops) stop.since = new Date(Date.now() - 25 * 3_600_000).toISOString();
    });
    await vi.waitFor(() => expect(refreshes).toHaveBeenCalled());
    await wait(60);
    const asked = refreshes.mock.calls.length;
    await wait(100);
    expect(refreshes.mock.calls.length).toBe(asked);
    remote.state.down = null;
    await next.runtime.dispose();
    await reopen(() => undefined);
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.archivedAt).toBe("now"));
  });

  it("is asked no more once the plugin stops", async () => {
    const { runtime, remote } = await working();
    remote.state.down = "host is asleep";
    await runtime.cancelRun("run_x", "stop", null);
    await wait(30);
    await runtime.dispose();
    const refreshes = vi.fn(async () => undefined);
    remote.state.onRefresh = refreshes;
    await wait(80);
    expect(refreshes).not.toHaveBeenCalled();
  });

  it("is left alone when it is nudged to go on meanwhile", async () => {
    const { runtime, remote, store, step, settled } = await working();
    remote.state.ignoreStops = true;
    remote.drop("connection lost");
    await settled("reported");
    remote.state.down = null;
    await vi.waitFor(() => expect(store.get("run_x")!.remoteStops).toHaveLength(1));
    // The manager saw that the agent works, and has it go on.
    await runtime.nudgeStep("run_x", "work", "Go on");
    remote.state.ignoreStops = false;
    await wait(100);
    expect(remote.agents.get("remote-1")!.reloads).toBe(0);
    expect(atWork(remote)).toEqual(["remote-1"]);
    expect(step().status).toBe("running");
    expect(store.get("run_x")!.remoteStops).toBeUndefined();
  });
});

describe("R2: never two agents of one step in one checkout", () => {
  it("a start is refused while the agent before it works, and made once that one stopped", async () => {
    const { runtime, store, remote, step } = await givenUp();
    await expect(runtime.startStep("m", "run_x", "work", "")).rejects.toThrow(/agent remote-1.*still.*\/home\/me\/repo on host "srv_gpu".*stop or archive it there/s);
    expect(step()).toMatchObject({ status: "ready" });
    expect(step().attempts).toHaveLength(1);
    expect(remote.create).toHaveBeenCalledTimes(1);
    expect(store.get("run_x")!.remoteStops).toMatchObject([{ agentId: "remote-1" }]);
    remote.state.ignoreStops = false;
    await vi.waitFor(() => expect(atWork(remote)).toEqual([]));
    await runtime.startStep("m", "run_x", "work", "");
    expect(atWork(remote)).toEqual(["remote-2"]);
  });

  it.each([["with a manager", undefined], ["with none", "none"]])("the plugin waits with its own start, tells once, and starts when it can (%s)", async (_name, mode) => {
    const { runtime, remote, local, store, step } = await setup({ source: playbook({ retries: 3, ...(mode ? { mode } : {}) }), autoStart: true });
    await vi.waitFor(() => expect(remote.agents.get("remote-1")?.finish).toHaveLength(1));
    remote.state.ignoreStops = true;
    remote.drop("connection lost");
    await vi.waitFor(() => expect(history(store, "remote_agent_left")).toHaveLength(1));
    remote.state.down = null;
    if (!mode) await runtime.completeStep("m", "run_x", "work", { outcome: "failure" });
    await vi.waitFor(() => expect(history(store, "step_start_deferred")).toHaveLength(1));
    await wait(100);
    expect(store.get("run_x")!.status).toBe("running");
    expect(step()).toMatchObject({ status: "ready" });
    expect(remote.create).toHaveBeenCalledTimes(1);
    expect(history(store, "step_start_deferred")).toHaveLength(1);
    if (!mode) await vi.waitFor(() => expect([...local.agents.get("m")!.sent, ...store.get("run_x")!.inbox].filter((line) => /step "work" waits: agent remote-1.*still/.test(line))).toHaveLength(1));
    remote.state.ignoreStops = false;
    await vi.waitFor(() => expect(remote.create).toHaveBeenCalledTimes(2));
    expect(atWork(remote).length).toBeLessThan(2);
  });

  it("a move to another model fails the attempt, and archives the new agent, which got nothing", async () => {
    const { runtime, remote, step, store } = await working();
    remote.state.ignoreStops = true;
    const archive = vi.fn();
    const original = remote.api.agents.ref;
    remote.api.agents.ref = (id: string) => ({ ...original(id), archive: async () => {
      archive(id);
      if (id === "remote-2") remote.agents.get(id)!.archivedAt = "now";
    } });
    await expect(runtime.nudgeStep("run_x", "work", "", false, { target: "claude/remote-only" })).rejects.toThrow(/agent remote-1.*still/s);
    await vi.waitFor(() => expect(step()).toMatchObject({ status: "reported", attempts: [{ report: { outcome: "failure", summary: expect.stringMatching(/agent remote-1.*still/s) } }] }));
    expect(remote.agents.get("remote-2")!.sent).toEqual([]);
    await vi.waitFor(() => expect(remote.agents.get("remote-2")!.archivedAt).toBe("now"));
    expect(store.get("run_x")!.remoteStops!.map((stop) => stop.agentId)).toContain("remote-1");
  });

  it("a fallback does the same", async () => {
    const target = (model: string) => `    - { provider: ${model}, model: x, mode: bypassPermissions, host: { serverId: srv_gpu, cwd: /home/me/repo } }\n`;
    const { runtime, remote, step } = await setup({ defaults: `tiers:\n  gpu:\n${target("claude")}${target("codex")}` });
    await runtime.startStep("m", "run_x", "work", "");
    remote.state.ignoreStops = true;
    // Its turn failed for want of tokens, and something it started there goes on.
    remote.end("remote-1", "You've hit your weekly limit · resets 3pm");
    remote.agents.get("remote-1")!.status = "running";
    await vi.waitFor(() => expect(step()).toMatchObject({ status: "reported", attempts: [{ report: { summary: expect.stringMatching(/agent remote-1.*still/s) } }] }));
    expect(remote.agents.get("remote-2")!.sent).toEqual([]);
  });

  it("an agent that ended its turn does not hold a start when its host is briefly away, nor one in another checkout", async () => {
    const { runtime, remote, step, store, settled } = await working();
    remote.end("remote-1", block(FAILED));
    await settled("reported");
    await runtime.completeStep("m", "run_x", "work", { outcome: "failure" });
    remote.state.down = "connection lost";
    // Not a refusal: the attempt fails as for any host that is away, which the plugin retries.
    await expect(runtime.startStep("m", "run_x", "work", "")).rejects.toThrow(/cannot be reached|connection lost/);
    expect(step().attempts).toHaveLength(2);

    const other = await givenUp();
    await other.store.mutate("run_x", (run) => void (run.playbook.steps[0]!.agent.host = { serverId: "srv_gpu", cwd: "/home/me/other" }));
    await other.runtime.startStep("m", "run_x", "work", "");
    expect(other.remote.create).toHaveBeenCalledTimes(2);
    expect(store.get("run_x")!.status).toBe("running");
  });
});

describe("R3: a start that fails after its attempt was saved", () => {
  it.each(["step_reentry_fallback", "step_reentry_resumed"])("is followed or failed, never left alone (writing %s)", async (type) => {
    const source = playbook().replace("prompt:", "reentry: { reuse_agent: true }, prompt:");
    const { runtime, remote, store, step, settled } = await setup({ source });
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block(FAILED));
    await settled("reported");
    await runtime.completeStep("m", "run_x", "work", { outcome: "failure" });
    if (type === "step_reentry_fallback") remote.agents.get("remote-1")!.shown = { archivedAt: "now" };
    const mutate = store.mutate.bind(store);
    let failed = 0;
    store.mutate = (async (id: string, fn: (run: never) => unknown, options?: never) => mutate(id, (run) => {
      const events = run.history.length;
      const result = fn(run as never);
      if (run.history.slice(events).some((event) => event.type === type) && step().attempts.length === 2 && failed++ === 0) throw new Error("disk is full");
      return result;
    }, options)) as never;
    await runtime.startStep("m", "run_x", "work", "").catch(() => undefined);
    const id = step().attempts.at(-1)!.agentId;
    if (step().attempts.length === 1) return expect(step().status).toBe("ready");
    if (step().status === "running") {
      await vi.waitFor(() => expect(remote.agents.get(id)!.sent.length).toBeGreaterThan(0));
      remote.end(id, block(RESULT));
    }
    await settled("reported");
  });
});
