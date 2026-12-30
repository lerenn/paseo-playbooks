import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { block, playbook, RESULT, setup } from "../test/step-host-fixture";
import { RateHeldError, type Runtime } from "./runtime";

const HOUR = 3_600_000;
const saved = process.env.PASEO_HOME;
let home = "";
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "step-host-usage-"));
  process.env.PASEO_HOME = home;
});
afterEach(async () => {
  if (saved === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = saved;
  await rm(home, { recursive: true, force: true });
});

/** The plugin's config.yaml, and 5 points per step learned for claude's weekly window. */
async function configure(config: string) {
  const dir = path.join(home, "plugin-data/lerenn/paseo-playbooks");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "config.yaml"), config);
  await writeFile(path.join(dir, "rate-history.json"), JSON.stringify({ "release|claude\u0000weekly": { points: 5, steps: 1 } }));
}
const PACING = "quota_limits: { quota: { pacing: true, refresh_interval: 1h, max_age: 2h } }";
const weekly = (usedPct: number) => ({ providers: [{ providerId: "claude", status: "available", windows: [{ id: "weekly", label: "weekly", usedPct, resetsAt: new Date(Date.now() + 118 * HOUR).toISOString() }] }] });
const internals = (runtime: Runtime) => runtime as unknown as {
  tick(): Promise<void>;
  pacer: { refresh(): Promise<void> };
  costs: { rows(): Array<{ steps: number }>; stepCost(playbook: string, provider: string, window: string): number | null };
  reservedQuota: Map<string, { est: Record<string, number> }>;
  usageLog: { flush(): Promise<void> };
};
/** `side`, a local readonly step, is listed before `work`, on the host. */
const TWO = `
title: Release
steps:
  - id: side
    role: { name: investigator, agent: { tier: here } }
  - id: work
    role: { name: implementer, agent: { tier: gpu } }
    outputs: { branch: {} }
`;

describe("what a remote step agent spends", () => {
  it("goes to its attempt, the usage log and analytics, marked with its host", async () => {
    const { runtime, remote, store, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.agents.get("remote-1")!.usage = { inputTokens: 100, cachedInputTokens: 10, outputTokens: 20, contextWindowUsedTokens: 130, totalCostUsd: 1 };
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(step().attempts[0]!.usage).toEqual({ turns: 1, inputTokens: 100, cachedInputTokens: 10, outputTokens: 20, contextPeak: 130 });

    // A second turn of the same session adds only what it spent.
    remote.agents.get("remote-1")!.usage = { inputTokens: 150, cachedInputTokens: 10, outputTokens: 25, contextWindowUsedTokens: 160, totalCostUsd: 1.5 };
    await runtime.nudgeStep("run_x", "work", "more");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(step().attempts[0]!.usage).toMatchObject({ turns: 2, inputTokens: 150, outputTokens: 25 });

    await internals(runtime).usageLog.flush();
    const dir = path.join(path.dirname(store.dir), "usage");
    const rows = (await Promise.all((await readdir(dir)).map((name) => readFile(path.join(dir, name), "utf8")))).join("").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows.filter((row) => row.kind === "step")).toMatchObject([
      { agentId: "remote-1", host: "srv_gpu", step: "work", attempt: 1, turnSeq: 1, costUsd: 1, delta: { input: 100, output: 20 } },
      { agentId: "remote-1", host: "srv_gpu", turnSeq: 2, costUsd: 0.5, delta: { input: 50, output: 5 } },
    ]);

    const analytics = await runtime.analytics();
    expect(analytics.total).toMatchObject({ inputTokens: 150, outputTokens: 25 });
    expect(analytics.byModel.map((row) => row.key)).toEqual(["claude/claude-opus-5-5 on srv_gpu"]);
    expect(analytics.topAgents).toMatchObject([{ agentId: "remote-1", kind: "step", host: "srv_gpu" }]);
  });

  it("keeps no amount that is not one", async () => {
    const { runtime, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.agents.get("remote-1")!.usage = { inputTokens: -5, cachedInputTokens: Number.NaN, outputTokens: 7, contextWindowUsedTokens: "9".repeat(50) as never, totalCostUsd: Infinity };
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(step().attempts[0]!.usage).toEqual({ turns: 1, inputTokens: 0, cachedInputTokens: 0, outputTokens: 7, contextPeak: 0 });
  });

  it("is not held against the step when the host does not say", async () => {
    const { runtime, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(step().attempts[0]!.usage ?? null).toBeNull();
  });
});

describe("the quota of the plugin's own daemon and a step on another host", () => {
  it("does not hold the hosted step, only the local one, even listed first", async () => {
    await configure(PACING);
    const { runtime, store, local, remote } = await setup({ source: TWO, autoStart: true, usage: weekly(96) });
    await internals(runtime).pacer.refresh();
    await internals(runtime).tick();
    const steps = () => store.get("run_x")!.steps;
    await vi.waitFor(() => expect(steps().work!.status).toBe("running"));
    expect(steps().side!.status).toBe("ready");
    expect(store.get("run_x")!.rateHold).toMatchObject({ provider: "claude" });
    expect(local.create).not.toHaveBeenCalled();
    expect(remote.create).toHaveBeenCalledTimes(1);
    // The running hosted step does not let the local one through.
    await expect(runtime.startStep("m", "run_x", "side", "")).rejects.toBeInstanceOf(RateHeldError);
  });

  it("does the same in a run with no manager", async () => {
    await configure(PACING);
    const { store } = await setup({ source: TWO.replace("steps:", "manager: { mode: none }\nsteps:"), usage: weekly(96) });
    await vi.waitFor(() => expect(store.get("run_x")!.steps.work!.status).toBe("running"));
    expect(store.get("run_x")).toMatchObject({ status: "running", steps: { side: { status: "ready" } } });
  });

  it("reserves nothing and learns nothing for a hosted step", async () => {
    await configure(PACING);
    const { runtime, local, remote, settled } = await setup({ usage: weekly(10) });
    const { pacer, costs, reservedQuota } = internals(runtime);
    await pacer.refresh();
    await runtime.startStep("m", "run_x", "work", "");
    expect([...reservedQuota.values()].flatMap((entry) => Object.keys(entry.est))).toEqual([]);
    const before = costs.rows();
    local.state.usage = weekly(40);
    await pacer.refresh();
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    local.state.usage = weekly(60);
    await pacer.refresh();
    expect(costs.rows()).toEqual(before);
  });

  it("still counts the hosted step in the limit of running steps", async () => {
    await configure("rate_limits: { steps: 1 }");
    const { runtime, addRun, store } = await setup();
    await addRun("run_y");
    await runtime.startStep("m", "run_x", "work", "");
    await expect(runtime.startStep("m", "run_y", "work", "")).rejects.toThrow(/step limit reached/);
    expect(store.get("run_y")!.steps.work).toMatchObject({ status: "ready", attempts: [] });
  });

  it("is read on the plugin's own daemon as before, and never on the host, for one target", async () => {
    const { runtime, remote } = await setup({ source: playbook() });
    await runtime.startStep("m", "run_x", "work", "");
    expect(remote.api.providers.listUsage).not.toHaveBeenCalled();
  });
});
