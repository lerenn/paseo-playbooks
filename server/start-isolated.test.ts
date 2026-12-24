import { access, readFile, cp, mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PolicyGuard } from "./capabilities";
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

async function externalRepo(callerDir: string) {
  const repo = await realpath(await mkdtemp(path.join(tmpdir(), "playbooks-external-")));
  temps.push(repo);
  const commit = (message: string) => git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", message]);
  await git(repo, ["init", "-b", "main"]);
  await writeFile(path.join(repo, "marker"), "main\n");
  await git(repo, ["add", "marker"]);
  await commit("main");
  await git(repo, ["switch", "-c", "release"]);
  await cp(path.join(callerDir, ".paseo"), path.join(repo, ".paseo"), { recursive: true });
  await rm(path.join(repo, ".paseo/plugins/playbooks/plain.yaml"));
  await writeFile(path.join(repo, ".paseo/plugins/playbooks/iso.yaml"), `title: From release\nisolation: { mode: worktree }\n${STEPS}`);
  await writeFile(path.join(repo, "marker"), "release\n");
  await git(repo, ["add", "."]);
  await commit("release");
  const sha = (await git(repo, ["rev-parse", "HEAD"])).trim();
  await git(repo, ["switch", "main"]);
  return { repo, sha };
}

async function setup(opts: { guard?: PolicyGuard; createGate?: Promise<void>; createFails?: { value: boolean }; managerWaiting?: boolean; loseManagerReply?: boolean; managerModeMismatch?: boolean } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "start-iso-"));
  temps.push(dir);
  const root = path.join(dir, ".paseo/plugins/playbooks");
  await mkdir(root, { recursive: true });
  await cp(path.join(EXAMPLES, ".paseo/plugins/playbooks/roles"), path.join(root, "roles"), { recursive: true });
  await writeFile(path.join(root, "iso.yaml"), `title: Iso\nmanager: { mode: dedicated }\nisolation: { mode: worktree }\ninputs:\n  n: { type: string, default: x }\n${STEPS}`);
  await writeFile(path.join(root, "plain.yaml"), `title: Plain\nmanager: { mode: dedicated }\ninputs:\n  n: { type: string, default: x }\n${STEPS}`);
  const guard = opts.guard;
  const store = new RunStore(path.join(dir, "runs"), guard && {
    admission: run => guard.check(run),
    beforeGates: (run, previous) => guard.gates(run, previous),
  });
  await store.init();
  const managers: Array<{ workspaceId: string; title: string; parent?: string | undefined }> = [];
  const managerIds = new Map<string, string>();
  const managerConfigs = new Map<string, { provider: string; modeId?: string; thinkingOptionId?: string }>();
  const startTool = (runtime: Runtime) => managerTools(runtime).find((tool) => tool.name === "start_playbook")!;
  let loseManagerReply = opts.loseManagerReply;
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
      create: async (input: { title: string; parent?: string; idempotencyKey?: string; config: { provider: string; modeId?: string; thinkingOptionId?: string } }) => {
        let managerId = input.idempotencyKey ? managerIds.get(input.idempotencyKey) : undefined;
        if (!managerId) {
          managers.push({ workspaceId: id, title: input.title, parent: input.parent });
          managerId = `mgr-${managers.length}`;
          managerConfigs.set(managerId, input.config);
          if (input.idempotencyKey) managerIds.set(input.idempotencyKey, managerId);
        }
        if (loseManagerReply) {
          loseManagerReply = false;
          throw new Error("manager creation response lost");
        }
        return { id: managerId, send: async () => undefined };
      },
    },
  });
  const paseo = {
    agents: {
      list: async () => ({ entries: [] }),
      ref: (agentId: string) => ({ refresh: async () => {
        const config = managerConfigs.get(agentId);
        const [provider, model] = config?.provider.split("/") ?? ["claude", null];
        return { agent: { id: agentId, workspaceId: "ws-user", cwd: dir, parentAgentId: agentId === "child" ? "agent" : null, status: "idle", provider, model, currentModeId: opts.managerModeMismatch ? "default" : config?.modeId, thinkingOptionId: config?.thinkingOptionId, archivedAt: null, pendingPermissions: opts.managerWaiting && agentId.startsWith("mgr-") ? [{ id: "request" }] : [] } };
      }, send, reload: async () => undefined, archive: async () => undefined }),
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
    providers: {
      listModels: async (provider: string) => ({ provider, models: [{ id: "claude-haiku-5-5", thinkingOptions: [{ id: "high" }] }] }),
      listModes: async (provider: string) => ({ provider, modes: [{ id: "requested" }] }),
    },
  };
  const runtime = new Runtime(store, { autoStartAgents: false, debounceMs: 0 }, undefined, guard);
  runtimes.push(runtime);
  await runtime.attach(paseo as never);
  vi.spyOn(runtime, "isProjectPlaybooksManager").mockImplementation(async (id: string) => id === "project_manager");
  const call = (agentId: string, workspaceId: string | null, input: Record<string, unknown>, reader = runtime) =>
    (startTool(reader).execute as (input: unknown, ctx: unknown) => Promise<{ isError?: boolean; text: string; structuredContent?: { workspaceId: string; runId?: string; reused?: boolean; reason?: string; status?: string; managerAgentId?: string } }>)(
      { inputs: {}, autoStart: true, waitForPreflightMs: 0, ...input },
      { agent: { id: agentId, workspaceId, cwd: dir } },
    );
  return { call, managers, newWorkspaces, store, dir, runtime, paseo, archived, send };
}

describe("start_playbook and isolation: worktree", () => {
  it("preflights and runs on a separate repo while retaining the caller workspace and guarding the source checkout", async () => {
    const { call, dir, managers, newWorkspaces, archived, runtime, store } = await setup();
    const { repo, sha } = await externalRepo(dir);
    await rm(path.join(dir, ".paseo"), { recursive: true });
    await expect(git(dir, ["rev-parse", "--show-toplevel"])).rejects.toThrow();
    const target = { repo, baseRef: "release" };
    const validator = validateTool(runtime);
    const context = { agent: { cwd: dir, workspaceId: "ws-user" } } as never;
    const preview = await validator.execute(validator.input.parse({ ...target, playbookId: "iso" }), context);
    expect(preview.structuredContent).toMatchObject({
      checkout: { repo, ref: "release", sha }, results: [{ id: "iso", source: "origin", valid: true }],
    });
    expect(managers).toHaveLength(0);

    const result = await call("agent", "ws-user", { ...target, playbook: "iso", autoStart: false, request_id: "external" });
    expect(result.structuredContent).toMatchObject({ workspaceId: "ws-user", managerAgentId: "mgr-1" });
    const run = store.get(result.structuredContent!.runId!)!;
    expect(run).toMatchObject({
      workspaceId: "ws-user", workspaceDir: dir, workspaceCreated: false,
      playbook: { title: "From release" },
      definition: { source: "origin", ref: "release", sha },
      worktree: { sourceRepo: repo, base: "release", baseSha: sha },
    });
    expect(managers[0]).toMatchObject({ workspaceId: "ws-user", parent: "agent" });
    await runtime.startStep("mgr-1", run.id, "a", "");
    expect(managers[1]).toMatchObject({ workspaceId: "ws-user", parent: "mgr-1" });
    expect(newWorkspaces).toEqual([]);
    expect((await git(run.worktree!.path, ["rev-parse", "HEAD"])).trim()).toBe(sha);
    expect((await git(repo, ["branch", "--show-current"])).trim()).toBe("main");
    const reloaded = new RunStore(store.dir);
    await reloaded.init();
    expect(reloaded.get(run.id)?.worktree?.sourceRepo).toBe(repo);

    await writeFile(path.join(repo, "untracked"), "new source checkout change");
    await runtime.cancelRun(run.id, "stop", null);
    await runtime.onTurnEnded("mgr-1", "completed");
    expect(store.get(run.id)?.worktree).toMatchObject({ state: "kept", keptFor: "violation" });
    await rm(path.join(repo, "untracked"));
    await runtime.onTurnEnded("mgr-1", "completed");
    expect(store.get(run.id)?.worktree?.state).toBe("removed");
    await expect(access(run.worktree!.path)).rejects.toThrow();
    expect(archived).toEqual([]);
    const restarted = await runtime.restartRun(run.id, "a", null, "agent");
    expect(restarted.run.worktree).toMatchObject({ sourceRepo: repo, state: "active", baseSha: sha });
    expect((await git(restarted.run.worktree!.path, ["rev-parse", "HEAD"])).trim()).toBe(sha);
    await reloaded.close();
  });

  it.each(["missing", "HEAD~0"])("refuses invalid external base %s before creating a manager in either entry point", async (baseRef) => {
    const { call, dir, managers, runtime } = await setup();
    const { repo } = await externalRepo(dir);
    const input = { repo, baseRef };
    const validator = validateTool(runtime);
    const preview = await validator.execute(validator.input.parse({ ...input, playbookId: "iso" }), { agent: { cwd: dir, workspaceId: "ws-user" } } as never);
    const started = await call("agent", "ws-user", { ...input, playbook: "iso" });
    for (const result of [preview, started]) expect(result).toMatchObject({ isError: true, text: expect.stringContaining(`baseRef "${baseRef}"`) });
    expect(managers).toHaveLength(0);
  });

  it("uses the caller's isolated playbook when the selected commit has no definition for it", async () => {
    const { call, dir, store } = await setup();
    const { repo } = await externalRepo(dir);
    const result = await call("agent", "ws-user", { repo, baseRef: "main", playbook: "iso" });
    expect(store.get(result.structuredContent!.runId!)).toMatchObject({
      playbook: { title: "Iso" },
      definition: { source: "workspace" },
      worktree: { sourceRepo: repo, base: "main" },
    });
  });

  it("resumes a cross-repository request on the original commit if the ref moves", async () => {
    const { call, dir, managers, paseo, runtime, store } = await setup({ loseManagerReply: true });
    const { repo, sha } = await externalRepo(dir);
    const input = { playbook: "iso", repo, baseRef: "release", request_id: "pinned" };
    expect(await call("agent", "ws-user", input)).toMatchObject({ isError: true, text: expect.stringMatching(/response lost/) });
    await runtime.dispose();
    await git(repo, ["update-ref", "refs/heads/release", "refs/heads/main"]);

    const reloaded = new RunStore(store.dir);
    await reloaded.init();
    const reader = new Runtime(reloaded, { autoStartAgents: false });
    runtimes.push(reader);
    await reader.attach(paseo as never);
    const resumed = await call("agent", "ws-user", input, reader);
    expect(resumed.structuredContent).toMatchObject({ workspaceId: "ws-user", managerAgentId: "mgr-1" });
    expect(reloaded.get(resumed.structuredContent!.runId!)).toMatchObject({
      playbook: { title: "From release" },
      worktree: { sourceRepo: repo, base: "release", baseSha: sha },
    });
    expect(managers).toHaveLength(1);
  });
  const exactTarget = { provider: "claude", model: "claude-haiku-5-5", mode: "requested", thinking: "high" };

  it("verifies the chosen child manager before sending kickoff", async () => {
    const { call, send, store } = await setup();
    const result = await call("agent", "ws-user", { playbook: "plain", attachToCaller: true, managerTarget: exactTarget });
    expect(result.structuredContent).toMatchObject({ managerAgentId: "mgr-1", runId: expect.any(String) });
    expect(store.get(result.structuredContent!.runId!)?.managerAgentId).toBe("mgr-1");
    expect(send).toHaveBeenCalledWith(expect.stringContaining("You are now the Playbook Manager"), expect.anything());
  });

  it.each([{ mode: "missing" }, { model: "missing" }, { thinking: "missing" }])("refuses an unavailable exact manager target %j before creating a manager", async (override) => {
    const { call, managers, send } = await setup();
    const result = await call("agent", "ws-user", { playbook: "plain", attachToCaller: true, managerTarget: { ...exactTarget, ...override } });
    expect(result).toMatchObject({ isError: true, text: expect.stringMatching(/missing/) });
    expect(managers).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("withholds kickoff if the daemon reports a different manager mode", async () => {
    const { call, managers, send, store } = await setup({ managerModeMismatch: true });
    const result = await call("agent", "ws-user", { playbook: "plain", attachToCaller: true, managerTarget: exactTarget });
    expect(result).toMatchObject({ isError: true, text: expect.stringMatching(/requested mode.*Kickoff was withheld/) });
    expect(managers).toHaveLength(1);
    expect(store.list()).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });
  it.each([undefined, true])("recovers an in-place request after reload (lost manager reply: %s)", async (loseManagerReply) => {
    const { call, dir, managers, paseo, runtime, store } = await setup(loseManagerReply ? { loseManagerReply } : {});
    await git(dir, ["init", "-b", "main"]);
    await git(dir, ["add", ".paseo"]);
    await git(dir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "playbooks"]);
    const input = { playbook: "iso", inputs: { n: "durable" }, request_id: "retry", allow_duplicate: true };
    const original = await call("agent", "ws-user", input);
    if (loseManagerReply) expect(original).toMatchObject({ isError: true, text: expect.stringMatching(/response lost/) });
    else expect(original.structuredContent).toMatchObject({ workspaceId: "ws-user", managerAgentId: "mgr-1" });
    expect(managers).toHaveLength(1);
    await runtime.dispose();

    const reloaded = new RunStore(store.dir);
    await reloaded.init();
    const reader = new Runtime(reloaded, { autoStartAgents: false });
    runtimes.push(reader);
    await reader.attach(paseo as never);
    const retry = (args: typeof input) => call("agent", "ws-user", args, reader);
    const mismatch = await retry({ ...input, inputs: { n: "changed" } });
    expect(mismatch).toMatchObject({ isError: true, text: expect.stringMatching(/request_id/) });
    const results = await Promise.all([retry(input), retry(input)]);
    const runId = results[0]!.structuredContent?.runId;
    expect(runId).toBeTruthy();
    for (const result of results) expect(result.structuredContent).toMatchObject({ runId, workspaceId: "ws-user", managerAgentId: "mgr-1" });
    const reused = results.filter((result) => result.structuredContent?.reused);
    expect(reused).toHaveLength(loseManagerReply ? 1 : 2);
    for (const result of reused) expect(result.structuredContent?.reason).toBe("request_id");
    if (!loseManagerReply) expect(runId).toBe(original.structuredContent!.runId);
    expect(reloaded.list()).toHaveLength(1);
    expect(managers).toHaveLength(1);
  });

  it("recovers an attached manager's run and completion subscription after reloading", async () => {
    const { call, managers, paseo, runtime, store } = await setup();
    const input = { playbook: "plain", attachToCaller: true, notifyOnCompletion: true, request_id: "attached" };
    const original = await call("agent", "ws-user", input);
    expect(original.structuredContent).toMatchObject({ managerAgentId: "mgr-1", subscriptionId: expect.any(String) });
    expect(managers[0]).toMatchObject({ parent: "agent" });
    await runtime.dispose();

    const reloaded = new RunStore(store.dir);
    await reloaded.init();
    const reader = new Runtime(reloaded, { autoStartAgents: false });
    runtimes.push(reader);
    await reader.attach(paseo as never);
    const recovered = await call("agent", "ws-user", input, reader);
    expect(recovered.structuredContent).toMatchObject({ ...original.structuredContent, reused: true, reason: "request_id" });
    expect(reloaded.list()).toHaveLength(1);
    expect(managers).toHaveLength(1);
  });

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

  it.each([EXAMPLES, path.resolve(__dirname, "..")])("validates the playbooks through MCP in %s", async (dir) => {
    const { runtime } = await setup();
    const tool = validateTool(runtime);
    const result = await tool.execute(tool.input.parse({ path: dir }), { agent: { workspaceId: null } } as never);
    const entries = (result.structuredContent as { results: Array<{ id: string; valid: boolean }> }).results;
    expect(entries).toContainEqual(expect.objectContaining({ id: "route-model", valid: true }));
    expect(entries.filter((entry) => !entry.valid)).toEqual([]);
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
    const { call, newWorkspaces, runtime } = await setup();
    const first = await call("project_manager", "ws-hidden", { playbook: "iso", inputs: { n: "7" } });
    const second = await call("project_manager", "ws-hidden", { playbook: "iso", inputs: { n: "7" }, allow_duplicate: true });
    expect(second.structuredContent?.reused).toBe(false);
    expect(second.structuredContent?.runId).not.toBe(first.structuredContent?.runId);
    await vi.waitFor(() => expect(newWorkspaces).toHaveLength(2));
    // Workspace creation is acknowledged before the saved manager-started receipt.
    for (const result of [first, second]) {
      const launch = await runtime.pendingLaunch(result.structuredContent!.runId!);
      expect(await runtime.waitForLaunch(launch!, 5_000)).toMatchObject({ status: "manager-started" });
    }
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
    await writeFile(path.join(dir, ".paseo/plugins/playbooks/plain.yaml"), `title: Plain\nmanager: { mode: dedicated }\nworkspace: { archive: on_end }\n${STEPS}`);
    const invoke = async (target: Runtime, name: string, input: unknown) => {
      const tool = runTools(target).find((candidate) => candidate.name === name)!;
      return tool.execute(tool.input.parse(input), { agent: { id: "hub", workspaceId: null } } as never);
    };
    const accepted = await call("project_manager", "ws-hidden", { playbook: "plain" });
    expect(accepted.structuredContent).toMatchObject({ status: "preparing" });
    const runId = accepted.structuredContent!.runId!;
    const watch = () => invoke(runtime, "get_run", { runId, view: "batch", watch: true });
    const waiting = await watch();
    const { subscriptionId } = waiting.structuredContent as { subscriptionId: string };
    expect(waiting.structuredContent).toMatchObject({ status: "preparing", subscriptionId: expect.any(String), items: [] });
    const subscribe = (id: string) => invoke(runtime, "subscribe_events", { types: ["run.completed"], filter: { runId: id } });
    expect((await subscribe("run_000000")).isError).toBe(true);
    expect((await subscribe(runId)).structuredContent).toMatchObject({ subscription: { filter: { runId } } });
    await runtime.watchEvents();

    release();
    await vi.waitFor(async () => expect(await runtime.pendingLaunch(runId)).toMatchObject({ status: "manager-started" }));
    const run = await runtime.startPlaybook({ id: "mgr-1", workspaceId: "new-1", cwd: dir }, "plain", {});
    expect((await watch()).structuredContent).toMatchObject({ subscriptionId, runs: 1 });
    const events = (await runtime.bus.recent({ treeRunId: runId, types: ["launch.changed"] })).events;
    expect(events.map(event => event.payload.status)).toContain("manager-started");
    expect(events.at(-1)?.payload.status).toBe("saved");
    await runtime.unsubscribeEvents("hub", subscriptionId);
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

  it.each([
    ["caller", "Protected launch caller unavailable", ["bind"]],
    ["settlement", "Run capability settlement unavailable", ["bind", "settle"]],
    ["provision", "Provision refused", ["bind", "settle", "claim"]],
    ["interrupted", "preparation was interrupted", ["bind", "settle", "claim"]],
    ["success", "", ["bind", "settle", "claim", "start"]],
  ] as const)("journals protected preparation across reload without replay (%s)", async (mode, error, expected) => {
    const effects: string[] = [];
    const capability = "artifact-reader";
    let closing: Promise<void> | undefined;
    const guard = new PolicyGuard({
      id: capability,
      governs: run => run.requiredCapability === capability,
      check() {},
      current: () => true,
      preflight: async ctx => ctx.phase,
      async settle(ctx) {
        if (ctx.phase !== "provision") return true;
        effects.push("settle");
        return mode !== "settlement";
      },
      launch: {
        applies: book => book === "plain",
        bind(_project, runId, caller, request) {
          effects.push("bind");
          return { runId, caller, capability, record: request!.key };
        },
        check: job => job.reservation.binding!,
        provision() {
          effects.push("claim");
          if (mode === "provision") throw Error("Provision refused");
          if (mode === "interrupted") closing = runtime.dispose();
        },
        async start() { effects.push("start"); },
      },
    }, { requiredCapability: (_, book) => book === "plain" ? capability : undefined });
    const { call, dir, runtime, store, paseo, newWorkspaces, managers } = await setup({ guard });
    const ref = paseo.agents.ref;
    vi.spyOn(paseo.agents, "ref").mockImplementation(id =>
      mode === "caller" && id === "agent" && effects.length > 0
        ? { ...ref(id), refresh: async () => null as never }
        : ref(id));
    const input = {
      playbook: "plain", managerMode: "caller", request_id: "guarded", autoStart: false, waitForPreflightMs: 2000,
    };
    const first = await call("agent", "ws-user", input);
    const runId = first.structuredContent!.runId!;
    const status = mode === "success" ? "manager-started" : mode === "interrupted" ? "recovery-required" : "failed";
    const history = { runId, status, ...(error && { error: expect.stringContaining(error) }) };
    if (mode !== "interrupted") {
      expect(first.structuredContent, first.text).toMatchObject(history);
      if (mode === "success") expect(await runtime.pendingLaunch(runId)).toBeUndefined();
      else expect(await runtime.pendingLaunch(runId)).toMatchObject(history);
    }
    await (closing ?? runtime.dispose());

    const restored = new RunStore(store.dir, {
      admission: run => guard.check(run),
      beforeGates: (run, previous) => guard.gates(run, previous),
    });
    await restored.init();
    const reader = new Runtime(restored, { autoStartAgents: false }, undefined, guard);
    runtimes.push(reader);
    await reader.attach(paseo as never);
    const pending = await reader.pendingLaunch(runId);
    if (status === "manager-started") expect(pending).toBeUndefined();
    else expect(pending).toMatchObject(history);
    const journal = path.join(dir, "launch-intents", "jobs", `${runId}.json`);
    expect(JSON.parse(await readFile(journal, "utf8"))).toMatchObject(history);
    if (status === "failed") {
      expect(await reader.overviewLaunches()).toMatchObject([{ runId, dismissible: true, error }]);
      await reader.dismissLaunch(runId);
      expect(await reader.overviewLaunches()).toEqual([]);
    } else if (status === "recovery-required") {
      expect(await reader.overviewLaunches()).toMatchObject([{ runId, dismissible: false }]);
    } else {
      expect(restored.get(runId)).toMatchObject({ managerAgentId: "agent", requiredCapability: capability });
    }
    const repeated = await call("agent", "ws-user", input, reader);
    expect(repeated.structuredContent).toMatchObject({ ...history, reused: true });
    expect(effects).toEqual(expected);
    expect(managers).toEqual([]);
    expect(newWorkspaces).toHaveLength(mode === "success" ? 1 : 0);
    expect(restored.list()).toHaveLength(mode === "success" ? 1 : 0);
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

describe("deferred starts", () => {
  async function queueFixture(options?: Parameters<typeof setup>[0]) {
    const fixture = await setup(options);
    const { dir } = fixture;
    await git(dir, ["init", "-b", "main"]);
    await git(dir, ["add", ".paseo"]);
    await git(dir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "Playbooks"]);
    return fixture;
  }

  it("atomically claims work across entry points and agents through deferral, reload, dismissal and replay", async () => {
    const { call, dir, newWorkspaces, runtime, store, paseo } = await queueFixture();
    const definition = `start:
  claim: { group: delivery, input: key }
  after: [{ run: { id: run_dependency, outcome: success } }]
inputs: { key: { type: string, required: true }, batch: { type: string } }
${STEPS}`;
    for (const name of ["direct", "pool"]) await writeFile(path.join(dir, ".paseo/plugins/playbooks", name + ".yaml"), definition);
    const requests = [
      { playbook: "direct", inputs: { key: "Item-1" }, request_id: "direct-one" },
      { playbook: "pool", inputs: { key: "item-1", batch: "other" }, request_id: "pool-one" },
    ];
    const results = await Promise.all(requests.map((request, index) => call("owner" + index, "ws-user", request)));
    const winner = results.findIndex(r => r.structuredContent?.runId);
    expect(winner).toBeGreaterThanOrEqual(0);
    const owner = results[winner]!.structuredContent!.runId!;
    const loser = 1 - winner;
    expect(results[loser]!.text).toContain("already claimed by " + owner);
    expect(await runtime.overviewLaunches()).toHaveLength(1);
    await runtime.dispose();
    const restored = new Runtime(store, { autoStartAgents: false });
    runtimes.push(restored);
    await restored.attach(paseo as never);
    expect((await call("owner" + winner, "ws-user", requests[winner]!, restored)).structuredContent).toMatchObject({ runId: owner, reused: true });
    expect((await call("other", "ws-user", requests[loser]!, restored)).text).toContain("already claimed by " + owner);
    await restored.dismissLaunch(owner);
    expect((await call("other", "ws-user", requests[loser]!, restored)).structuredContent).toMatchObject({ status: "deferred" });
    expect(newWorkspaces).toHaveLength(0);
  });

  it("preserves the reservation and its typed inputs across reload, and remembers dismissal", async () => {
    const { call, dir, newWorkspaces, runtime, store, paseo } = await queueFixture();
    const input = {
      playbook: "plain", inputs: { n: "release" }, request_id: "ship-child",
      after: [{ run: { id: "run_abcd12", outcome: "success" } }],
    };
    const accepted = await call("agent", "ws-user", input);
    expect(accepted.structuredContent).toMatchObject({ status: "deferred", workspaceId: null });
    const runId = accepted.structuredContent!.runId!;
    await runtime.reconcileDeferredStarts();
    expect(newWorkspaces).toHaveLength(0);
    const journal = path.join(dir, "launch-intents", "jobs", `${runId}.json`);
    expect(JSON.parse(await readFile(journal, "utf8"))).toMatchObject({
      status: "deferred", runId, reservation: { playbook: { id: "plain" }, inputs: { n: "release" } },
    });
    await runtime.dispose();
    const restored = new Runtime(store, { autoStartAgents: false, debounceMs: 0 });
    runtimes.push(restored);
    await restored.attach(paseo as never);
    await restored.reconcileDeferredStarts();
    expect(await restored.overviewLaunches()).toEqual([expect.objectContaining({ runId, deferred: "deferred", dismissible: true })]);
    expect((await call("agent", "ws-user", input, restored)).structuredContent).toMatchObject({ runId, reused: true });
    await restored.dismissLaunch(runId);
    expect(await restored.overviewLaunches()).toEqual([]);
    expect(JSON.parse(await readFile(journal, "utf8"))).toMatchObject({ status: "dismissed", runId });
    expect((await call("agent", "ws-user", input, restored)).structuredContent).toMatchObject({ runId, status: "dismissed", reused: true });
    expect(newWorkspaces).toHaveLength(0);
  });

  it("lets a dismissal win against a check that has already started", async () => {
    const { call, dir, newWorkspaces, runtime } = await queueFixture();
    const check = path.join(dir, "check");
    await writeFile(check, `#!/bin/sh
touch checking
while [ ! -f release-check ]; do sleep 0.05; done
printf '%s' '{"status":"ready"}'
`, { mode: 0o700 });
    await writeFile(path.join(dir, "start-checks.json"), JSON.stringify({ fixture: check }));
    const launch = await call("agent", "ws-user", {
      playbook: "plain", after: [{ check: { name: "fixture", inputs: {} } }],
    });
    const runId = launch.structuredContent!.runId!;
    await vi.waitFor(() => access(path.join(dir, "checking")));
    await runtime.dismissLaunch(runId);
    await writeFile(path.join(dir, "release-check"), "");
    await runtime.reconcileDeferredStarts();
    expect(await runtime.pendingLaunch(runId)).toMatchObject({ status: "dismissed" });
    expect(newWorkspaces).toHaveLength(0);
  });

  it("persists the next external check time and retains evaluator state through reload", async () => {
    const { call, dir, runtime, store, paseo } = await queueFixture();
    const check = path.join(dir, "check");
    await writeFile(check, `#!/bin/sh
cat >/dev/null
echo checked >> checks
printf '%s' '{"status":"waiting","blockers":[{"ref":"pr","detail":"open"}],"state":{"dependency":"pr"}}'
`, { mode: 0o700 });
    await writeFile(path.join(dir, "start-checks.json"), JSON.stringify({
      fixture: { executable: check, intervalMs: 120_000 },
    }));
    const launch = await call("agent", "ws-user", {
      playbook: "plain", after: [{ check: { name: "fixture", inputs: {} } }],
    });
    const runId = launch.structuredContent!.runId!;
    await runtime.reconcileDeferredStarts();
    const journal = path.join(dir, "launch-intents", "jobs", `${runId}.json`);
    const { deferred } = JSON.parse(await readFile(journal, "utf8"));
    expect(deferred.states).toEqual([{ dependency: "pr" }]);
    expect(deferred.nextCheckAt - Date.now()).toBeGreaterThan(115_000);
    await runtime.dispose();

    const restored = new Runtime(store, { autoStartAgents: false, debounceMs: 0 });
    runtimes.push(restored);
    await restored.attach(paseo as never);
    await restored.reconcileDeferredStarts();
    expect(await readFile(path.join(dir, "checks"), "utf8")).toBe("checked\n");
    expect(await restored.pendingLaunch(runId)).toMatchObject({
      status: "deferred", blockers: [{ ref: "pr", detail: "open" }],
    });
  });

  it("dismisses a terminal deferred launch and preserves the failure journal", async () => {
    const { call, dir, runtime, store, paseo } = await queueFixture({ createFails: { value: true } });
    const check = path.join(dir, "check");
    await writeFile(check, `#!/bin/sh
cat >/dev/null
printf '%s' '{"status":"ready"}'
`, { mode: 0o700 });
    await writeFile(path.join(dir, "start-checks.json"), JSON.stringify({ fixture: check }));
    const launch = await call("agent", "ws-user", {
      playbook: "plain", after: [{ check: { name: "fixture", inputs: {} } }],
    });
    const runId = launch.structuredContent!.runId!;
    await vi.waitFor(async () => expect(await runtime.overviewLaunches()).toContainEqual(
      expect.objectContaining({ runId, dismissible: true, error: "pod did not start" }),
    ));
    await Promise.all([runtime.dismissLaunch(runId), runtime.dismissLaunch(runId)]);
    expect(await runtime.overviewLaunches()).toEqual([]);
    await runtime.dispose();

    const restored = new Runtime(store, { autoStartAgents: false, debounceMs: 0 });
    runtimes.push(restored);
    await restored.attach(paseo as never);
    expect(await restored.overviewLaunches()).toEqual([]);
    expect(await restored.pendingLaunch(runId)).toMatchObject({ status: "failed", error: "pod did not start" });
  });

  it("blocks success prerequisites for canceled runs and admits terminal prerequisites exactly once", async () => {
    const { call, dir, runtime, store, newWorkspaces } = await queueFixture();
    const playbook = (await loadPlaybooks(dir, { projectId: "p" })).entries.find(({ id }) => id === "plain")!.playbook!;
    const upstream = engine.newRun({ id: "run_abcd12", playbook, workspaceId: "ws-user", workspaceDir: dir, projectId: "p", branch: "main", managerAgentId: "agent", inputs: {}, now: new Date().toISOString() });
    await store.create({ ...upstream, status: "canceled" });
    const launch = async (outcome: "success" | "terminal") =>
      (await call("agent", "ws-user", { playbook: "plain", inputs: { n: outcome }, after: [{ run: { id: upstream.id, outcome } }] })).structuredContent!.runId!;
    const blocked = await launch("success");
    await runtime.reconcileDeferredStarts();
    expect(await runtime.pendingLaunch(blocked)).toMatchObject({ status: "blocked" });
    expect(newWorkspaces).toHaveLength(0);
    const ready = await launch("terminal");
    await vi.waitFor(() => expect(newWorkspaces).toHaveLength(1));
    await expect(runtime.dismissLaunch(ready)).rejects.toThrow("Provisioning already claimed");
    await runtime.reconcileDeferredStarts();
    expect(newWorkspaces).toHaveLength(1);
  });
});

describe("conversation managers", () => {
  it("binds two simultaneous workspaces to the caller, routes messages by run and recovers both on archival", async () => {
    const { call, dir, runtime, managers, store, send } = await setup();
    await writeFile(path.join(dir, ".paseo/plugins/playbooks/shared.yaml"), `title: Shared\ninputs: { n: {} }\n${STEPS}`);
    runtime.onTurnStarted("agent");
    const launches = await Promise.all(["one", "two"].map(n => call("agent", "ws-user", {
      playbook: "shared", inputs: { n }, waitForPreflightMs: 2000,
    })));
    const ids = launches.map(result => result.structuredContent!.runId!);
    for (const id of ids) expect(store.get(id)).toMatchObject({ managerAgentId: "agent", callerManagerId: "agent", workspaceCreated: true });
    expect(new Set(ids.map(id => store.get(id)!.workspaceId))).toEqual(new Set(["new-1", "new-2"]));
    expect(managers).toHaveLength(0);
    expect(() => runtime.ownedRun("agent", undefined)).toThrow(/runId/);
    expect(() => runtime.ownedRun("other", ids[0])).toThrow(/another manager/);
    expect(send).not.toHaveBeenCalled();
    await runtime.onManagerTurnEnded("agent");
    await runtime.onManagerTurnEnded("agent");
    for (const id of ids) expect(send.mock.calls.some(([text]) => text.includes(id) && text.includes(store.get(id)!.workspaceId))).toBe(true);
    await runtime.onAgentArchived("agent");
    for (const id of ids) {
      expect(store.get(id)!.managerAgentId).not.toBe("agent");
      expect(store.get(id)!.archivedAt).toBeNull();
    }
  });

  it.each(["caller", "none"] as const)("overrides dedicated YAML with %s", async managerMode => {
    const { call, store, managers } = await setup();
    const launch = await call("agent", "ws-user", { playbook: "plain", managerMode, waitForPreflightMs: 2000 });
    expect(store.get(launch.structuredContent!.runId!)).toMatchObject({
      managerAgentId: managerMode === "caller" ? "agent" : "", playbook: { managerMode },
    });
    expect(managers.filter(agent => agent.title.startsWith("Playbook Manager"))).toHaveLength(0);
  });
});

it("adopts an orphan with a running worker in place and revokes only the transferred run", async () => {
  const { call, runtime, store, paseo, managers } = await setup();
  const start = async (n: string) => {
    const launch = await call("first", "ws-user", { playbook: "plain", inputs: { n }, managerMode: "caller", waitForPreflightMs: 2000 });
    return launch.structuredContent!.runId!;
  };
  const id = await start("a");
  const sibling = await start("b");
  await runtime.startStep("first", id, "a", "");
  const before = store.get(id)!;
  expect(managers[0]).toMatchObject({ workspaceId: before.workspaceId, parent: undefined });
  const ref = paseo.agents.ref;
  vi.spyOn(paseo.agents, "ref").mockImplementation(agentId => agentId === "first" ? {
    ...ref(agentId), refresh: async () => ({ agent: { ...(await ref(agentId).refresh()).agent, archivedAt: new Date().toISOString() as never } }),
  } : ref(agentId));
  const result = await runtime.adoptRun({ id: "next", workspaceId: "ws-user" }, id);
  expect(result.steps).toEqual(before.steps);
  expect(result.workspaceId).toBe(before.workspaceId);
  expect(runtime.ownedRun("first", sibling).id).toBe(sibling);
  expect(() => runtime.ownedRun("first", id)).toThrow(/another manager/);
  expect(runtime.ownedRun("next", id).id).toBe(id);
});
