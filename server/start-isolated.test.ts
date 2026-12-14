import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as engine from "./engine";
import { loadPlaybooks } from "./loader";
import { git } from "./git";
import { Runtime } from "./runtime";
import { RunStore } from "./store";
import { managerTools, runTools, validateTool } from "./tools";

const EXAMPLES = path.resolve(__dirname, "..", "examples");
const temps: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const STEPS = "steps:\n  - id: a\n    role: { name: implementer, agent: { provider: claude, model: claude-haiku-5-5 } }\n";

async function setup(opts: { createGate?: Promise<void>; createFails?: { value: boolean }; managerWaiting?: boolean } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "start-iso-"));
  temps.push(dir);
  const root = path.join(dir, ".paseo/plugins/playbooks");
  await mkdir(root, { recursive: true });
  await cp(path.join(EXAMPLES, ".paseo/plugins/playbooks/roles"), path.join(root, "roles"), { recursive: true });
  await writeFile(path.join(root, "iso.yaml"), `title: Iso\nisolation: { mode: worktree }\ninputs:\n  n: { type: string, default: x }\n${STEPS}`);
  await writeFile(path.join(root, "plain.yaml"), `title: Plain\ninputs:\n  n: { type: string, default: x }\n${STEPS}`);
  const store = new RunStore(path.join(dir, "runs"));
  await store.init();
  const managers: Array<{ workspaceId: string; title: string; parent?: string | undefined }> = [];
  const newWorkspaces: string[] = [];
  const archived: string[] = [];
  const send = vi.fn(async (_text: string, _options: { activeTurnBehavior: string }) => undefined);
  const workspaceFor = (id: string) => ({
    id,
    projectId: "p",
    workspaceDirectory: dir,
    projectRootPath: dir,
    setMetadata: async () => undefined,
    archive: async () => {
      archived.push(id);
      await runtime.onWorkspaceArchived(id);
    },
    terminals: {
      create: async ({ args }: { args: string[] }) => ({
        capture: async () => ({ lines: [args.at(-1)] }),
        kill: async () => undefined,
      }),
    },
    agents: {
      create: async (input: { title: string; parent?: string }) => {
        managers.push({ workspaceId: id, title: input.title, parent: input.parent });
        return { id: `mgr-${managers.length}`, send: async () => undefined };
      },
    },
  });
  const paseo = {
    agents: {
      list: async () => ({ entries: [] }),
      ref: (agentId: string) => ({ refresh: async () => ({ agent: { id: agentId, workspaceId: "ws-user", cwd: dir, parentAgentId: agentId === "child" ? "agent" : null, status: "idle", provider: "claude", model: null, archivedAt: null, pendingPermissions: opts.managerWaiting && agentId.startsWith("mgr-") ? [{ id: "request" }] : [] } }), send, reload: async () => undefined, archive: async () => undefined }),
    },
    workspaces: {
      ref: (id: string) => ({ ...workspaceFor(id), refresh: async () => workspaceFor(id) }),
      create: async () => {
        await opts.createGate;
        if (opts.createFails?.value) throw new Error("pod did not start");
        const id = `new-${newWorkspaces.length + 1}`;
        newWorkspaces.push(id);
        return workspaceFor(id);
      },
    },
    providers: { listModels: async (provider: string) => ({ provider, models: [{ id: "claude-haiku-5-5" }] }) },
  };
  const runtime = new Runtime(store, { autoStartAgents: false, debounceMs: 0 });
  runtimes.push(runtime);
  await runtime.attach(paseo as never);
  vi.spyOn(runtime, "isProjectPlaybooksManager").mockImplementation(async (id: string) => id === "project_manager");
  const start = managerTools(runtime).find((tool) => tool.name === "start_playbook")!;
  const call = (agentId: string, workspaceId: string | null, input: Record<string, unknown>) =>
    (start.execute as (input: unknown, ctx: unknown) => Promise<{ isError?: boolean; text: string; structuredContent?: { workspaceId: string; runId?: string; reused?: boolean; reason?: string; status?: string } }>)(
      { inputs: {}, autoStart: true, waitForPreflightMs: 0, ...input },
      { agent: { id: agentId, workspaceId, cwd: dir } },
    );
  return { call, managers, newWorkspaces, store, dir, runtime, paseo, archived, send };
}

describe("start_playbook and isolation: worktree", () => {
  it("starts an isolated playbook in the caller's workspace, newWorkspace omitted or false", async () => {
    const { call, managers, newWorkspaces } = await setup();
    for (const [n, extra] of [["1", {}], ["2", { newWorkspace: false }]] as const) {
      const result = await call("agent", "ws-user", { playbook: "iso", inputs: { n }, ...extra });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent?.workspaceId).toBe("ws-user");
    }
    expect(newWorkspaces).toEqual([]);
    expect(managers.map((m) => m.workspaceId)).toEqual(["ws-user", "ws-user"]);
  });

  it("lets two isolated runs share one workspace (each with its own manager)", async () => {
    const { call, managers } = await setup();
    const a = await call("agent", "ws-user", { playbook: "iso", inputs: { n: "1" } });
    const b = await call("agent", "ws-user", { playbook: "iso", inputs: { n: "2" } });
    expect(a.isError).toBeFalsy();
    expect(b.text).toMatch(/starting/);
    expect(managers).toHaveLength(2);
    expect(managers.every((m) => m.workspaceId === "ws-user")).toBe(true);
  });

  it.each([EXAMPLES, path.resolve(__dirname, "..")])("validates the routed playbook through MCP in %s", async (dir) => {
    const { runtime } = await setup();
    const tool = validateTool(runtime);
    const result = await tool.execute(tool.input.parse({ path: dir, playbookId: "route-model" }), { agent: { workspaceId: null } } as never);
    expect(result.structuredContent).toMatchObject({ results: [{ id: "route-model", valid: true, errors: [] }] });
  });

  it("starts a child manager under the caller and subscribes the caller before kickoff", async () => {
    const { call, dir, managers, newWorkspaces, runtime, store, send } = await setup();
    await runtime.watchEvents();
    const result = await call("agent", "ws-user", { playbook: "plain", attachToCaller: true, notifyOnCompletion: true });
    expect(result.isError).toBeFalsy();
    const runId = result.structuredContent!.runId!;
    expect(managers).toEqual([{ workspaceId: "ws-user", title: "Playbook Manager · Plain", parent: "agent" }]);
    expect(newWorkspaces).toEqual([]);
    expect(await runtime.bus.list("agent")).toMatchObject([{ filter: { runId }, types: expect.arrayContaining(["run.completed", "run.failed", "run.canceled"]) }]);
    const run = await runtime.startPlaybook({ id: "mgr-1", workspaceId: "ws-user", cwd: dir }, "plain", {});
    expect(run).toMatchObject({ id: runId, managerAgentId: "mgr-1" });
    await store.mutate(runId, (current) => {
      const now = new Date().toISOString();
      engine.startAttempt(current, "a", { agentId: "worker", brief: "", now, readonlySnapshot: null });
      engine.completeStep(current, "a", { outcome: "success", summary: "Done", now });
    });
    await vi.waitFor(async () => {
      await runtime.watchEvents(Date.now() + 60_000);
      expect(send.mock.calls.some(([message]) => message.includes("run.completed") && message.includes(runId))).toBe(true);
    });
  });

  it.each(["agent", "child"])("can use %s as the existing manager", async (managerAgentId) => {
    const { call, managers, store } = await setup();
    const result = await call("agent", "ws-user", { playbook: "plain", managerAgentId, autoStart: false });
    expect(result.isError).toBeFalsy();
    expect(store.get(result.structuredContent!.runId!)).toMatchObject({ managerAgentId, held: ["a"] });
    expect(managers).toEqual([]);
  });

  it("refuses an agent outside the caller's tree", async () => {
    const { call, managers } = await setup();
    const result = await call("agent", "ws-user", { playbook: "plain", managerAgentId: "unrelated" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("direct subagents");
    expect(managers).toEqual([]);
  });

  it("uses workspaceId instead of the caller's workspace", async () => {
    const { call, newWorkspaces } = await setup();
    const result = await call("agent", "ws-user", { playbook: "iso", workspaceId: "ws-other" });
    expect(result.structuredContent?.workspaceId).toBe("ws-other");
    expect(newWorkspaces).toEqual([]);
  });

  it("newWorkspace: true forces a new workspace", async () => {
    const { call, newWorkspaces } = await setup();
    const result = await call("agent", "ws-user", { playbook: "iso", newWorkspace: true });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: "preparing", workspaceId: null });
    await vi.waitFor(() => expect(newWorkspaces).toEqual(["new-1"]));
  });

  it("a playbook without isolation still always starts in a new workspace, and newWorkspace: false is refused", async () => {
    const { call, newWorkspaces, managers } = await setup();
    const result = await call("agent", "ws-user", { playbook: "plain" });
    expect(result.structuredContent).toMatchObject({ status: "preparing" });
    await vi.waitFor(() => expect(managers).toHaveLength(1));
    const refused = await call("agent", "ws-user", { playbook: "plain", newWorkspace: false });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/isolation: \{ mode: worktree \}/);
    expect(newWorkspaces).toEqual(["new-1"]);
    expect(managers.map((m) => m.workspaceId)).toEqual(["new-1"]);
  });

  it("a ProjectPlaybooksManager still gets a new workspace, even for an isolated playbook, unless it passes an existing workspaceId", async () => {
    const { call, newWorkspaces } = await setup();
    const fresh = await call("project_manager", "ws-hidden", { playbook: "iso" });
    expect(fresh.structuredContent).toMatchObject({ status: "preparing" });
    const refused = await call("project_manager", "ws-hidden", { playbook: "iso", newWorkspace: false });
    expect(refused.isError).toBe(true);
    const inPlace = await call("project_manager", "ws-hidden", { playbook: "iso", inputs: { n: "a" }, workspaceId: "ws-user" });
    expect(inPlace.isError).toBeFalsy();
    expect(inPlace.structuredContent?.workspaceId).toBe("ws-user");
    const forced = await call("project_manager", "ws-hidden", { playbook: "iso", inputs: { n: "b" }, workspaceId: "ws-user", newWorkspace: true });
    expect(forced.structuredContent).toMatchObject({ status: "preparing" });
    const hidden = await call("project_manager", "ws-hidden", { playbook: "iso", workspaceId: "ws-hidden" });
    expect(hidden.isError).toBe(true);
    await vi.waitFor(() => expect(newWorkspaces).toEqual(["new-1", "new-2"]));
  });
});

describe("start_playbook right after another start with the same inputs", () => {
  it("returns the existing run (reused) instead of a second one while its run record does not exist yet", async () => {
    const { call, newWorkspaces, managers } = await setup();
    const first = await call("project_manager", "ws-hidden", { playbook: "iso", inputs: { n: "7" } });
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent?.reused).toBe(false);
    const runId = first.structuredContent!.runId;
    const again = await call("project_manager", "ws-hidden", { playbook: "iso", inputs: { n: "7" } });
    expect(again.isError).toBeFalsy();
    expect(again.structuredContent).toMatchObject({ runId, reused: true, reason: "same_inputs" });
    expect(again.text).toMatch(/NOT started again/);
    expect(newWorkspaces).toEqual(["new-1"]);
    await vi.waitFor(() => expect(managers).toHaveLength(1));
    const other = await call("project_manager", "ws-hidden", { playbook: "iso", inputs: { n: "8" } });
    expect(other.structuredContent?.reused).toBe(false);
    await vi.waitFor(() => expect(newWorkspaces).toHaveLength(2));
  });

  it("treats inputs as identical whatever the key order, and defaults as the explicit default", async () => {
    const { call, newWorkspaces } = await setup();
    await call("project_manager", "ws-hidden", { playbook: "iso" });
    const again = await call("project_manager", "ws-hidden", { playbook: "iso", inputs: { n: "x" } });
    expect(again.structuredContent?.reused).toBe(true);
    await vi.waitFor(() => expect(newWorkspaces).toHaveLength(1));
  });

  it("allow_duplicate: true starts a second run", async () => {
    const { call, newWorkspaces } = await setup();
    const first = await call("project_manager", "ws-hidden", { playbook: "iso", inputs: { n: "7" } });
    const second = await call("project_manager", "ws-hidden", { playbook: "iso", inputs: { n: "7" }, allow_duplicate: true });
    expect(second.structuredContent?.reused).toBe(false);
    expect(second.structuredContent?.runId).not.toBe(first.structuredContent?.runId);
    await vi.waitFor(() => expect(newWorkspaces).toHaveLength(2));
  });

  it("creates the run workspace from its configured origin branch while on a feature branch", async () => {
    const { call, dir, paseo } = await setup();
    await git(dir, ["init", "-b", "main"]);
    await git(dir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "main"]);
    await git(dir, ["remote", "add", "origin", dir]);
    await git(dir, ["switch", "-c", "feature"]);
    await writeFile(path.join(dir, ".paseo/plugins/playbooks/plain.yaml"), `workspace: { base: origin/main }\n${STEPS}`);
    const create = vi.spyOn(paseo.workspaces, "create");
    const result = await call("agent", "ws-user", { playbook: "plain", waitForPreflightMs: 1_000 });
    expect(result.structuredContent).toMatchObject({ status: "manager-started" });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      source: expect.objectContaining({ refName: "refs/remotes/origin/main" }),
    }));
    expect((await git(dir, ["branch", "--show-current"])).trim()).toBe("feature");
  });

  it("returns successful preflight only after dispatching the manager", async () => {
    const { call, managers } = await setup();
    const result = await call("agent", "ws-user", { playbook: "plain", waitForPreflightMs: 1_000 });
    expect(result.structuredContent).toMatchObject({ status: "manager-started", workspaceId: "new-1" });
    expect(managers).toHaveLength(1);
  });

  it("returns the failed launch and its cause within the wait budget", async () => {
    const { call, managers } = await setup({ createFails: { value: true } });
    const result = await call("agent", "ws-user", { playbook: "plain", waitForPreflightMs: 1_000 });
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { status: "failed", error: "pod did not start" },
    });
    expect(managers).toHaveLength(0);
  });

  it("acknowledges and persists the run ID before workspace creation completes", async () => {
    let release!: () => void;
    const createGate = new Promise<void>((resolve) => { release = resolve; });
    const { call, newWorkspaces, runtime, managers } = await setup({ createGate });
    const input = { playbook: "iso", inputs: { n: "9" }, request_id: "slow" };
    const accepted = await call("project_manager", "ws-hidden", input);
    const runId = accepted.structuredContent!.runId!;
    expect(accepted.structuredContent).toMatchObject({ status: "preparing", workspaceId: null });
    expect(newWorkspaces).toHaveLength(0);
    expect(await runtime.pendingLaunch(runId)).toMatchObject({ status: "preparing", workspaceId: null });
    const retry = await call("project_manager", "ws-hidden", input);
    expect(retry.structuredContent).toMatchObject({ runId, reused: true, reason: "request_id" });
    release();
    await vi.waitFor(async () => expect(await runtime.pendingLaunch(runId)).toMatchObject({ status: "manager-started", workspaceId: "new-1" }));
    expect(managers).toHaveLength(1);
    await vi.waitFor(() => expect(newWorkspaces).toHaveLength(1));
  });

  it("shows a reserved launch, links the manager waiting for permission, and gives way to the run record", async () => {
    let release!: () => void;
    const createGate = new Promise<void>((resolve) => { release = resolve; });
    const { call, dir, runtime } = await setup({ createGate, managerWaiting: true });
    const accepted = await call("project_manager", "ws-hidden", { playbook: "plain" });
    const runId = accepted.structuredContent!.runId!;
    try {
      expect(await runtime.overviewLaunches()).toEqual([expect.objectContaining({ runId, workspaceId: null, waiting: false })]);
    } finally {
      release();
    }
    await vi.waitFor(async () => expect(await runtime.overviewLaunches()).toEqual([
      expect.objectContaining({ runId, workspaceId: "new-1", managerAgentId: "mgr-1", waiting: true }),
    ]));
    expect((await runtime.startPlaybook({ id: "mgr-1", workspaceId: "new-1", cwd: dir }, "plain", {})).id).toBe(runId);
    expect(await runtime.overviewLaunches()).toEqual([]);
  });

  it.each(["idle", "error"] as const)("reconciles an archived manager with status %s and keeps dismissed history", async (status) => {
    const { call, runtime, store, paseo, archived } = await setup();
    const accepted = await call("agent", "ws-user", { playbook: "plain", waitForPreflightMs: 1_000 });
    const runId = accepted.structuredContent!.runId!;
    await expect(runtime.dismissLaunch(runId)).rejects.toThrow(/terminal launch reservation/);
    const ref = paseo.agents.ref;
    const archivedAt = "2026-12-10T12:00:00.000Z";
    const snapshot = vi.spyOn(paseo.agents, "ref").mockImplementation((id) => ({
      ...ref(id),
      refresh: async () => { throw new Error("manager lookup unavailable"); },
    }));
    expect(await runtime.overviewLaunches()).toMatchObject([{ runId, dismissible: false, error: null }]);
    expect(await runtime.pendingLaunch(runId)).toMatchObject({ status: "manager-started" });
    snapshot.mockImplementation((id) => ({
      ...ref(id),
      refresh: async () => {
        const { agent } = await ref(id).refresh();
        return { agent: { ...agent, status, archivedAt } } as never;
      },
    }));
    const history = { runId, status: "failed", error: expect.stringContaining(archivedAt) };
    expect(await runtime.overviewLaunches()).toMatchObject([{ runId, error: history.error, dismissible: true }]);
    await Promise.all([runtime.dismissLaunch(runId), runtime.dismissLaunch(runId)]);
    expect(await runtime.overviewLaunches()).toEqual([]);
    expect(await runtime.pendingLaunch(runId)).toMatchObject(history);
    expect(archived).toEqual([]);

    const reloaded = new Runtime(store, { autoStartAgents: false });
    runtimes.push(reloaded);
    await reloaded.attach(paseo as never);
    expect(await reloaded.overviewLaunches()).toEqual([]);
    expect(await reloaded.pendingLaunch(runId)).toMatchObject(history);
  });

  it("delivers completion to a launch subscriber and keeps the outcome readable after workspace archive", async () => {
    let release!: () => void;
    const createGate = new Promise<void>((resolve) => { release = resolve; });
    const { call, store, dir, runtime, archived, send } = await setup({ createGate });
    await writeFile(path.join(dir, ".paseo/plugins/playbooks/plain.yaml"), `title: Plain\nworkspace: { archive: on_end }\n${STEPS}`);
    const invoke = async (target: Runtime, name: string, input: unknown) => {
      const tool = runTools(target).find((candidate) => candidate.name === name)!;
      return tool.execute(tool.input.parse(input), { agent: { id: "hub", workspaceId: null } } as never);
    };
    const accepted = await call("project_manager", "ws-hidden", { playbook: "plain" });
    expect(accepted.structuredContent).toMatchObject({ status: "preparing" });
    const runId = accepted.structuredContent!.runId!;
    const subscribe = (id: string) => invoke(runtime, "subscribe_events", { types: ["run.completed"], filter: { runId: id } });
    expect((await subscribe("run_000000")).isError).toBe(true);
    expect((await subscribe(runId)).structuredContent).toMatchObject({ subscription: { filter: { runId } } });
    await runtime.watchEvents();

    release();
    await vi.waitFor(async () => expect(await runtime.pendingLaunch(runId)).toMatchObject({ status: "manager-started" }));
    const run = await runtime.startPlaybook({ id: "mgr-1", workspaceId: "new-1", cwd: dir }, "plain", {});
    expect(run.id).toBe(runId);
    await store.mutate(runId, (current) => {
      const now = new Date().toISOString();
      engine.startAttempt(current, "a", { agentId: "step-agent", brief: "", now, readonlySnapshot: null });
      engine.completeStep(current, "a", { outcome: "success", summary: "Filed both issues", now });
    });
    await runtime.onTurnEnded("hub", "completed");
    await runtime.archivesSettled();
    expect(archived).toEqual(["new-1"]);
    expect(store.get(runId)?.workspaceArchive).toBe("done");
    await runtime.watchEvents();
    expect(send).toHaveBeenCalledWith(expect.stringContaining("run.completed"), expect.anything());

    const reloaded = new RunStore(store.dir);
    await reloaded.init();
    const reader = new Runtime(reloaded);
    runtimes.push(reader);
    // The restarted reader has no agent API, so reading the outcome cannot reopen the manager.
    const final = { status: "completed", steps: { a: { outcome: "success", summary: "Filed both issues" } } };
    expect((await invoke(runtime, "get_run", { runId })).structuredContent).toMatchObject(final);
    expect((await invoke(reader, "get_run", { runId })).structuredContent).toMatchObject(final);
  });

  it("reports a failed launch through its original request id", async () => {
    const { call, newWorkspaces, runtime } = await setup({ createFails: { value: true } });
    const input = { playbook: "iso", inputs: { n: "3" }, request_id: "r1" };
    const first = await call("project_manager", "ws-hidden", input);
    const runId = first.structuredContent!.runId!;
    await vi.waitFor(async () => expect(await runtime.pendingLaunch(runId)).toMatchObject({ status: "failed" }));
    const retry = await call("project_manager", "ws-hidden", input);
    expect(retry.structuredContent).toMatchObject({ runId, status: "failed", reused: true });
    await runtime.dismissLaunch(runId);
    expect(await runtime.overviewLaunches()).toEqual([]);
    expect(await runtime.pendingLaunch(runId)).toMatchObject({ status: "failed", error: "pod did not start" });
    expect(newWorkspaces).toHaveLength(0);
    const clash = await call("project_manager", "ws-hidden", { ...input, inputs: { n: "6" } });
    expect(clash.isError).toBe(true);
    expect(clash.text).toMatch(/request_id/);
  });

  it("an active run is reused with its real status; once it ended it is not", async () => {
    const { call, newWorkspaces, store, dir } = await setup();
    const playbook = (await loadPlaybooks(dir, { projectId: "p" })).entries.find((e) => e.id === "plain")!.playbook!;
    const run = engine.newRun({ id: "run_old", playbook, workspaceId: "ws-old", workspaceDir: dir, projectId: "p", branch: "b", managerAgentId: "m", inputs: { n: "x" }, now: new Date().toISOString() });
    await store.create(run);
    const reused = await call("agent", "ws-user", { playbook: "plain" });
    expect(reused.structuredContent).toMatchObject({ runId: "run_old", reused: true, status: run.status });
    expect(newWorkspaces).toHaveLength(0);
    await store.mutate("run_old", (current) => void Object.assign(current, { status: "completed" }));
    const fresh = await call("agent", "ws-user", { playbook: "plain" });
    expect(fresh.structuredContent).toMatchObject({ reused: false });
    expect(fresh.structuredContent?.runId).not.toBe("run_old");
    await vi.waitFor(() => expect(newWorkspaces).toHaveLength(1));
  });
});

describe("start_playbook parameters", () => {
  it("accepts allow_duplicate and request_id, refuses an empty request_id", () => {
    const start = managerTools(null as never).find((tool) => tool.name === "start_playbook")!;
    expect(start.input.safeParse({ playbook: "x", allow_duplicate: true, request_id: "a" }).success).toBe(true);
    expect(start.input.safeParse({ playbook: "x", request_id: "" }).success).toBe(false);
    expect(start.description).toMatch(/list_runs/);
  });
});
