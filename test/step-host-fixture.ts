import { execFile } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, vi } from "vitest";
import { newRun } from "../server/engine";
import { loadPlaybooks } from "../server/loader";
import { Runtime } from "../server/runtime";
import { RunStore } from "../server/store";

const EXAMPLES = path.resolve(__dirname, "..", "examples");
export const HOST = { serverId: "srv_gpu", cwd: "/home/me/repo" };
const temps: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const DEFAULTS = `tiers:
  gpu: { provider: claude, model: claude-opus-5-5, mode: bypassPermissions, host: { serverId: srv_gpu, cwd: /home/me/repo } }
  here: { provider: claude, model: claude-haiku-5-5 }
`;
export const playbook = (options: { tier?: string; retries?: number; mode?: string; head?: string } = {}) => `
title: Release
${options.head ? `${options.head}\n` : ""}${options.mode ? `manager: { mode: ${options.mode} }\n` : ""}steps:
  - id: work
    retries: ${options.retries ?? 1}
    role: { name: implementer, agent: { tier: ${options.tier ?? "gpu"} }, prompt: "Work in {{ worktree }}" }
    outputs: { branch: {} }
`;
export const block = (value: unknown) => "Done.\n```json\n" + JSON.stringify(value) + "\n```";
/** What the run keeps of `RESULT`. */
export const REPORT = { outcome: "success", summary: "Pushed feat/x", outputs: { branch: "feat/x" } };
export const RESULT = { ...REPORT, branch: "feat/x" };

type Item = { item: { type: string; text: string } };
type Status = "idle" | "error" | "permission" | "timeout";
export interface PermissionRequest { id: string; name: string; kind: string; input?: unknown }
export interface PermissionAnswer { agentId: string; requestId: string; behavior: string; message?: string }
interface FakeAgent { /** Why it takes no prompt. */ refuses?: string | Error; /** Fields its snapshot shows instead of its own. */ shown?: Record<string, unknown>; usage?: Record<string, number>; labels: Record<string, string>; pending: PermissionRequest[]; id: string; options?: Record<string, unknown>; status: string; archivedAt: string | null; entries: Item[]; sent: string[]; reloads: number; finish: Array<(status: Status) => void>; ended: Status[] }

/** One daemon. A turn runs from `send` until the test ends it with `end`. */
export function fakeDaemon(name: string, ids = name) {
  const agents = new Map<string, FakeAgent>();
  /** `dropAnswers`: permission answers are sent and never arrive, as on a link that just died. `ignoreStops`: a host too slow to stop its agent yet. */
  const state = { /** What `providers.listUsage` gives; null: it cannot be read. */ usage: { providers: [] } as unknown, pageEntries: 0, pageSize: 200, down: null as string | null, openError: null as string | null, dropAnswers: false, ignoreStops: false, originUrl: null as string | null, onRefresh: null as (() => Promise<void>) | null, /** Before a conversation is read. */ onTimeline: null as (() => Promise<void>) | null };
  const answers: PermissionAnswer[] = [];
  const opened: unknown[] = [];
  const guard = () => {
    if (state.down) throw new Error(state.down);
  };
  const add = (id: string, options?: Record<string, unknown>): FakeAgent => {
    const agent: FakeAgent = { id, labels: (options?.labels as Record<string, string> | undefined) ?? {}, pending: [], status: "idle", archivedAt: null, entries: [], sent: [], reloads: 0, finish: [], ended: [], ...(options ? { options } : {}) };
    agents.set(id, agent);
    return agent;
  };
  /** On the remote daemon, what the agent was created with. */
  const configured = (agent: FakeAgent) => {
    const config = agent.options?.config as { provider: string; modeId?: string; thinkingOptionId?: string } | undefined;
    if (name !== "remote" || !config) return {};
    return { provider: config.provider.split("/")[0]!, model: config.provider.split("/")[1]!, currentModeId: config.modeId ?? null, thinkingOptionId: config.thinkingOptionId ?? null, cwd: HOST.cwd, workspaceId: "remote-ws" };
  };
  const snapshot = (agent: FakeAgent) => ({ id: agent.id, status: agent.status, archivedAt: agent.archivedAt, provider: "claude", model: null, workspaceId: "ws", labels: agent.labels, ...configured(agent), ...(agent.usage ? { lastUsage: agent.usage } : {}), pendingPermissions: [...agent.pending], ...agent.shown });
  /** The agents of the project, one page at a time, as the SDK lists them: archived ones only when asked for. */
  const list = vi.fn(async (input: { filter?: { labels?: Record<string, string>; includeArchived?: boolean }; page?: { limit: number; cursor?: string } } = {}) => {
    guard();
    const { labels = {}, includeArchived = false } = input.filter ?? {};
    const all = [...agents.values()].filter((agent) => (includeArchived || !agent.archivedAt) && Object.entries(labels).every(([key, value]) => agent.labels[key] === value));
    const from = Number(input.page?.cursor ?? 0);
    const to = from + Math.min(input.page?.limit ?? 200, state.pageSize);
    return { entries: all.slice(from, to).map((agent) => ({ agent: snapshot(agent), project: { projectKey: "proj" } })), pageInfo: { nextCursor: to < all.length ? String(to) : null, prevCursor: null, hasMore: to < all.length } };
  });
  const ref = (id: string) => ({
    id,
    refresh: async () => {
      await state.onRefresh?.();
      guard();
      const agent = agents.get(id);
      return agent ? { agent: snapshot(agent), project: { projectKey: "proj" } } : null;
    },
    send: async (text: string) => {
      guard();
      const agent = agents.get(id)!;
      if (agent.refuses) throw typeof agent.refuses === "string" ? new Error(agent.refuses) : agent.refuses;
      agent.sent.push(text);
      agent.entries.push({ item: { type: "user_message", text } });
      agent.status = "running";
    },
    waitForFinish: (): Promise<{ status: Status }> => {
      const agent = agents.get(id)!;
      const ended = agent.ended.shift();
      if (ended) return Promise.resolve({ status: ended });
      if (state.down) return Promise.reject(new Error(state.down));
      if (agent.pending.length > 0) return Promise.resolve({ status: "permission" });
      if (agent.status === "idle") return Promise.resolve({ status: "idle" });
      return new Promise((resolve, reject) => agent.finish.push((status) => (state.down ? reject(new Error(state.down)) : resolve({ status }))));
    },
    reload: async () => {
      guard();
      if (state.ignoreStops) return;
      const agent = agents.get(id)!;
      agent.reloads += 1;
      agent.status = "idle";
    },
    respondToPermission: async ({ requestId, response }: { requestId: string; response: { behavior: string; message?: string } }) => {
      guard();
      answers.push({ agentId: id, requestId, ...response });
      if (state.dropAnswers) return;
      const agent = agents.get(id)!;
      agent.pending = agent.pending.filter((request) => request.id !== requestId);
    },
    archive: async () => {
      guard();
      if (state.ignoreStops) return;
      agents.get(id)!.archivedAt = "now";
    },
    timeline: { refetch: async (options: { direction?: string; cursor?: { seq: number }; limit?: number } = {}) => {
      await state.onTimeline?.();
      guard();
      const { entries } = agents.get(id)!;
      // As a host from before `wholeTurns`, when `pageEntries` is set: a page is a number of entries, whatever turn they belong to.
      const to = options.direction === "before" ? options.cursor!.seq : entries.length;
      const from = state.pageEntries ? Math.max(0, to - state.pageEntries) : 0;
      return { entries: entries.slice(from, to), hasOlder: from > 0, startCursor: from > 0 ? { epoch: "e", seq: from } : null };
    } },
  });
  const create = vi.fn(async (options: Record<string, unknown>) => {
    guard();
    const agent = add(`${ids}-${agents.size + 1}`, options);
    return { id: agent.id, send: ref(agent.id).send };
  });
  const api = {
    dispose: async () => {
      for (const agent of agents.values()) for (const finish of agent.finish.splice(0)) finish("timeout");
    },
    agents: { ref, list: name === "remote" ? list : async () => ({ entries: [] }) },
    workspaces: {
      ref: (id: string) => ({ refresh: async () => ({ id, ...(state.originUrl ? { gitRuntime: { remoteUrl: state.originUrl } } : {}) }), agents: { create } }),
      open: async (input: unknown) => {
        guard();
        if (state.openError) throw new Error(state.openError);
        opened.push(input);
        return { id: "remote-ws", agents: { create } };
      },
    },
    providers: {
      listUsage: vi.fn(async () => {
        guard();
        if (state.usage === null) throw new Error("no usage");
        return state.usage;
      }),
      listModes: async () => ({ modes: [{ id: "bypassPermissions" }] }),
      listModels: async (provider: string) => ({ provider, models: [{ id: name === "remote" ? "remote-only" : "local-only" }] }),
    },
  };
  /** Ends the agent's turn: its answer, then what waitForFinish returns. */
  const end = (id: string, text: string | null, status: Status = "idle") => {
    const agent = agents.get(id)!;
    if (text !== null) agent.entries.push({ item: { type: "assistant_message", text } });
    if (status !== "permission" && status !== "timeout") agent.status = "idle";
    const waiting = agent.finish.splice(0);
    if (waiting.length === 0) agent.ended.push(status);
    for (const finish of waiting) finish(status);
  };
  /** The agent stops its turn on a permission request. */
  const ask = (id: string, request: PermissionRequest) => {
    const agent = agents.get(id)!;
    agent.pending.push(request);
    for (const finish of agent.finish.splice(0)) finish("permission");
  };
  const drop = (reason: string) => {
    state.down = reason;
    for (const agent of agents.values()) for (const finish of agent.finish.splice(0)) finish("error");
  };
  /** An agent another one started: it carries its parent in a label. */
  const spawn = (id: string, parent: string, labels: Record<string, string> = {}) => {
    const agent = add(id, { labels: { "paseo.parent-agent-id": parent, ...labels } });
    agent.status = "running";
    return agent;
  };
  return { api, agents, answers, state, opened, create, list, add, spawn, ask, end, drop };
}

/** What the SDK's client throws once its connection dropped, until it reconnects by itself. */
export const connectionLost = () => Object.assign(new Error("Transport not connected"), { name: "DaemonConnectionError", code: "DAEMON_CONNECTION_LOST" });
/** The same for a request that had been sent: the host may have carried it out. */
export const answerLost = () => Object.assign(connectionLost(), { outcome: "unknown" });

/** One client of a daemon, with its own connection: `cut` drops it until `restore`, while the daemon and its other clients go on. As in the SDK, a call on a lost connection fails with a code, except two: creating an agent waits for the connection to come back, and a permission answer throws a plain error. */
function clientOf(daemon: ReturnType<typeof fakeDaemon>) {
  let broken: (() => Error) | null = null;
  const waits = new Set<(error: Error) => void>();
  const restored: Array<() => void> = [];
  const check = () => {
    if (broken) throw broken();
  };
  const drop = (error: () => Error) => {
    broken = error;
    for (const leave of [...waits]) leave(error());
  };
  const ref = (id: string) => {
    const agent = daemon.api.agents.ref(id);
    return {
      ...agent,
      refresh: async () => (check(), agent.refresh()),
      send: async (text: string) => (check(), agent.send(text)),
      reload: async () => (check(), agent.reload()),
      archive: async () => (check(), agent.archive()),
      timeline: { refetch: async (options?: unknown) => (check(), agent.timeline.refetch(options as never)) },
      respondToPermission: async (answer: Parameters<typeof agent.respondToPermission>[0]) => {
        if (broken) throw new Error("Transport not connected (status: disconnected)");
        return agent.respondToPermission(answer);
      },
      waitForFinish: async () => {
        check();
        const waiting = daemon.agents.get(id)!.finish;
        const before = waiting.length;
        const turn = agent.waitForFinish();
        const entry = waiting.length > before ? waiting.at(-1)! : null;
        if (!entry) return turn;
        return new Promise<Awaited<typeof turn>>((resolve, reject) => {
          const leave = (error: Error) => {
            waits.delete(leave);
            if (waiting.includes(entry)) waiting.splice(waiting.indexOf(entry), 1);
            reject(error);
          };
          waits.add(leave);
          turn.then(resolve, reject).finally(() => waits.delete(leave));
        });
      },
    };
  };
  const create = async (options: Record<string, unknown>) => {
    while (broken) await new Promise<void>((resolve) => restored.push(resolve));
    return daemon.create(options);
  };
  const { workspaces, providers } = daemon.api;
  const api = {
    ...daemon.api,
    agents: { ...daemon.api.agents, ref, list: async (input: Parameters<typeof daemon.list>[0]) => (check(), daemon.list(input)) },
    workspaces: { ...workspaces, open: async (input: unknown) => (check(), { ...(await workspaces.open(input)), agents: { create } }) },
    providers: {
      listUsage: async () => (check(), providers.listUsage()),
      listModes: async () => (check(), providers.listModes()),
      listModels: async (provider: string) => (check(), providers.listModels(provider)),
    },
    dispose: vi.fn(async () => drop(() => new Error("Paseo API is disposed"))),
  };
  const restore = () => {
    broken = null;
    for (const go of restored.splice(0)) go();
  };
  return { api, cut: () => drop(connectionLost), restore };
}

export async function setup(options: { source?: string; /** `defaults/main.yaml`. */ defaults?: string; /** Scripts of `scripts/`, by name. */ scripts?: Record<string, string>; autoStart?: boolean; /** Between two failed reads of a remote agent. */ retryMs?: number; /** How long a host may stay out of reach. */ giveUpMs?: number; startPausesMs?: number[]; /** How long the creation of a remote agent may take. */ createMs?: number; /** How long a gate decider on another host may take. */ deciderMs?: number; /** The least time an attempt waits for tokens. */ waitMinMs?: number; reachable?: boolean; /** `srv_local` is the plugin's own daemon, as it really is: one set of agents. */ own?: boolean; /** Other hosts, each its own daemon, by server id. */ others?: string[]; /** What the plugin's own daemon reports as provider usage. */ usage?: unknown; /** Why the plugin cannot list its hosts. */ hostsError?: string; /** Gives the run's checkout an `origin`, with these branches. */ branches?: string[] } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "step-host-run-"));
  temps.push(dir);
  const git = async (cwd: string, ...args: string[]) => void (await promisify(execFile)("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd }));
  const push = (branch: string) => git(dir, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  const origin = path.join(dir, "origin.git");
  if (options.branches) {
    await git(dir, "init", "-q");
    await git(dir, "commit", "-q", "--allow-empty", "-m", "one");
    await git(dir, "init", "-q", "--bare", origin);
    await git(dir, "remote", "add", "origin", origin);
    for (const branch of options.branches) await push(branch);
  }
  const root = path.join(dir, ".paseo/playbooks");
  await mkdir(path.join(root, "defaults"), { recursive: true });
  await cp(path.join(EXAMPLES, ".paseo/plugins/playbooks/roles"), path.join(root, "roles"), { recursive: true });
  await writeFile(path.join(root, "defaults/main.yaml"), options.defaults ?? DEFAULTS);
  if (options.scripts) await mkdir(path.join(root, "scripts"));
  for (const [name, text] of Object.entries(options.scripts ?? {})) await writeFile(path.join(root, "scripts", name), text, { mode: 0o755 });
  await writeFile(path.join(root, "release.yaml"), options.source ?? playbook());
  const entry = (await loadPlaybooks(dir)).entries.find((candidate) => candidate.id === "release")!;
  expect(entry.errors).toEqual([]);
  const store = new RunStore(path.join(dir, "runs"));
  await store.init();
  const managerless = entry.playbook!.managerMode === "none";
  await store.create(newRun({ id: "run_x", playbook: entry.playbook!, workspaceId: "ws", workspaceDir: dir, projectId: "p", branch: null, managerAgentId: managerless ? "" : "m", inputs: {}, now: new Date().toISOString() }));
  /** A second run of the same playbook and manager. */
  const addRun = async (id: string) => void (await store.create(newRun({ id, playbook: entry.playbook!, workspaceId: `ws-${id}`, workspaceDir: dir, projectId: "p", branch: null, managerAgentId: "m", inputs: {}, now: new Date().toISOString() })));
  const local = fakeDaemon("local");
  const remote = fakeDaemon("remote");
  const others = Object.fromEntries((options.others ?? []).map((id) => [id, fakeDaemon("remote", id)]));
  local.add("m");
  if (options.usage !== undefined) local.state.usage = options.usage;
  const listHosts = vi.fn(async () => {
    if (options.hostsError) throw new Error(options.hostsError);
    return { self: { serverId: "srv_local" }, hosts: [] };
  });
  /** Every client opened, oldest first. */
  const clients: Array<ReturnType<typeof clientOf>> = [];
  const client = vi.fn(async (serverId: string) => {
    if (options.reachable === false) throw new Error(`Host ${serverId} is offline`);
    const opened = clientOf(options.own && serverId === "srv_local" ? local : others[serverId] ?? remote);
    clients.push(opened);
    return opened.api;
  });
  const paseo = { ...local.api, hosts: { client, list: listHosts } };
  const open = async (runs = store) => {
    const runtime = new Runtime(runs, { autoStartAgents: options.autoStart ?? false, remoteRetryMs: options.retryMs ?? 1, pollMs: 60_000, remoteScanMs: 5, remoteWaitMinMs: options.waitMinMs ?? 1, remoteStopMs: 60, remoteStopPausesMs: [10], remoteGiveUpMs: options.giveUpMs ?? 20, remoteStartPausesMs: options.startPausesMs ?? [1], ...(options.createMs ? { remoteCreateMs: options.createMs } : {}), ...(options.deciderMs ? { remoteDeciderMs: options.deciderMs } : {}) });
    runtimes.push(runtime);
    await runtime.attach(paseo as never);
    return runtime;
  };
  /** Loads the run file again after `edit`, as a plugin that starts on a file another version wrote. */
  const reopen = async (edit: (saved: { playbook: { permissions?: unknown } }) => void) => {
    const file = path.join(dir, "runs", "run_x.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    edit(saved);
    await writeFile(file, JSON.stringify(saved));
    const next = new RunStore(path.join(dir, "runs"));
    await next.init();
    return { store: next, runtime: await open(next) };
  };
  const step = () => store.get("run_x")!.steps.work!;
  const settled = (status: string) => vi.waitFor(() => expect(step().status).toBe(status));
  return { store, addRun, origin, push, local, remote, others, client, clients, listHosts, open, reopen, runtime: await open(), step, settled };
}
export const history = (store: RunStore, type: string) => store.get("run_x")!.history.filter((event) => event.type === type).map((event) => event.detail);
