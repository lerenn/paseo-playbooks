import { describe, expect, it, vi } from "vitest";
import { block, history, HOST, playbook, REPORT, RESULT, setup } from "../test/step-host-fixture";

const LIMIT = "You've hit your weekly limit · resets 3pm";
const target = (model: string) => `    - { provider: ${model.split("/")[0]}, model: ${model.split("/")[1]}, mode: bypassPermissions, host: { serverId: ${HOST.serverId}, cwd: ${HOST.cwd} } }\n`;
const defaults = (models: string[], extra = "") => `tiers:\n  gpu:\n${models.map(target).join("")}  here: { provider: claude, model: claude-haiku-5-5 }\n${extra}`;
const TWO = ["claude/one", "codex/two"];
const windows = (...full: string[]) => ({ providers: full.map((providerId) => ({ providerId, status: "available", windows: [{ id: "weekly", usedPct: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] })) });
const providers = (remote: { create: { mock: { calls: unknown[][] } } }) => remote.create.mock.calls.map(([options]) => (options as { config: { provider: string } }).config.provider);

describe("fallback of a step on another host", () => {
  it("moves the same attempt to the next target of its tier, on the same host", async () => {
    const { runtime, store, local, remote, opened, step, settled } = await withOpened({ defaults: defaults(TWO) });
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", LIMIT);
    await vi.waitFor(() => expect(step().attempts[0]!.agentId).toBe("remote-2"));
    await vi.waitFor(() => expect(remote.agents.get("remote-2")!.sent).toHaveLength(1));
    expect(providers(remote)).toEqual(TWO);
    expect(opened).toEqual([{ cwd: HOST.cwd }, { cwd: HOST.cwd }]);
    expect(local.create).not.toHaveBeenCalled();
    expect(remote.agents.get("remote-2")!.sent[0]).toContain("Work in /home/me/repo");
    expect(remote.agents.get("remote-2")!.sent[0]).toMatch(/remote-1.*out of tokens/s);
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.archivedAt).toBe("now"));
    // Its marks are the host's: the plugin's own daemon still uses this target.
    expect(store.get("run_x")).toMatchObject({ exhausted: [], hostExhausted: [{ serverId: HOST.serverId, target: "claude/one" }] });
    expect(history(store, "provider_exhausted")).toEqual([expect.stringMatching(/claude\/one is out of tokens on host "srv_gpu".*moves to codex\/two/)]);
    remote.end("remote-2", block(RESULT));
    await settled("reported");
    expect(step().attempts).toHaveLength(1);
    expect(step().attempts[0]).toMatchObject({ report: REPORT, host: HOST, target: "codex/two" });
  });

  it("skips what is out of tokens on that host, and only there", async () => {
    const { runtime, store, remote } = await setup({ defaults: defaults(TWO) });
    const now = new Date().toISOString();
    // Marks of the plugin's own daemon and of a third host say nothing about this one.
    await store.mutate("run_x", (run) => {
      run.exhausted = [{ target: "claude/one", at: now }];
      run.hostExhausted = [{ serverId: "srv_other", target: "claude/one", at: now }];
    });
    await runtime.startStep("m", "run_x", "work", "");
    expect(providers(remote)).toEqual(["claude/one"]);
  });

  it("starts on the first target below the threshold of the host's own usage", async () => {
    const { runtime, store, local, remote } = await setup({ defaults: defaults(TWO), usage: windows("codex") });
    remote.state.usage = windows("claude");
    await runtime.startStep("m", "run_x", "work", "");
    expect(providers(remote)).toEqual(["codex/two"]);
    expect(local.api.providers.listUsage).not.toHaveBeenCalled();
    expect(history(store, "provider_usage_skip")).toEqual([expect.stringMatching(/^claude\/one skipped on host "srv_gpu": weekly at 100%/)]);
  });

  it.each([["cannot be read", null], ["is nonsense", { providers: "x" }], ["has nonsense in it", { providers: [null, { providerId: "claude", windows: [{ id: 4, usedPct: "100" }, null] }] }]])("takes the first target when the usage %s", async (_name, usage) => {
    const { runtime, remote } = await setup({ defaults: defaults(TWO) });
    remote.state.usage = usage;
    await runtime.startStep("m", "run_x", "work", "");
    expect(providers(remote)).toEqual(["claude/one"]);
  });

  it("goes to the manager when every target is out, never to providers.fallback", async () => {
    const { runtime, local, remote, step, settled } = await setup({ defaults: defaults(TWO, "providers: { fallback: [claude/claude-sonnet-5-5] }\n") });
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", LIMIT);
    await vi.waitFor(() => expect(remote.agents.get("remote-2")?.sent).toHaveLength(1));
    remote.end("remote-2", LIMIT);
    await settled("reported");
    expect(remote.create).toHaveBeenCalledTimes(2);
    expect(local.create).not.toHaveBeenCalled();
    expect(step().attempts[0]!.report).toBeNull();
    await vi.waitFor(() => expect(local.agents.get("m")!.sent.join()).toMatch(/out of tokens on host "srv_gpu".*several targets/s));
    expect(local.agents.get("m")!.sent.join()).not.toContain("providers.fallback");
  });

  it.each([["several targets", TWO], ["one target", ["claude/one"]]])("waits with on_exhausted: wait, then goes on there (%s)", async (_name, models) => {
    const { runtime, store, local, remote, step } = await setup({ defaults: defaults(models, "providers: { on_exhausted: wait, exhausted_for: 1s }\n") });
    await runtime.startStep("m", "run_x", "work", "");
    for (const [index] of models.entries()) {
      await vi.waitFor(() => expect(remote.agents.get(`remote-${index + 1}`)?.sent).toHaveLength(1));
      remote.end(`remote-${index + 1}`, LIMIT);
    }
    await vi.waitFor(() => expect(step().attempts[0]!.waiting).toBeTruthy());
    expect(step().status).toBe("running");
    await expect(runtime.nudgeStep("run_x", "work", "go")).rejects.toThrow(/waits for tokens/);
    const next = `remote-${models.length + 1}`;
    await vi.waitFor(() => expect(remote.agents.get(next)?.sent).toHaveLength(1), { timeout: 4000 });
    expect(step()).toMatchObject({ status: "running", attempts: [{ agentId: next, waiting: null, host: HOST }] });
    expect(local.create).not.toHaveBeenCalled();
    expect(store.get("run_x")!.exhausted).toEqual([]);
  });

  it("still waits after a restart of the plugin", async () => {
    const { runtime, remote, reopen, step } = await setup({ defaults: defaults(["claude/one"], "providers: { on_exhausted: wait, exhausted_for: 1s }\n") });
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", LIMIT);
    await vi.waitFor(() => expect(step().attempts[0]!.waiting).toBeTruthy());
    await runtime.dispose();
    const next = await reopen(() => undefined);
    await vi.waitFor(() => expect(remote.agents.get("remote-2")?.sent).toHaveLength(1), { timeout: 4000 });
    expect(next.store.get("run_x")!.steps.work!.attempts).toHaveLength(1);
  });

  it("does not believe a reset date years away", async () => {
    const { runtime, remote, step } = await setup({ defaults: defaults(["claude/one"], "providers: { on_exhausted: wait }\n") });
    remote.state.usage = { providers: [{ providerId: "claude", status: "available", windows: [{ id: "weekly", usedPct: 100, resetsAt: "2099-01-01T00:00:00Z" }] }] };
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", LIMIT);
    await vi.waitFor(() => expect(step().attempts[0]!.waiting).toBeTruthy());
    expect(Date.parse(step().attempts[0]!.waiting!.until) - Date.now()).toBeLessThanOrEqual(7 * 86_400_000);
    expect(remote.create).toHaveBeenCalledTimes(1);
  });

  describe("R6: a host that says the tokens are back", () => {
    const waiting = async (resetsInMs: number | null, exhaustedFor: string) => {
      const ctx = await setup({ waitMinMs: 60_000, defaults: defaults(["claude/one"], `providers: { on_exhausted: wait, exhausted_for: ${exhaustedFor} }\n`) });
      if (resetsInMs !== null) ctx.remote.state.usage = { providers: [{ providerId: "claude", status: "available", windows: [{ id: "weekly", usedPct: 100, resetsAt: new Date(Date.now() + resetsInMs).toISOString() }] }] };
      await ctx.runtime.startStep("m", "run_x", "work", "");
      const began = Date.now();
      ctx.remote.end("remote-1", LIMIT);
      await vi.waitFor(() => expect(ctx.step().attempts[0]!.waiting).toBeTruthy());
      return { ...ctx, ms: Date.parse(ctx.step().attempts[0]!.waiting!.until) - began };
    };

    it.each([["in a moment", 1_500, "1h"], ["never, with a short exhausted_for", null, "1s"], ["long ago, with a short exhausted_for", -3_600_000, "1s"]])("is not asked again within a minute (%s)", async (_name, resetsInMs, exhaustedFor) => {
      const { ms, remote } = await waiting(resetsInMs, exhaustedFor);
      expect(ms).toBeGreaterThanOrEqual(60_000);
      expect(ms).toBeLessThan(70_000);
      await new Promise((resolve) => setTimeout(resolve, 1_700));
      expect(remote.create).toHaveBeenCalledTimes(1);
    });

    // A reset in the past was never a loop by itself: such a window blocks nothing, and the mark of the target holds for exhausted_for.
    it("is not believed when that is in the past", async () => {
      expect((await waiting(-3_600_000, "1h")).ms).toBeGreaterThanOrEqual(3_600_000);
    });
  });

  it("fails the step, naming the host, when the host is gone at the moment of the failover", async () => {
    const { runtime, local, remote, step, settled } = await setup({ defaults: defaults(TWO) });
    await runtime.startStep("m", "run_x", "work", "");
    remote.state.openError = "no such directory";
    remote.end("remote-1", LIMIT);
    await settled("reported");
    expect(step().attempts[0]!.report).toMatchObject({ outcome: "failure", summary: expect.stringMatching(/out of tokens.*srv_gpu.*no such directory/s) });
    expect(local.create).not.toHaveBeenCalled();
  });

  it("keeps the targets of a tier without a host off the host of role.route", async () => {
    const source = playbook({ tier: "both" }).replace("agent: { tier: both }", `agent: { tier: both }, route: { provider: claude, model: remote-only, host: { serverId: ${HOST.serverId}, cwd: ${HOST.cwd} } }`);
    const { runtime, remote, settled } = await setup({ source, defaults: "tiers:\n  both:\n    - { provider: claude, model: one }\n    - { provider: codex, model: two }\n" });
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", LIMIT);
    await settled("reported");
    expect(providers(remote)).toEqual(["claude/remote-only"]);
  });
});

async function withOpened(options: Parameters<typeof setup>[0]) {
  const made = await setup(options);
  return { ...made, opened: made.remote.opened };
}
