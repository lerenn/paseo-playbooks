import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelRunRpc, cancelWithoutRetroRpc } from "../shared/contracts";
import { canSkipAutomaticRetro } from "../shared/cancellation";
import { cancelRun, newRun, pauseRun, readyScripts, readySteps, requestGate, restartRun, startAfterTask, startAttempt } from "./engine";
import { loadPlaybooks } from "./loader";
import { Runtime } from "./runtime";
import { RunStore } from "./store";
import { gateTool, runTools, stepTools } from "./tools";

const now = () => new Date().toISOString();
const runId = "run_test";
const reason = "skip automatic retro";
const temps: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(pinned = true, worker = false) {
  const dir = await mkdtemp(path.join(tmpdir(), "cancel-retro-"));
  temps.push(dir);
  const root = path.join(dir, ".paseo/plugins/playbooks");
  await mkdir(path.join(root, "scripts"), { recursive: true });
  await cp(path.resolve(__dirname, "../examples/.paseo/plugins/playbooks/roles"), path.join(root, "roles"), { recursive: true });
  await writeFile(path.join(root, "main.yaml"), `
steps:
  - id: check
    gate: { question: Proceed? }
${worker ? "  - id: work\n    role: { name: implementer }" : ""}
after:
  - id: retro
    playbook: { name: retro }
    auto: { on_canceled: true }
  - id: notify
    gate: { question: Notify? }
    auto: { on_canceled: true }
  - id: manual
    trigger: manual
    playbook: { name: retro }
`);
  await writeFile(path.join(root, "retro.yaml"), `
steps:
  - id: record
    script: { run: mark.sh }
  - id: reflect
    role: { name: reviewer, agent: { provider: claude, model: claude-haiku-5-5 } }
`);
  const marker = path.join(dir, "started");
  await writeFile(path.join(root, "scripts/mark.sh"), "#!/bin/sh\necho started >> started\n", { mode: 0o755 });
  const entry = (await loadPlaybooks(dir)).entries.find((item) => item.id === "main")!;
  expect(entry.errors).toEqual([]);
  const run = newRun({
    id: runId, playbook: entry.playbook!, workspaceId: "ws", workspaceDir: dir, projectId: "p", managerAgentId: "m",
    branch: null, inputs: {}, now: now(),
    ...(pinned ? { definition: { source: "origin" as const, ref: "origin/main", sha: "1".repeat(40), note: null, warning: null } } : {}),
  });
  requestGate(run, "check", "", now());
  if (worker) startAttempt(run, "work", { agentId: "main-worker", now: now(), brief: "", readonlySnapshot: null });
  pauseRun(run, now());
  if (pinned) await writeFile(path.join(root, "main.yaml"), "steps: []\n"); // No refresh or re-resolution.
  const create = vi.fn(async () => ({ id: "worker", send: async () => undefined }));
  const workspace = { id: "ws", projectId: "p", workspaceDirectory: dir, agents: { create } };
  const archive = vi.fn(async (_id: string) => undefined);
  const paseo = {
    agents: { list: async () => ({ entries: [] }), ref: (id: string) => ({
      refresh: async () => ({ agent: { id, status: id === "main-worker" ? "running" : "idle", provider: "claude", archivedAt: null, pendingPermissions: [] } }),
      send: async () => undefined, reload: async () => undefined, archive: () => archive(id),
    }) },
    workspaces: { ref: () => ({ ...workspace, refresh: async () => workspace }) },
    providers: { listModels: async () => ({ models: [{ id: "claude-haiku-5-5" }] }) },
  };
  async function open(folder = "runs") {
    const store = new RunStore(path.join(dir, folder));
    await store.init();
    if (!store.get(runId)) await store.create(structuredClone(run));
    const runtime = new Runtime(store);
    runtimes.push(runtime);
    await runtime.attach(paseo as never);
    const invoke = async (input: unknown, name = "cancel_run") => {
      const tool = runTools(runtime).find((candidate) => candidate.name === name)!;
      return tool.execute(tool.input.parse(input), { agent: { id: "m", workspaceId: "ws" } } as never);
    };
    return { runtime, store, invoke, current: () => store.get(runId)! };
  }
  const input = { runId, reason, skipAutomaticRetro: true, expectedSeq: run.seq };
  return { run, archive, create, marker, open, input, skip: { actor: "agent m", expectedSeq: run.seq } };
}

describe("canceling without an automatic retrospective", () => {
  it.each([undefined, false])("preserves the default even when the reason says skip (%s)", async (skipAutomaticRetro) => {
    const { open, create, marker } = await fixture(false);
    const { invoke, current } = await open();
    const result = await invoke({ runId, reason, skipAutomaticRetro });
    expect(result.isError).not.toBe(true);
    await vi.waitFor(() => {
      expect(current().steps["retro.record"]!.status).toBe("completed");
      expect(create).toHaveBeenCalledTimes(1);
    }, { timeout: 4000 });
    expect(await readFile(marker, "utf8")).toBe("started\n");
    expect(current().after.retro!.status).toBe("running");
    expect(current().after.notify!.status).toBe("running");
    const late = await invoke({ runId, reason, skipAutomaticRetro: true, expectedSeq: current().seq });
    expect(late.isError).toBe(true);
    expect(current().after.notify!.status).toBe("running");
    expect(current().after.retro!.status).toBe("running");
  });

  it.each([false, true])("commits once before any effect and survives reload (pinned=%s)", async (pinned) => {
    const { open, create, marker, input } = await fixture(pinned);
    const { runtime, store, invoke, current } = await open();
    expect((await invoke({ runId }, "get_run")).structuredContent).toMatchObject({ seq: input.expectedSeq });
    const observed: string[] = [];
    store.onChange((_, run) => observed.push(run.after.retro!.status));
    const [winner, repeat, ordinary] = await Promise.all([invoke(input), invoke(input), invoke({ runId, reason })]);
    expect(winner.structuredContent).toMatchObject({ status: "canceled", skippedAutomaticRetro: true });
    expect(repeat.isError).toBe(true);
    expect(ordinary.isError).toBe(true);
    // A second panel request can arrive after the entire first call has returned.
    await expect(runtime.cancelRun(runId, reason, null, { expectedSeq: input.expectedSeq })).rejects.toThrow(/changed/);
    expect(new Set(observed)).toEqual(new Set(["canceled"]));
    expect(current()).toMatchObject({
      status: "canceled", pausedAt: null, failure: reason, gates: [expect.objectContaining({ status: "rejected" })],
      after: { notify: { status: "running" }, manual: { status: "pending" }, retro: { status: "canceled", startedAt: null } },
    });
    await runtime.dispose();
    runtimes.splice(runtimes.indexOf(runtime), 1);
    const reopened = await open();
    expect((await reopened.invoke(input)).isError).toBe(true);
    const saved = reopened.current();
    expect(saved.history.filter((event) => event.type === "after_skipped")).toEqual([
      expect.objectContaining({ at: saved.after.retro!.endedAt, detail: "Automatic retro skipped on cancellation by agent m: " + reason }),
    ]);
    expect(saved.history.filter((event) => event.type === "after_started").map((event) => event.detail)).toEqual(["notify"]);
    expect(saved.steps["retro.reflect"]!.attempts).toEqual([]);
    expect(saved.steps["retro.record"]!.attempts).toEqual([]);
    expect(create).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses suppression when ordinary cancellation won the same race", async () => {
    const { open, input, create } = await fixture();
    const { invoke, current } = await open();
    const [normal, late] = await Promise.all([invoke({ runId, reason }), invoke(input)]);
    expect(normal.isError).not.toBe(true);
    expect(late.isError).toBe(true);
    await vi.waitFor(() => {
      expect(current().steps["retro.record"]!.status).toBe("completed");
      expect(create).toHaveBeenCalledTimes(1);
    }, { timeout: 4000 });
    expect(current().after.notify!.status).toBe("running");
    expect(current().history.some((entry) => entry.type === "after_skipped")).toBe(false);
  });

  it("blocks restart through cleanup and recovers a live worker even when no tasks remain active", async () => {
    const { run, archive, open, input, create } = await fixture(true, true);
    run.playbook.after[1]!.onCanceled = false;
    const { runtime, invoke, current } = await open();
    let release!: () => void;
    archive.mockImplementationOnce(() => new Promise<undefined>((resolve) => { release = () => resolve(undefined); }));
    const cancel = invoke(input);
    try {
      await vi.waitFor(() => expect(archive).toHaveBeenCalledWith("main-worker"));
      expect(current().cancellationCleanup?.archiveAgents).toEqual(["main-worker"]);
      await expect(runtime.restartRun(runId, "check", null, "operator")).rejects.toThrow(/cleanup/);
      // Boot a new store with only the snapshot at the crash boundary.
      Object.assign(run, structuredClone(current()));
      const recovered = await open("recovered");
      expect(recovered.current().cancellationCleanup).toBeUndefined();
      expect(recovered.current().after.retro!.startedAt).toBeNull();
      expect(archive).toHaveBeenCalledTimes(2);
      expect(create).not.toHaveBeenCalled();
    } finally {
      release?.();
      await cancel;
    }
    expect(current().cancellationCleanup).toBeUndefined();
  });

  it("never creates a retro agent when an old launch resumes after restart", async () => {
    const { open, create, marker } = await fixture();
    const { runtime, store, current, invoke } = await open();
    await store.mutate(runId, (run) => cancelRun(run, reason, now()));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(runtime, "lookupWorkspace").mockImplementationOnce(async () => { await held; return null; });
    const starting = runtime.startStep("m", runId, "retro.reflect", "");
    await store.mutate(runId, (run) => restartRun(run, "check", { now: now(), by: null, comment: null }));
    const input = { runId, reason, expectedSeq: current().seq, skipAutomaticRetro: true };
    try {
      expect((await invoke(input)).isError).toBe(true);
    } finally {
      release();
    }
    await expect(starting).rejects.toThrow(/no longer waiting/);
    expect((await invoke(input)).structuredContent).toMatchObject({ skippedAutomaticRetro: true });
    expect(create).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(false);
  });

  it("drops the old cancellation notice when a busy manager restarts, retaining other messages", async () => {
    const { run, open, input } = await fixture();
    run.playbook.after[1]!.onCanceled = false;
    const { runtime, store, current } = await open();
    runtime.onTurnStarted("m");
    await store.mutate(runId, (run) => { run.inbox.push("other"); });
    await runtime.cancelRun(runId, reason, "from the panel", { expectedSeq: input.expectedSeq, skipAutomaticRetroBy: "panel" });
    expect(current().inbox.join(" ")).toContain("The run was canceled");
    await runtime.restartRun(runId, "check", null, "operator");
    expect(current().inbox).toContain("other");
    expect(current().inbox.join(" ")).not.toContain("The run was canceled");
  });

  it("recovers a committed snapshot even if no cleanup or tick ran", async () => {
    const { run, skip, open, create, marker } = await fixture();
    cancelRun(run, reason, now(), skip);
    const { current } = await open();
    expect(current().after.notify!.status).toBe("running");
    expect(readyScripts(current())).toEqual([]);
    expect(readySteps(current())).not.toContain("retro.reflect");
    expect(create).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses stale, missing, ambiguous, manual, disabled or started targets without mutation", async () => {
    const { run, skip } = await fixture();
    for (const change of [
      () => { run.seq++; },
      () => { run.playbook.after.shift(); },
      () => { delete run.after.retro; },
      () => { run.playbook.after[2]!.trigger = "auto"; run.playbook.after[2]!.onCanceled = true; },
      () => { run.playbook.blocks.retro!.playbook = "other"; },
      () => { run.playbook.after.push(run.playbook.after[0]!); },
      () => { run.playbook.after[0]!.trigger = "manual"; },
      () => { run.playbook.after[0]!.onCanceled = false; },
      () => { run.after.retro!.status = "running"; },
      () => { run.steps["retro.reflect"]!.status = "running"; },
      () => { run.playbook.after[1]!.steps.push("retro.record"); },
    ]) {
      const original = structuredClone(run);
      change();
      const before = structuredClone(run);
      expect(() => cancelRun(run, reason, now(), skip)).toThrow();
      expect(run).toEqual(before);
      Object.assign(run, original);
    }
  });

  it("keeps manual retros and resets eligibility only when the main run restarts", async () => {
    const { run, skip } = await fixture();
    cancelRun(run, reason, now(), skip);
    expect(() => startAttempt(run, "retro.reflect", { agentId: "x", now: now(), brief: "", readonlySnapshot: null })).toThrow(/canceled/);
    const manual = structuredClone(run);
    startAfterTask(manual, "manual", now());
    expect(readyScripts(manual)).toEqual(["manual.record"]);
    restartRun(run, "check", { now: now(), by: null, comment: null });
    expect(canSkipAutomaticRetro(run)).toBe(true);
    expect(() => cancelRun(run, reason, now(), skip)).toThrow(/changed/);
    cancelRun(run, reason, now());
    expect(readyScripts(run)).toEqual(["retro.record"]);
  });

  it("rejects ambiguous inputs and keeps cancellation out of worker and gate tools", async () => {
    const { open, input } = await fixture();
    const { runtime, invoke, current } = await open();
    expect((await invoke({ ...input, runId: undefined })).isError).toBe(true);
    expect((await invoke({ ...input, expectedSeq: undefined })).isError).toBe(true);
    await expect(invoke({ runId, reason, skipRetro: true })).rejects.toThrow();
    await expect(invoke({ ...input, skipAutomaticRetro: "true" })).rejects.toThrow();
    expect(cancelRunRpc.input.safeParse(input).success).toBe(false);
    expect(cancelWithoutRetroRpc.input.safeParse({ runId, hostLabel: "local" }).success).toBe(false);
    expect([...stepTools(runtime, false), ...stepTools(runtime, true), gateTool(runtime)].map((t) => t.name)).not.toContain("cancel_run");
    expect(current().status).toBe("waiting_gate");
  });

  it("never acknowledges a memory-only cancellation during shutdown", async () => {
    const { open, skip, create } = await fixture();
    const { runtime, store, current } = await open();
    await store.close();
    await expect(runtime.cancelRun(runId, reason, null, { expectedSeq: skip.expectedSeq, skipAutomaticRetroBy: skip.actor })).rejects.toThrow(/closed/);
    expect(current().status).toBe("waiting_gate");
    expect(create).not.toHaveBeenCalled();
  });
});
