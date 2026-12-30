import { describe, expect, it, vi } from "vitest";
import { block, connectionLost, history, HOST, playbook, REPORT, RESULT, setup } from "../test/step-host-fixture";

const REUSE = playbook().replace("prompt:", "reentry: { reuse_agent: true }, prompt:");
const FAILED = { outcome: "failure", summary: "tests fail", branch: null, outputs: {} };

/** A first attempt that failed after a normal turn; the step is ready again. */
async function secondAttempt(options: Parameters<typeof setup>[0] = {}) {
  const made = await setup({ source: REUSE, ...options });
  await made.runtime.startStep("m", "run_x", "work", "");
  made.remote.end("remote-1", block(FAILED));
  await made.settled("reported");
  await made.runtime.completeStep("m", "run_x", "work", { outcome: "failure" });
  await made.settled("ready");
  return { ...made, first: made.remote.agents.get("remote-1")!, start: () => made.runtime.startStep("m", "run_x", "work", "") };
}

describe("reentry.reuse_agent: true on a step on another host", () => {
  it("goes on in the idle conversation of the previous attempt", async () => {
    const { remote, local, store, step, settled, start, first } = await secondAttempt();
    expect(first.archivedAt).toBeNull();
    expect(await start()).toMatchObject({ agentId: "remote-1", attempt: 2 });
    expect(remote.create).toHaveBeenCalledTimes(1);
    expect(first.sent).toHaveLength(2);
    expect(first.sent[1]).toContain("This is attempt 2");
    expect(first.sent[1]).toMatch(/fenced.*json/s);
    expect(first.reloads).toBe(0);
    expect(step().attempts[1]).toMatchObject({ agentId: "remote-1", host: HOST, agents: [{ why: "reentry" }] });
    expect(history(store, "step_reentry_resumed")).toEqual(["attempt 2, agent remote-1"]);
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    // The result is the one of the second turn, and the first attempt keeps its own.
    expect(step().attempts.map((attempt) => attempt.report)).toMatchObject([{ outcome: "failure" }, REPORT]);
    expect(first.archivedAt).toBeNull();
    expect(local.create).not.toHaveBeenCalled();
  });

  it("archives the agent when the run ends", async () => {
    const { runtime, remote, settled, start, first } = await secondAttempt();
    await start();
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    await runtime.completeStep("m", "run_x", "work", { outcome: "success" });
    await vi.waitFor(() => expect(first.archivedAt).toBe("now"));
  });

  it("is not done unless it is written", async () => {
    const { remote, start } = await secondAttempt({ source: playbook() });
    expect(await start()).toMatchObject({ agentId: "remote-2" });
    expect(remote.create).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["archived", { archivedAt: "now" }, /unavailable or busy/],
    ["in a turn", { activeTurn: { id: "t" } }, /unavailable or busy/],
    ["waiting for an answer", { pendingPermissions: [{ id: "p" }] }, /unavailable or busy/],
    ["with work in the background", { backgroundWork: { count: 1 } }, /unavailable or busy/],
    ["of another run", { labels: { "playbooks/run": "run_y", "playbooks/step": "work" } }, /ownership or configuration/],
    ["of another step", { labels: { "playbooks/run": "run_x", "playbooks/step": "other" } }, /ownership or configuration/],
    ["in another directory", { cwd: "/elsewhere" }, /ownership or configuration/],
    ["on another model", { model: "claude-haiku-5-5" }, /ownership or configuration/],
    ["in another mode", { currentModeId: "plan" }, /ownership or configuration/],
  ])("starts a fresh agent when the previous one is %s", async (_name, shown, reason) => {
    const { remote, store, step, start, first } = await secondAttempt();
    first.shown = shown;
    expect(await start()).toMatchObject({ agentId: "remote-2" });
    expect(first.sent).toHaveLength(1);
    expect(remote.agents.get("remote-2")!.sent).toHaveLength(1);
    expect(step().attempts[1]).toMatchObject({ agentId: "remote-2" });
    expect(history(store, "step_reentry_fallback")).toEqual([expect.stringMatching(reason)]);
  });

  it("starts a fresh agent when the previous one is busy, once that one stopped", async () => {
    const { store, start, first } = await secondAttempt();
    first.status = "running";
    expect(await start()).toMatchObject({ agentId: "remote-2" });
    expect(first).toMatchObject({ status: "idle", reloads: 1 });
    expect(history(store, "step_reentry_fallback")).toEqual([expect.stringMatching(/unavailable or busy/)]);
  });

  it("starts a fresh agent when the previous turn did not finish, or ran on another model", async () => {
    const { runtime, remote, store, settled, start } = await secondAttempt();
    await store.mutate("run_x", (run) => void (run.steps.work!.attempts[0]!.turnEnd = "timeout"));
    await start();
    expect(remote.create).toHaveBeenCalledTimes(2);
    remote.end("remote-2", block(FAILED));
    await settled("reported");
    await store.mutate("run_x", (run) => void (run.steps.work!.status = "ready"));
    expect(await runtime.startStep("m", "run_x", "work", "", { target: "claude/remote-only" })).toMatchObject({ agentId: "remote-3" });
    expect(history(store, "step_reentry_fallback")).toEqual([expect.stringMatching(/did not finish normally/), expect.stringMatching(/could not be matched/)]);
  });

  it("starts a fresh agent when the host refuses the prompt of the old session", async () => {
    const { remote, store, step, settled, start, first } = await secondAttempt();
    // A session that its provider can no longer resume.
    first.refuses = "session not found";
    expect(await start()).toMatchObject({ agentId: "remote-2", attempt: 2 });
    expect(step().attempts[1]).toMatchObject({ agentId: "remote-2" });
    expect(history(store, "step_reentry_fallback")).toEqual([expect.stringMatching(/rejected the prompt: session not found/)]);
    await vi.waitFor(() => expect(first.archivedAt).toBe("now"));
    remote.end("remote-2", block(RESULT));
    await settled("reported");
  });

  it("creates no second agent when the answer to the prompt was lost", async () => {
    const { remote, step, settled, start, first } = await secondAttempt();
    first.refuses = connectionLost();
    await expect(start()).rejects.toThrow(/cannot be reached/);
    await settled("reported");
    expect(step().attempts[1]!.report).toMatchObject({ outcome: "failure" });
    expect(remote.create).toHaveBeenCalledTimes(1);
  });

  it("still reuses the agent after a restart of the plugin", async () => {
    const { runtime, remote, reopen } = await secondAttempt();
    await runtime.dispose();
    const next = await reopen(() => undefined);
    expect(await next.runtime.startStep("m", "run_x", "work", "")).toMatchObject({ agentId: "remote-1" });
    remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(next.store.get("run_x")!.steps.work!.status).toBe("reported"));
  });
});
