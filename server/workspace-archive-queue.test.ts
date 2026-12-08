import { execFileSync } from "node:child_process";
import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newRun } from "./engine";
import { loadPlaybooks } from "./loader";
import { Runtime } from "./runtime";
import { RunStore } from "./store";
import { archiveRetryDelayMs, MAX_ARCHIVE_RETRY_MS, SubmittedArchiveStore, type ArchiveOrigin } from "./workspace-archive-queue";

const EXAMPLES = path.resolve(__dirname, "..", "examples");
const temps: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const TIMEOUT = 40;
const ORIGIN = { runId: "run_x", policy: "on_end" } satisfies ArchiveOrigin;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Behavior = "ok" | "hang" | "fail";

/** An ended run (workspace.archive: on_end) and a fake daemon whose archive_workspace behaves as `behavior.current` says. */
async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), "ws-queue-"));
  temps.push(dir);
  const root = path.join(dir, ".paseo/playbooks");
  await mkdir(root, { recursive: true });
  await cp(path.join(EXAMPLES, ".paseo/plugins/playbooks/roles"), path.join(root, "roles"), { recursive: true });
  await writeFile(path.join(root, "main.yaml"), `title: Main\nworkspace: { archive: on_end }\nsteps:\n  - id: a\n    role: { name: implementer }\n`);
  const entry = (await loadPlaybooks(dir)).entries.find((candidate) => candidate.id === "main")!;
  const store = new RunStore(path.join(dir, "runs"));
  await store.init();
  await store.create(newRun({ id: "run_x", playbook: entry.playbook!, workspaceId: "ws", workspaceDir: dir, projectId: "p", branch: null, managerAgentId: "m", inputs: {}, workspaceCreated: true, now: new Date().toISOString() }));
  const calls: string[] = [];
  const gone = new Set<string>();
  const behavior = { current: "hang" as Behavior };
  const agents = [{ id: "m", workspaceId: "ws", labels: { "playbooks/manager": "true" } as Record<string, string>, archivedAt: null, internal: false, status: "idle" }];
  const paseo = {
    agents: {
      list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
      ref: (id: string) => ({ refresh: async () => ({ agent: { id, status: "idle", archivedAt: null } }), archive: async () => ({ archivedAt: "x" }), send: async () => undefined }),
    },
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => (gone.has(id) ? null : { id, projectId: "p", workspaceDirectory: dir }),
        archive: async () => {
          calls.push(id);
          if (behavior.current === "hang") return new Promise<void>(() => undefined);
          if (behavior.current === "fail") throw new Error("daemon refused");
          gone.add(id);
        },
      }),
    },
  };
  const make = async (targetStore = store) => {
    const runtime = new Runtime(targetStore, { archiveTimeoutMs: TIMEOUT });
    runtimes.push(runtime);
    await runtime.attach(paseo as never);
    return runtime;
  };
  const runtime = await make();
  const reload = async () => {
    await runtime.dispose();
    const target = new RunStore(store.dir);
    await target.init();
    return { runtime: await make(target), store: target };
  };
  return { dir, store, runtime, reload, calls, gone, behavior, agents, file: () => new SubmittedArchiveStore(path.join(dir, "workspace-archive-submitted.json")) };
}

const priv = (runtime: Runtime) => runtime as unknown as { tick(): Promise<void>; archiveWorkspace(id: string, origin: ArchiveOrigin): Promise<void>; verifySubmittedArchives(): Promise<void> };

describe("archives run in their own loop", () => {
  it("the tick returns while an archive_workspace call hangs, and the run is recorded as archived once the call times out", async () => {
    const { runtime, store, calls } = await setup();
    await runtime.cancelRun("run_x", "done", null);
    const started = Date.now();
    await priv(runtime).tick();
    expect(Date.now() - started).toBeLessThan(TIMEOUT * 4);
    await runtime.archivesSettled();
    expect(calls).toEqual(["ws"]);
    expect(store.get("run_x")!.workspaceArchive).toBe("done");
  });

  it("one call per workspace at a time: concurrent and repeated requests share it, and a pending call is not sent again", async () => {
    const { runtime, calls, file } = await setup();
    await runtime.cancelRun("run_x", "done", null);
    await Promise.all([priv(runtime).archiveWorkspace("ws", ORIGIN), priv(runtime).archiveWorkspace("ws", ORIGIN)]);
    expect(calls).toEqual(["ws"]);
    const [entry] = await file().all();
    expect(entry).toMatchObject({ workspaceId: "ws", attempts: 1 });
    // Check time reached, but the first call has still not answered: no second archive is sent.
    await sleep(TIMEOUT * 2);
    await priv(runtime).verifySubmittedArchives();
    await priv(runtime).archiveWorkspace("ws", ORIGIN);
    expect(calls).toEqual(["ws"]);
  });
});

describe("a timed-out archive is submitted, not failed", () => {
  it("is dropped once the daemon shows the workspace archived, without sending it again", async () => {
    const { runtime, calls, gone, file } = await setup();
    await priv(runtime).archiveWorkspace("ws", ORIGIN);
    expect(await file().all()).toHaveLength(1);
    gone.add("ws");
    await sleep(TIMEOUT * 2);
    await priv(runtime).verifySubmittedArchives();
    expect(await file().all()).toEqual([]);
    expect(calls).toEqual(["ws"]);
  });

  it("a refusal is an error and leaves no entry; a call still pending is not sent again; retries back off", async () => {
    const { runtime, calls, behavior, file } = await setup();
    behavior.current = "fail";
    await expect(priv(runtime).archiveWorkspace("ws", ORIGIN)).rejects.toThrow("daemon refused");
    expect(await file().all()).toEqual([]);
    behavior.current = "hang";
    await priv(runtime).archiveWorkspace("ws", ORIGIN);
    const [first] = await file().all();
    expect(first!.attempts).toBe(1);
    await sleep(TIMEOUT * 2);
    // The first hanging call never settles in this process: nothing is sent yet.
    await priv(runtime).verifySubmittedArchives();
    expect(calls).toEqual(["ws", "ws"]);
    expect(archiveRetryDelayMs(TIMEOUT, 3)).toBe(TIMEOUT * 4);
    expect(archiveRetryDelayMs(TIMEOUT, 99)).toBe(MAX_ARCHIVE_RETRY_MS);
  });

  it("picks up a submitted archive from disk after a plugin reload, and sends it again once its check time has come", async () => {
    const { runtime, reload, calls, behavior, gone, file } = await setup();
    await runtime.cancelRun(ORIGIN.runId, "done", null);
    await priv(runtime).tick();
    await runtime.archivesSettled();
    expect(calls).toEqual(["ws"]);
    behavior.current = "ok";
    const { runtime: reloaded } = await reload();
    await sleep(TIMEOUT * 2);
    await priv(reloaded).verifySubmittedArchives();
    expect(calls).toEqual(["ws", "ws"]);
    expect(gone.has("ws")).toBe(true);
    expect(await file().all()).toEqual([]);
  });

  it.each([
    ["on_end", "a new run"],
    ["unarchived", "a new agent"],
    ["active", "a new agent"],
  ] as const)("rechecks the %s policy after reload when the workspace has %s", async (policy, usage) => {
    const { dir, runtime, store, reload, calls, behavior, agents, file } = await setup();
    await runtime.cancelRun(ORIGIN.runId, "done", null);
    // Keep the first mock submission on the selected policy even if the on-end sweep runs.
    await store.mutate(ORIGIN.runId, (run) => void (run.workspaceArchive = "done"));
    await priv(runtime).archiveWorkspace("ws", { ...ORIGIN, policy });
    if (usage === "a new run") {
      const { playbook } = store.get(ORIGIN.runId)!;
      await store.create(newRun({ id: "run_y", playbook, workspaceId: "ws", workspaceDir: dir, projectId: "p", branch: null, managerAgentId: "m", inputs: {}, now: new Date().toISOString() }));
    } else {
      agents.push({ id: "human", workspaceId: "ws", labels: {}, archivedAt: null, internal: false, status: "idle" });
    }
    behavior.current = "ok";
    const reloaded = await reload();
    await sleep(TIMEOUT * 2);
    await priv(reloaded.runtime).verifySubmittedArchives();
    await reloaded.runtime.archivesSettled();
    expect(calls).toEqual(["ws"]);
    expect(await file().all()).toEqual([]);
    expect(reloaded.store.get(ORIGIN.runId)?.workspaceArchive).toBe("skipped");
  });

  it("keeps a workspace with edits made after the timed-out request", async () => {
    const { dir, runtime, store, reload, calls, behavior } = await setup();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
    git("init", "-q");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base", "--allow-empty");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    await writeFile(path.join(dir, ".git/info/exclude"), "*\n!work.txt\n");
    await runtime.cancelRun(ORIGIN.runId, "done", null);
    await priv(runtime).tick();
    await runtime.archivesSettled();
    expect(store.get(ORIGIN.runId)?.workspaceArchive).toBe("done");
    expect(calls).toEqual(["ws"]);
    await writeFile(path.join(dir, "work.txt"), "unsaved work");
    behavior.current = "ok";
    const reloaded = await reload();
    await sleep(TIMEOUT * 2);
    await priv(reloaded.runtime).verifySubmittedArchives();
    await reloaded.runtime.archivesSettled();
    expect(calls).toEqual(["ws"]);
    expect(reloaded.store.get(ORIGIN.runId)?.history.at(-1)).toMatchObject({
      type: "workspace_kept",
      detail: expect.stringContaining("uncommitted changes"),
    });
  });

  it("is not looked at again before its check time", async () => {
    const { runtime, calls } = await setup();
    await priv(runtime).archiveWorkspace("ws", ORIGIN);
    await priv(runtime).verifySubmittedArchives();
    expect(calls).toEqual(["ws"]);
  });
});
