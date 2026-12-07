import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newRun } from "./engine";
import { loadPlaybooks } from "./loader";
import { Runtime } from "./runtime";
import { RunStore } from "./store";
import { archiveRetryDelayMs, MAX_ARCHIVE_RETRY_MS, SubmittedArchiveStore } from "./workspace-archive-queue";

const EXAMPLES = path.resolve(__dirname, "..", "examples");
const temps: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const TIMEOUT = 40;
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
  const paseo = {
    agents: {
      list: async () => ({ entries: [{ agent: { id: "m", workspaceId: "ws", labels: { "playbooks/manager": "true" }, archivedAt: null, internal: false, status: "idle" } }] }),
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
  const make = async () => {
    const runtime = new Runtime(store, { archiveTimeoutMs: TIMEOUT });
    runtimes.push(runtime);
    await runtime.attach(paseo as never);
    return runtime;
  };
  const runtime = await make();
  return { dir, store, runtime, make, calls, gone, behavior, file: () => new SubmittedArchiveStore(path.join(dir, "workspace-archive-submitted.json")) };
}

const priv = (runtime: Runtime) => runtime as unknown as { tick(): Promise<void>; archiveWorkspace(id: string): Promise<void>; verifySubmittedArchives(): Promise<void> };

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
    await Promise.all([priv(runtime).archiveWorkspace("ws"), priv(runtime).archiveWorkspace("ws")]);
    expect(calls).toEqual(["ws"]);
    const [entry] = await file().all();
    expect(entry).toMatchObject({ workspaceId: "ws", attempts: 1 });
    // Check time reached, but the first call has still not answered: no second archive is sent.
    await sleep(TIMEOUT * 2);
    await priv(runtime).verifySubmittedArchives();
    expect(calls).toEqual(["ws"]);
  });
});

describe("a timed-out archive is submitted, not failed", () => {
  it("is dropped once the daemon shows the workspace archived, without sending it again", async () => {
    const { runtime, calls, gone, file } = await setup();
    await priv(runtime).archiveWorkspace("ws");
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
    await expect(priv(runtime).archiveWorkspace("ws")).rejects.toThrow("daemon refused");
    expect(await file().all()).toEqual([]);
    behavior.current = "hang";
    await priv(runtime).archiveWorkspace("ws");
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
    const { runtime, make, calls, behavior, gone, file } = await setup();
    await priv(runtime).archiveWorkspace("ws");
    expect(calls).toEqual(["ws"]);
    await runtime.dispose();
    const reloaded = await make();
    behavior.current = "ok";
    await sleep(TIMEOUT * 2);
    await priv(reloaded).verifySubmittedArchives();
    expect(calls).toEqual(["ws", "ws"]);
    expect(gone.has("ws")).toBe(true);
    expect(await file().all()).toEqual([]);
  });

  it("is not looked at again before its check time", async () => {
    const { runtime, calls } = await setup();
    await priv(runtime).archiveWorkspace("ws");
    await priv(runtime).verifySubmittedArchives();
    expect(calls).toEqual(["ws"]);
  });
});
