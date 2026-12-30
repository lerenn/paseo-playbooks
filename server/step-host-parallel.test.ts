import { describe, expect, it, vi } from "vitest";
import { block, history, REPORT, RESULT, setup } from "../test/step-host-fixture";

const role = (name: string, agent: string) => `{ name: ${name}, ${agent} }`;
const LOCAL = "agent: { tier: here }";
const HERE_BY_ID = "route: { provider: claude, model: remote-only, host: { serverId: srv_local, cwd: /home/me/repo } }";
const GPU = "agent: { tier: gpu }";

/** Two steps with no order between them: `work`, on a host, and `side`. */
const parallel = (work: string, side: string, mode = "") => `
title: Release
${mode}
steps:
  - id: work
    role: ${work}
    outputs: { branch: {} }
  - id: side
    role: ${side}
`;
const start = (source: string, options: { autoStart?: boolean; hostsError?: string } = {}) => setup({ source, ...options });
const tick = (runtime: unknown) => (runtime as { tick(): Promise<void> }).tick();
const REFUSED = /cannot run together: host "srv_local" is the plugin's own daemon/;

describe("a step hosted on the plugin's own daemon and a local editing step", () => {
  it("do not run together when the local one started first", async () => {
    const { runtime, store, remote } = await start(parallel(role("implementer", HERE_BY_ID), role("implementer", LOCAL)));
    await runtime.startStep("m", "run_x", "side", "");
    await expect(runtime.startStep("m", "run_x", "work", "")).rejects.toThrow(REFUSED);
    expect(remote.create).not.toHaveBeenCalled();
    expect(store.get("run_x")!.steps.work).toMatchObject({ status: "ready", attempts: [] });
  });

  it("do not run together when the hosted one started first, and do once it has ended", async () => {
    const { runtime, store, remote, local } = await start(parallel(role("implementer", HERE_BY_ID), role("implementer", LOCAL)));
    await runtime.startStep("m", "run_x", "work", "");
    await expect(runtime.startStep("m", "run_x", "side", "")).rejects.toThrow(REFUSED);
    expect(local.create).not.toHaveBeenCalled();
    remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(store.get("run_x")!.steps.work!.status).toBe("reported"));
    await runtime.startStep("m", "run_x", "side", "");
    expect(store.get("run_x")!.steps.side!.status).toBe("running");
  });

  it("lets exactly one through when both start at once", async () => {
    const { runtime, store } = await start(parallel(role("implementer", HERE_BY_ID), role("implementer", LOCAL)));
    const results = await Promise.allSettled([runtime.startStep("m", "run_x", "work", ""), runtime.startStep("m", "run_x", "side", "")]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(Object.values(store.get("run_x")!.steps).filter((state) => state.status === "running")).toHaveLength(1);
  });

  it("does not wake a reported step while the other one runs", async () => {
    const { runtime, store, remote } = await start(parallel(role("implementer", HERE_BY_ID), role("implementer", LOCAL)));
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(store.get("run_x")!.steps.work!.status).toBe("reported"));
    await runtime.startStep("m", "run_x", "side", "");
    await expect(runtime.nudgeStep("run_x", "work", "more")).rejects.toThrow(REFUSED);
    expect(store.get("run_x")!.steps.work).toMatchObject({ status: "reported", attempts: [{ report: REPORT }] });
    expect(remote.agents.get("remote-1")!.sent).toHaveLength(1);
  });

  it("start one after the other when the plugin starts them, without telling the manager to", async () => {
    const { runtime, store, local, remote } = await start(parallel(role("implementer", HERE_BY_ID), role("implementer", LOCAL)), { autoStart: true });
    await tick(runtime);
    const statuses = () => Object.values(store.get("run_x")!.steps).map((state) => state.status);
    await vi.waitFor(() => expect(statuses()).toEqual(["running", "ready"]));
    expect(history(store, "step_start_deferred")).toEqual([expect.stringMatching(/both may edit files.*starts "side" by itself once "work" has ended/)]);
    await tick(runtime);
    expect(history(store, "step_start_deferred")).toHaveLength(1);
    remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(store.get("run_x")!.steps.side!.status).toBe("running"));
    expect(local.agents.get("m")!.sent.join("\n")).not.toMatch(/could not start|cannot run together|start_step/);
  });

  it("are not waited for any more once their run ended", async () => {
    const { runtime, store } = await start(parallel(role("implementer", HERE_BY_ID), role("implementer", LOCAL)), { autoStart: true });
    const kept = runtime as unknown as { checkoutWaits: Map<string, string>; remoteBusy: Map<string, { agents: Set<string>; until: number }> };
    await tick(runtime);
    await vi.waitFor(() => expect([...kept.checkoutWaits]).toEqual([["run_x/side", "run_x/work"]]));
    // Of a run that goes on, and of the ended one, whose blocker is another run's.
    kept.checkoutWaits.set("run_x/side", "run_y/work").set("run_z/side", "run_y/work");
    kept.remoteBusy.set("run_x/side", { agents: new Set(["a"]), until: 0 }).set("run_z/side", { agents: new Set(["a"]), until: 0 });
    // A stop its host did not confirm keeps the rest of what is known of the run.
    await store.mutate("run_x", (run) => void (run.remoteStops = [{ agentId: "a", host: { serverId: "srv_gone", cwd: "/x" }, archive: true, since: new Date().toISOString() }]));
    await runtime.cancelRun("run_x", "stop", null);
    expect([...kept.checkoutWaits.keys()]).toEqual(["run_z/side"]);
    expect([...kept.remoteBusy.keys()]).toEqual(["run_z/side"]);
  });

  it("start one after the other in a run with no manager, which goes on", async () => {
    const { store, runtime, local, remote } = await start(parallel(role("implementer", HERE_BY_ID), role("implementer", LOCAL), "manager: { mode: none }"));
    await tick(runtime);
    expect(store.get("run_x")).toMatchObject({ status: "running", steps: { work: { status: "running" }, side: { status: "ready", attempts: [] } } });
    remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(store.get("run_x")!.steps.side!.status).toBe("running"));
    expect(store.get("run_x")!.steps.work!.status).toBe("completed");
    expect(local.create).toHaveBeenCalledTimes(1);
  });

  it("wait too in a run with no manager when the plugin cannot tell which daemon is its own", async () => {
    const { store, runtime, remote } = await start(parallel(role("implementer", GPU), role("implementer", LOCAL), "manager: { mode: none }"), { hostsError: "no answer" });
    await tick(runtime);
    expect(store.get("run_x")).toMatchObject({ status: "running", steps: { side: { status: "ready" } } });
    remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(store.get("run_x")!.steps.side!.status).toBe("running"));
  });

  it.each(["nudge", "start"])("lets one through when a nudge and a start meet, the %s first", async (first) => {
    const { runtime, store, remote } = await start(parallel(role("implementer", HERE_BY_ID), role("implementer", LOCAL)));
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(store.get("run_x")!.steps.work!.status).toBe("reported"));
    const nudge = () => runtime.nudgeStep("run_x", "work", "more");
    const begin = () => runtime.startStep("m", "run_x", "side", "");
    const results = await Promise.allSettled((first === "nudge" ? [nudge, begin] : [begin, nudge]).map((act) => act()));
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(Object.values(store.get("run_x")!.steps).filter((state) => state.status === "running")).toHaveLength(1);
  });

  it("is refused too when the plugin cannot tell which daemon is its own", async () => {
    const { runtime, listHosts } = await start(parallel(role("implementer", GPU), role("implementer", LOCAL)));
    listHosts.mockRejectedValue(new Error("Update the managing daemon"));
    await runtime.startStep("m", "run_x", "side", "");
    await expect(runtime.startStep("m", "run_x", "work", "")).rejects.toThrow(/cannot tell whether host "srv_gpu" is the plugin's own daemon: Update the managing daemon/);
  });
});

describe("steps that do not share a checkout", () => {
  it("run together on another host and here", async () => {
    const { runtime, store, listHosts } = await start(parallel(role("implementer", GPU), role("implementer", LOCAL)));
    await runtime.startStep("m", "run_x", "work", "");
    await runtime.startStep("m", "run_x", "side", "");
    expect(Object.values(store.get("run_x")!.steps).map((state) => state.status)).toEqual(["running", "running"]);
    expect(listHosts).toHaveBeenCalledTimes(1);
  });

  it("run together when the local one is readonly", async () => {
    const { runtime, listHosts } = await start(parallel(role("implementer", HERE_BY_ID), role("investigator", LOCAL)));
    await runtime.startStep("m", "run_x", "work", "");
    await runtime.startStep("m", "run_x", "side", "");
    expect(listHosts).not.toHaveBeenCalled();
  });

  it("a run with no hosted step never asks for the hosts", async () => {
    const { runtime, listHosts, client } = await start(parallel(role("implementer", LOCAL), role("investigator", LOCAL)));
    await runtime.startStep("m", "run_x", "work", "");
    await runtime.startStep("m", "run_x", "side", "");
    expect(listHosts).not.toHaveBeenCalled();
    expect(client).not.toHaveBeenCalled();
  });
});
