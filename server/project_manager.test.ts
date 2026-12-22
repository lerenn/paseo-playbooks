import { z } from "zod";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROJECT_PLAYBOOKS_MANAGER_WATCH, loadPlaybooks, loadProjectPlaybooksManager } from "./loader";
import { Runtime } from "./runtime";
import { PROJECT_PLAYBOOKS_MANAGER_LABEL, PROJECT_PLAYBOOKS_MANAGER_PASEO_TOOLS, PROJECT_PLAYBOOKS_MANAGER_PLUGIN_TOOLS, projectManagerPrompt } from "./project_manager";
import { createProjectPlaybooksManagerStarter } from "./starter";
import { RunStore } from "./store";
import { runTools, projectManagerStartTools, validateTool } from "./tools";

const temps: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const PLAYBOOKS = ".paseo/plugins/playbooks";

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

async function write(dir: string, rel: string, text: string) {
  await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
  await writeFile(path.join(dir, rel), text);
}

describe("loading the ProjectPlaybooksManager files", () => {
  it("has no ProjectPlaybooksManager without a project_manager/ folder", async () => {
    const dir = await tempDir("sk-none-");
    await write(dir, `${PLAYBOOKS}/hello.yaml`, "steps: []\n");
    expect((await loadProjectPlaybooksManager(dir)).configured).toBe(false);
  });

  it("reads project_manager.yaml and instructions.md, with the default events to watch", async () => {
    const dir = await tempDir("sk-ok-");
    await write(dir, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { model: claude-sonnet-5-5, mode: plan }\n");
    await write(dir, `${PLAYBOOKS}/project_manager/instructions.md`, "  Always ask before touching release.  \n");
    const load = await loadProjectPlaybooksManager(dir);
    expect(load).toMatchObject({ configured: true, errors: [], instructions: "Always ask before touching release.", dir: `${PLAYBOOKS}/project_manager` });
    expect(load.config).toEqual({ model: "claude-sonnet-5-5", mode: "plan", watch: DEFAULT_PROJECT_PLAYBOOKS_MANAGER_WATCH });
  });

  it("accepts a folder with no files, and an explicit watch list", async () => {
    const dir = await tempDir("sk-empty-");
    await mkdir(path.join(dir, PLAYBOOKS, "project_manager"), { recursive: true });
    expect(await loadProjectPlaybooksManager(dir)).toMatchObject({ configured: true, errors: [], config: { watch: DEFAULT_PROJECT_PLAYBOOKS_MANAGER_WATCH } });
    await write(dir, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { watch: [gate.*] }\n");
    expect((await loadProjectPlaybooksManager(dir)).config?.watch).toEqual(["gate.*"]);
  });

  it("refuses unknown keys, bad YAML and an empty instructions.md", async () => {
    const dir = await tempDir("sk-bad-");
    await write(dir, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { modle: plan }\n");
    await write(dir, `${PLAYBOOKS}/project_manager/instructions.md`, "  \n");
    const load = await loadProjectPlaybooksManager(dir);
    expect(load.config).toBeNull();
    expect(load.errors.join("\n")).toMatch(/project_manager\.yaml.*modle|Unrecognized key/);
    expect(load.errors.join("\n")).toContain("instructions.md: empty");
    await write(dir, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: [unclosed\n");
    expect((await loadProjectPlaybooksManager(dir)).errors.join("\n")).toContain("invalid YAML");
  });

  it("coexists with a playbook named project_manager", async () => {
    const dir = await tempDir("sk-coexist-");
    await write(dir, `${PLAYBOOKS}/project_manager.yaml`, "title: ProjectPlaybooksManager playbook\nsteps:\n  - id: a\n    gate: { question: ok? }\n");
    await write(dir, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { watch: [run.failed] }\n");
    const loaded = await loadPlaybooks(dir);
    expect(loaded.entries.map((entry) => [entry.id, entry.errors])).toEqual([["project_manager", []]]);
    expect(loaded.project_manager).toMatchObject({ configured: true, config: { watch: ["run.failed"] } });
  });

  it("accepts either configuration block and rejects both in the same file", async () => {
    const dir = await tempDir("ppm-config-");
    const file = `${PLAYBOOKS}/project_manager/project_manager.yaml`;
    for (const key of ["project_playbooks_manager", "project_manager"]) {
      await write(dir, file, `${key}: { provider: codex, model: test-model }\n`);
      expect(await loadProjectPlaybooksManager(dir)).toMatchObject({ errors: [], config: { provider: "codex", model: "test-model" } });
    }
    await write(dir, file, "project_playbooks_manager: {}\nproject_manager: {}\n");
    expect((await loadProjectPlaybooksManager(dir)).errors.join(" ")).toContain("use only project_playbooks_manager");
    await write(dir, file, "project_playbooks_manager: { typo: true }\n");
    expect((await loadProjectPlaybooksManager(dir)).errors.join(" ")).toContain("typo");
  });

  it("is written by the starter, once, without overwriting", async () => {
    const dir = await tempDir("sk-starter-");
    const files = await createProjectPlaybooksManagerStarter(dir);
    expect(files).toEqual([`${PLAYBOOKS}/project_manager/project_manager.yaml`, `${PLAYBOOKS}/project_manager/instructions.md`]);
    expect((await loadProjectPlaybooksManager(dir)).errors).toEqual([]);
    expect(await readFile(path.join(dir, files[0]!), "utf8")).toContain("project_playbooks_manager:");
    await expect(createProjectPlaybooksManagerStarter(dir)).rejects.toThrow(/already has ProjectPlaybooksManager files/);
  });
});

describe("profile ProjectPlaybooksManager tiers", () => {
  const defaults = `tiers:
  worker:
    - { provider: claude, model: primary, mode: bypassPermissions }
    - { provider: codex, model: backup, mode: full-access }
providers: { usage: { check: false }, exhausted_for: 2h }
agent_rules: ["Keep changes focused."]
`;

  it("uses only active profiles, alphabetically, ahead of the legacy folder and loads profile rules", async () => {
    const dir = await tempDir("sk-profiles-");
    await write(dir, `${PLAYBOOKS}/project_manager/instructions.md`, "Legacy.");
    for (const id of ["alice", "bob"]) {
      await write(dir, `${PLAYBOOKS}/profiles/${id}/defaults/main.yaml`, defaults);
      await write(dir, `${PLAYBOOKS}/profiles/${id}/project_manager/project_manager.yaml`, "project_manager: { tier: worker, subagents: { tier: worker } }");
    }
    expect((await loadProjectPlaybooksManager(dir)).profile).toBeNull();
    const load = await loadProjectPlaybooksManager(dir, { activeProfiles: ["bob", "alice"] });
    expect(load).toMatchObject({ profile: "alice", errors: [], config: {
      tier: "worker", provider: "claude", model: "primary", mode: "bypassPermissions",
      fallback: [{ provider: "codex", model: "backup", mode: "full-access" }],
      subagents: { tier: "worker", provider: "claude", model: "primary", fallback: [{ provider: "codex", model: "backup", mode: "full-access" }] },
      providers: { usageCheck: false, exhaustedForMs: 7200000 }, agentRules: ["Keep changes focused."],
    } });
    expect(load.warnings.join("\n")).toContain("bob");
    expect(load.warnings.join("\n")).toContain("ignored");
    expect((await loadPlaybooks(dir, { activeProfiles: ["bob"] })).project_manager.profile).toBe("bob");
  });

  it("resolves top-level tiers and rejects unknown tiers, conflicts and misplaced tier fields", async () => {
    const dir = await tempDir("sk-tier-errors-");
    await write(dir, `${PLAYBOOKS}/defaults/main.yaml`, defaults);
    for (const yaml of ["project_manager: { tier: absent }", "project_manager: { tier: worker, model: override }", "project_manager: { subagents: { tier: worker, mode: plan } }", "tier: worker", "project_manager: { session: { tier: worker } }"]) {
      await write(dir, `${PLAYBOOKS}/project_manager/project_manager.yaml`, yaml);
      expect((await loadProjectPlaybooksManager(dir)).errors.length, yaml).toBeGreaterThan(0);
    }
    await write(dir, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { tier: worker }");
    expect(await loadProjectPlaybooksManager(dir)).toMatchObject({ errors: [], profile: null, config: { model: "primary" } });
    await write(dir, `${PLAYBOOKS}/defaults/main.yaml`, "tiers: { worker: { provider: codex, model: small } }");
    await write(dir, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { tier: worker, model: large }");
    expect(await loadProjectPlaybooksManager(dir)).toMatchObject({ errors: [], config: { provider: "codex", model: "large" } });
  });

  it("applies defaults even with no project_manager.yaml and reports invalid profile defaults", async () => {
    const dir = await tempDir("sk-profile-defaults-");
    await write(dir, `${PLAYBOOKS}/profiles/alice/project_manager/instructions.md`, "Rules.");
    await write(dir, `${PLAYBOOKS}/profiles/alice/defaults/main.yaml`, defaults);
    expect(await loadProjectPlaybooksManager(dir, { activeProfiles: ["alice"] })).toMatchObject({ errors: [], config: { agentRules: ["Keep changes focused."] } });
    await write(dir, `${PLAYBOOKS}/profiles/alice/defaults/main.yaml`, "providers: { exhausted_for: invalid }");
    expect((await loadProjectPlaybooksManager(dir, { activeProfiles: ["alice"] })).config).toBeNull();
  });
});

describe("the ProjectPlaybooksManager prompt", () => {
  it("is scoped to the project, lists what it watches and ends with the repository's instructions", () => {
    const text = projectManagerPrompt({ projectId: "p1", label: "Shop", root: "/work/shop", watch: ["gate.escalated"] }, "Never merge on Friday.");
    expect(text).toContain('Project Playbooks Manager of the project "Shop" (/work/shop)');
    expect(text).toContain("You coordinate playbook runs from your own workspace at the project root.");
    expect(text).toContain("Keep your own workspace for the manager conversation.");
    expect(text).toContain("gate.escalated");
    expect(text).toContain('projectId: "p1"');
    expect(text.endsWith("Never merge on Friday.")).toBe(true);
    expect(projectManagerPrompt({ projectId: "p1", label: "Shop", root: "/work/shop", watch: [] }, null)).not.toContain("Instructions of this repository");
  });

  it("makes deferring a waiting gate mandatory and tells how to load the deferred tools", () => {
    const text = projectManagerPrompt({ projectId: "p1", label: "Shop", root: "/work/shop", watch: [] }, null);
    expect(text).toContain("you MUST set it aside with defer_gate");
    expect(text).toContain("promising to \"check later\" is not allowed");
    expect(text).toContain("ToolSearch");
    expect(text).toContain("select:mcp__paseo__defer_gate,mcp__paseo__return_gate");
    expect(text).toContain("If loading fails");
    expect(text).toContain("never silently leave the gate open");
    expect(text).toContain("never defer on your own judgment a gate only a human may decide");
  });

  it("lets the ProjectPlaybooksManager start runs, and has the merging playbook merge", () => {
    const text = projectManagerPrompt({ projectId: "p1", label: "Shop", root: "/work/shop", watch: [] }, null);
    expect(text).toContain("start_playbook");
    expect(text).toContain("workspaceId");
    expect(text).toContain("coordinator subagent");
    expect(text).toContain("no access to external systems");
    expect(text).toContain("start the project's merging playbook");
    expect(text).not.toContain("The human merges");
    expect(text).not.toContain("runs are started with a playbook's own manager");
    expect(text).not.toContain("Limit: at most");
    expect(text).not.toContain("ask the human with the interactive question tool and launch");
  });

  it("prints project_manager.runs limits when set", () => {
    const base = { projectId: "p1", label: "Shop", root: "/work/shop", watch: [] };
    expect(projectManagerPrompt({ ...base, runs: { maxConcurrent: 3 } }, null)).toContain("at most 3 runs of this project active at once");
    expect(projectManagerPrompt({ ...base, runs: { maxConcurrent: 1 } }, null)).toContain("at most 1 run of this project");
    const confirm = projectManagerPrompt({ ...base, runs: { confirmBulk: true } }, null);
    expect(confirm).toContain("more than one run in a batch");
    expect(confirm).not.toContain("Limit: at most");
    expect(projectManagerPrompt({ ...base, runs: { confirmBulk: false } }, null)).not.toContain("more than one run in a batch (yours");
  });

  it("preapproves start_playbook and list_playbooks", () => {
    expect(PROJECT_PLAYBOOKS_MANAGER_PLUGIN_TOOLS).toEqual(expect.arrayContaining(["start_playbook", "list_playbooks"]));
    expect(PROJECT_PLAYBOOKS_MANAGER_PASEO_TOOLS).toEqual(expect.arrayContaining(["list_workspaces", "create_agent"]));
  });

  it("starts with the marker the chat recognises it by and does not ask the agent to rename itself", () => {
    const text = projectManagerPrompt({ projectId: "p1", label: "Shop", root: "/work/shop", watch: [] }, null);
    expect(text.startsWith("You are the Project Playbooks Manager")).toBe(true);
    expect(text).not.toContain("Name this conversation");
  });
});

function fakePaseo(roots: Record<string, string>) {
  const archivedAt: Record<string, string | null> = {};
  const targets: Record<string, { provider: string; model: string }> = {};
  const timeline: Record<string, any[]> = {};
  const usageData: { providers: any[] } = { providers: [] };
  const created = { workspaces: [] as Array<Record<string, unknown>>, agents: [] as Array<{ workspaceId: string; options: Record<string, any> }> };
  const sent: Array<{ agentId: string; text: string }> = [];
  const state: Record<string, { status: string; used: number }> = {};
  const latency = { ms: 0 };
  const labels: Record<string, Record<string, string>> = {};
  const failSend = { on: false };
  const live = { count: 0, max: 0 };
  const ref = (agentId: string) => ({
    refresh: async () =>
      (latency.ms ? await new Promise((done) => setTimeout(done, latency.ms)) : undefined, agentId in archivedAt ? { agent: { id: agentId, ...targets[agentId], status: state[agentId]?.status ?? "idle", archivedAt: archivedAt[agentId], lastUsage: { contextWindowUsedTokens: state[agentId]?.used ?? 0 } } } : null),
    timeline: { refetch: async () => ({ entries: timeline[agentId] ?? [] }) },
    send: async (text: string) => {
      if (failSend.on) throw new Error("no compaction here");
      sent.push({ agentId, text });
    },
    archive: async () => void (archivedAt[agentId] = new Date().toISOString()),
  });
  const workspace = (id: string) => ({
    id,
    refresh: async () => {
      // "ws-<project>" are the users' workspaces, the others are the hidden ones created below.
      const projectId = id.startsWith("ws-") ? id.slice(3) : id.replace(/^side-/, "");
      const root = roots[projectId];
      return root ? { id, projectId, projectDisplayName: projectId.toUpperCase(), projectRootPath: root, workspaceDirectory: root } : null;
    },
    agents: {
      create: async (options: Record<string, any>) => {
        created.agents.push({ workspaceId: id, options });
        const agentId = `agent-${created.agents.length}`;
        archivedAt[agentId] = null;
        const [provider, ...model] = options.config.provider.split("/");
        targets[agentId] = { provider, model: model.join("/") };
        labels[agentId] = options.labels;
        // A ProjectPlaybooksManager never starts while another one of the project is alive.
        live.count = Object.keys(labels).filter((id) => archivedAt[id] === null).length;
        live.max = Math.max(live.max, live.count);
        return { id: agentId, ...ref(agentId) };
      },
    },
  });
  const paseo = {
    projects: { list: async () => ({ projects: Object.entries(roots).map(([projectId, projectRootPath]) => ({ projectId, projectRootPath, projectDisplayName: projectId.toUpperCase() })) }) },
    providers: { listUsage: async () => usageData, listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }), listModels: async (provider: string): Promise<{ models: Array<{ id: string; aliases?: string[]; isSelectable?: boolean }> }> => ({ models: [{ id: "test-model" }, { id: ({ claude: "first", codex: "second", backup: "third" } as Record<string, string>)[provider] ?? "other" }] }) },
    agents: { ref, list: async () => ({ pageInfo: { nextCursor: null }, entries: Object.keys(labels).map((id) => ({ agent: { id, labels: labels[id], archivedAt: archivedAt[id], createdAt: `2026-01-01T00:00:${String(id.replace(/\D/g, "") || 0).padStart(2, "0")}Z` } })) }) },
    workspaces: {
      ref: (id: string) => workspace(id),
      create: async (options: Record<string, any>) => {
        created.workspaces.push(options);
        return workspace(`side-${Object.entries(roots).find(([, root]) => root === (options.source.path ?? options.source.cwd))![0]}`);
      },
    },
  };
  return { paseo, created, sent, state, timeline, usageData, latency, labels, failSend, live, archivedAt, archive: (id: string) => (archivedAt[id] = new Date().toISOString()) };
}

async function setup(projects: Record<string, boolean>, options: { debounceMs?: number } = {}) {
  const dir = await tempDir("project_manager-");
  const roots: Record<string, string> = {};
  for (const [name, configured] of Object.entries(projects)) {
    roots[name] = path.join(dir, name);
    if (configured) await write(roots[name]!, `${PLAYBOOKS}/project_manager/instructions.md`, `Rules of ${name}.\n`);
    else await mkdir(roots[name]!, { recursive: true });
  }
  const store = new RunStore(path.join(dir, "data", "runs"));
  await store.init();
  const fake = fakePaseo(roots);
  const runtime = new Runtime(store, options);
  runtimes.push(runtime);
  await runtime.attach(fake.paseo as never);
  return { runtime, store, dir, roots, ...fake };
}

describe("a project's ProjectPlaybooksManager", () => {
  async function verifiedLaunchFixture(playbookOptions = "", managerMode: "dedicated" | "caller" | "none" = "dedicated") {
    const fixture = await setup({ shop: false });
    const { roots, dir, paseo, runtime, created } = fixture;
    const root = roots.shop!;
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "old local base", "--allow-empty");
    const old = git("rev-parse", "HEAD");
    await write(root, `${PLAYBOOKS}/verified.yaml`, playbookOptions + "title: Verified launch\ninputs: { issue: { required: true } }\nsteps:\n  - id: wait\n    gate: { question: Ready? }\n");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "publish playbook");
    const sha = git("rev-parse", "HEAD");
    const remote = path.join(dir, "origin.git");
    git("clone", "--bare", "-q", root, remote);
    git("remote", "add", "origin", remote);
    git("reset", "--hard", old);
    const manager = await runtime.openProjectManager("shop");
    const terminal = { cleanup: 0, calls: 0, noTerminal: false, mismatch: false, failManager: false, failProvision: false, loseWorkspaceResponse: false, hideWorkspace: false, hold: Promise.resolve() };
    const ref = paseo.workspaces.ref;
    const create = paseo.workspaces.create;
    let target: ReturnType<typeof ref> | undefined;
    const targetId = "verified-workspace";
    const checkout = path.join(dir, "run-checkout");
    paseo.workspaces.ref = (id) => id === targetId && target ? target : ref(id);
    paseo.workspaces.create = async (options) => {
      if (options.source.kind !== "worktree") return create(options);
      if (target && options.idempotencyKey === created.workspaces[1]?.idempotencyKey) {
        expect(options).toEqual(created.workspaces[1]);
        terminal.hideWorkspace = false;
        return target;
      }
      created.workspaces.push(options);
      git("worktree", "add", "-qb", options.source.branchName, checkout, options.source.refName);
      const base = ref("ws-shop");
      target = {
        ...base,
        id: targetId,
        ...{ setMetadata: async () => undefined },
        refresh: async () => ({ ...await base.refresh(), id: targetId, projectId: "shop", projectRootPath: root, workspaceDirectory: checkout, projectDisplayName: "SHOP", metadata: options.metadata, workspaceKind: "worktree" }),
        agents: {
          create: async (config) => {
            const agent = await base.agents.create(config);
            if (terminal.failManager) throw new Error("manager response lost after creation");
            return agent;
          },
        },
      };
      if (!terminal.noTerminal) Object.assign(target, {
        terminals: {
          create: async ({ args }: { args: string[] }) => {
            terminal.calls++;
            await terminal.hold;
            if (terminal.failProvision) throw new Error("Workspace setup timed out");
            const marker = args.at(-1)!;
            const lines = execFileSync("sh", args, { cwd: checkout, input: "\n", encoding: "utf8" }).split("\n");
            return {
              capture: async () => ({ lines: terminal.mismatch ? [`${marker}-mismatch`] : lines }),
              kill: async () => { terminal.cleanup++; },
            };
          },
        },
      });
      if (terminal.loseWorkspaceResponse) throw new Error("workspace creation response lost");
      return target;
    };
    Object.assign(paseo.workspaces, {
      list: async () => ({ entries: (await Promise.all([ref(manager.workspaceId).refresh(), (terminal.hideWorkspace ? undefined : target?.refresh())])).filter(Boolean), pageInfo: { nextCursor: null } }),
    });
    const call = (request_id?: string, service = runtime) => projectManagerStartTools(service).find(({ name }) => name === "start_playbook")!.execute({ playbook: "verified", managerMode, inputs: { issue: "T-1" }, autoStart: true, waitForPreflightMs: 0, request_id }, {
      agent: { id: manager.agentId, workspaceId: manager.workspaceId, cwd: root },
    } as never);
    const recover = (service: Runtime, runId: string) => runTools(service).find(({ name }) => name === "recover_launch")!.execute({
      runId, workspaceId: targetId, playbook: "verified", inputs: { issue: "T-1" },
    }, { agent: { id: manager.agentId, workspaceId: manager.workspaceId, cwd: root } } as never);
    return { ...fixture, call, recover, terminal, remote, sha, git, targetId };
  }

  it("discovers, validates and launches a verified target from a different conversation", async () => {
    const { runtime, store, sha } = await verifiedLaunchFixture();
    const call = (name: string, args: Record<string, unknown> = {}) => {
      const t = [...projectManagerStartTools(runtime), validateTool(runtime)].find(t => t.name === name)!;
      return t.execute(t.input.parse({ projectId: "shop", ...args }), { agent: { id: "hub", workspaceId: "unrelated", cwd: "/" } } as never);
    };
    expect((await call("list_playbooks")).structuredContent).toMatchObject({ playbooks: [{ id: "verified" }] });
    expect((await call("validate_playbooks")).structuredContent).toMatchObject({ sha, results: [{ valid: true }] });
    expect((await call("validate_playbooks", { path: "/" })).isError).toBe(true);
    expect((await call("list_playbooks", { projectId: "unknown" })).isError).toBe(true);
    const request = { playbook: "verified", inputs: { issue: "T-1" }, request_id: "ship" };
    expect((await call("start_playbook", { ...request, workspaceId: "wrong" })).isError).toBe(true);
    const launch = await call("start_playbook", request);
    expect(launch.isError, launch.text).toBeFalsy();
    expect(store.list()).toMatchObject([{ projectId: "shop", managerAgentId: "hub", workspaceId: "verified-workspace" }]);
    expect((await call("start_playbook", { ...request, projectId: "different" })).isError).toBe(true);
  });

  function reservedRunId(created: Awaited<ReturnType<typeof verifiedLaunchFixture>>["created"]) {
    return (created.workspaces[1]?.metadata as Record<string, { runId: string }> | undefined)?.["playbooks.launch"]?.runId ?? "";
  }

  it("keeps the project conversation as manager of a verified caller launch", async () => {
    const { call, created, store } = await verifiedLaunchFixture("", "caller");
    await call();
    await vi.waitFor(() => expect(store.list()).toMatchObject([{ workspaceId: "verified-workspace", managerAgentId: "agent-1" }]));
    expect(created.agents).toHaveLength(1);
  });

  it("starts from the fetched origin commit and creates only one workspace and manager during a cold launch", async () => {
    const { call, created, terminal, store, sha, sent, git, runtime } = await verifiedLaunchFixture();
    let release!: () => void;
    terminal.hold = new Promise((resolve) => { release = resolve; });
    const pending = call("launch-1");
    try {
      await vi.waitFor(() => expect(terminal.calls).toBe(1));
      expect(created.workspaces).toHaveLength(2); // The existing PPM conversation and the run.
      expect(created.agents).toHaveLength(1);
      expect(created.workspaces[1]).toMatchObject({ background: false, source: { refName: sha } });
      expect(git("rev-parse", "HEAD")).not.toBe(sha);
      await expect(call()).resolves.toMatchObject({ structuredContent: { workspaceId: "verified-workspace", reused: true } });
    } finally {
      release();
    }
    const result = await pending;
    expect(result).toMatchObject({ structuredContent: { status: "preparing", workspaceId: null, reused: false } });
    await vi.waitFor(() => expect(store.list()).toHaveLength(1));
    await vi.waitFor(() => expect(sent.filter(({ agentId }) => agentId === "agent-2")).toHaveLength(1));
    expect(store.list()).toMatchObject([{ workspaceId: "verified-workspace", managerAgentId: "agent-2" }]);
    expect(terminal.cleanup).toBe(1);
    expect(sent.filter(({ agentId, text }) => agentId === "agent-2" && text.includes("verified origin checkout"))).toHaveLength(1);
    await vi.waitFor(async () => expect(await call("launch-1", runtime)).toMatchObject({ structuredContent: { workspaceId: "verified-workspace", reused: true } }));
    expect(created.agents).toHaveLength(2);
  });

  it("never dispatches a pinned launch without a terminal to verify its checkout", async () => {
    const { call, created, terminal, runtime } = await verifiedLaunchFixture();
    terminal.noTerminal = true;
    await call();
    await vi.waitFor(async () => expect(await runtime.pendingLaunch(reservedRunId(created))).toMatchObject({
      status: "failed", error: expect.stringContaining("Verifying the Workspace checkout requires a terminal"),
    }));
    expect(created.agents).toHaveLength(1);
    expect(terminal.calls).toBe(0);
  });

  it("retains and retries the same workspace after a readiness failure, then takes the warm path", async () => {
    const { call, created, terminal, store, runtime } = await verifiedLaunchFixture();
    terminal.mismatch = true;
    await call();
    await vi.waitFor(async () => expect(await runtime.pendingLaunch(reservedRunId(created))).toMatchObject({ status: "failed", error: expect.stringMatching(/kept workspace verified-workspace.*differs from the verified origin commit/) }));
    expect(created.workspaces).toHaveLength(2);
    expect(created.agents).toHaveLength(1);
    expect(store.list()).toHaveLength(0);
    terminal.mismatch = false;
    await expect(call()).resolves.toMatchObject({ structuredContent: { workspaceId: "verified-workspace", managerAgentId: "agent-2" } });
    expect(created.workspaces).toHaveLength(2);
    expect(created.agents).toHaveLength(2);
    expect(terminal.cleanup).toBe(2);
  });

  it("recovers the exact retained workspace after a cold timeout and plugin reload", async () => {
    const { call, recover, created, terminal, store, paseo, runtime } = await verifiedLaunchFixture();
    terminal.failProvision = true;
    await call("cold-launch");
    await vi.waitFor(async () => expect(await runtime.pendingLaunch(reservedRunId(created))).toMatchObject({ status: "failed", error: expect.stringContaining("Workspace setup timed out") }));
    expect(created.workspaces).toHaveLength(2);
    expect(created.agents).toHaveLength(1);
    const launch = (created.workspaces[1]!.metadata as Record<string, { runId: string }>)["playbooks.launch"]!;
    const reloaded = new Runtime(store);
    runtimes.push(reloaded);
    await reloaded.attach(paseo as never);
    await expect(call("cold-launch", reloaded)).resolves.toMatchObject({ structuredContent: { status: "failed", runId: launch.runId, reused: true } });
    await expect(recover(reloaded, launch.runId)).resolves.toMatchObject({ isError: true, text: expect.stringContaining("Workspace setup timed out") });
    expect(created.agents).toHaveLength(1);
    terminal.failProvision = false;
    await expect(recover(reloaded, launch.runId)).resolves.toMatchObject({ structuredContent: { runId: launch.runId, workspaceId: "verified-workspace", managerAgentId: "agent-2", reused: false } });
    await expect(recover(reloaded, launch.runId)).resolves.toMatchObject({ structuredContent: { runId: launch.runId, managerAgentId: "agent-2", reused: true } });
    expect(created.workspaces).toHaveLength(2);
    expect(created.agents).toHaveLength(2);
    expect(store.get(launch.runId)).toMatchObject({ workspaceId: "verified-workspace", managerAgentId: "agent-2" });
  });

  it("resumes a saved preflight after reload without another workspace or origin fetch", async () => {
    const { call, created, terminal, store, paseo, git, runtime } = await verifiedLaunchFixture();
    let release!: () => void;
    terminal.hold = new Promise((resolve) => { release = resolve; });
    await expect(call("reload")).resolves.toMatchObject({ structuredContent: { status: "preparing" } });
    await vi.waitFor(() => expect(terminal.calls).toBe(1));
    const runId = reservedRunId(created);
    await runtime.dispose();
    runtimes.splice(runtimes.indexOf(runtime), 1);
    git("remote", "set-url", "origin", "/nonexistent-playbooks-test-origin");
    const reloaded = new Runtime(store);
    runtimes.push(reloaded);
    await reloaded.attach(paseo as never);
    await expect(call("reload", reloaded)).resolves.toMatchObject({ structuredContent: { runId, workspaceId: "verified-workspace", reused: true } });
    release();
    await vi.waitFor(() => expect(store.get(runId)).toMatchObject({ workspaceId: "verified-workspace", managerAgentId: "agent-2" }));
    expect(created.workspaces).toHaveLength(2);
    expect(created.agents).toHaveLength(2);
  });

  it("retries a lost workspace-create reply with the same idempotency key", async () => {
    const { call, created, terminal, store } = await verifiedLaunchFixture();
    terminal.loseWorkspaceResponse = terminal.hideWorkspace = true;
    await expect(call("lost")).resolves.toMatchObject({ structuredContent: { status: "preparing" } });
    await vi.waitFor(() => expect(store.get(reservedRunId(created))).toMatchObject({ workspaceId: "verified-workspace" }));
    expect(created.workspaces).toHaveLength(2);
    expect(created.agents).toHaveLength(2);
  });

  it("pins a private run worktree even when origin advances during provisioning", async () => {
    const { call, git, remote, sha, terminal, store } = await verifiedLaunchFixture("isolation: { mode: worktree }\n");
    let release!: () => void;
    terminal.hold = new Promise((resolve) => { release = resolve; });
    const pending = call();
    try {
      await vi.waitFor(() => expect(terminal.calls).toBe(1));
      git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "advance origin", "--allow-empty");
      git("push", "--quiet", "--force", remote, "main");
    } finally {
      release();
    }
    await expect(pending).resolves.toMatchObject({ structuredContent: { status: "preparing" } });
    await vi.waitFor(() => expect(store.list()[0]).toMatchObject({ worktree: { baseSha: sha }, definition: { source: "origin", ref: "origin/main", sha } }));
  });

  it("recovers a verified managerless launch after the plugin reloads", async () => {
    const { call, recover, created, terminal, store, paseo } = await verifiedLaunchFixture("manager: { mode: none }\n", "none");
    terminal.failProvision = true;
    await expect(call()).resolves.toMatchObject({ isError: true });
    const launch = (created.workspaces[1]!.metadata as Record<string, { runId: string }>)["playbooks.launch"]!;
    const reloaded = new Runtime(store);
    runtimes.push(reloaded);
    await reloaded.attach(paseo as never);
    terminal.failProvision = false;
    await expect(recover(reloaded, launch.runId)).resolves.toMatchObject({ structuredContent: { managerAgentId: "", runId: launch.runId } });
    expect(store.get(launch.runId)).toMatchObject({ workspaceId: "verified-workspace", workspaceCreated: false });
    expect(created.agents).toHaveLength(1);
  });

  it("does not start a manager or worktree when the origin ref cannot be verified", async () => {
    const { call, created, git } = await verifiedLaunchFixture();
    git("remote", "set-url", "origin", "/nonexistent-playbooks-test-origin");
    await expect(call()).resolves.toMatchObject({ isError: true, text: expect.stringMatching(/could not verify origin\/main/) });
    expect(created.workspaces).toHaveLength(1);
    expect(created.agents).toHaveLength(1);
  });

  it("keeps the original workspace across reload and refuses a second manager after an uncertain creation", async () => {
    const { call, recover, created, terminal, store, paseo, targetId, runtime } = await verifiedLaunchFixture();
    terminal.failManager = true;
    await call();
    await vi.waitFor(async () => expect(await runtime.pendingLaunch(reservedRunId(created))).toMatchObject({ status: "recovery-required", error: expect.stringContaining("manager response lost") }));
    await expect(runtime.dismissLaunch(reservedRunId(created))).rejects.toThrow(/terminal launch reservation/);
    await expect(call()).resolves.toMatchObject({ structuredContent: { workspaceId: "verified-workspace", reused: true } });
    const reloaded = new Runtime(store);
    runtimes.push(reloaded);
    await reloaded.attach(paseo as never);
    await expect(call(undefined, reloaded)).resolves.toMatchObject({ structuredContent: { workspaceId: targetId, runId: reservedRunId(created), reused: true } });
    expect(created.workspaces).toHaveLength(2);
    expect(created.agents).toHaveLength(2);
    expect(terminal.calls).toBe(1);
    const launch = (created.workspaces[1]!.metadata as Record<string, { runId: string }>)["playbooks.launch"]!;
    const list = paseo.agents.list;
    paseo.agents.list = async () => {
      const result = await list();
      return { ...result, entries: result.entries.map((entry) => entry.agent.id === "agent-2"
        ? { agent: { ...entry.agent, workspaceId: targetId, status: "idle" } }
        : entry) };
    };
    await expect(recover(reloaded, launch.runId)).resolves.toMatchObject({ structuredContent: { runId: launch.runId, workspaceId: targetId, managerAgentId: "agent-2" } });
    expect(created.agents).toHaveLength(2);
    expect(created.workspaces).toHaveLength(2);
  });

  it("retries a saved kickoff on the watchdog even with nudges disabled", async () => {
    const { call, created, store, failSend, runtime, sent } = await verifiedLaunchFixture("manager: { nudge: { enabled: false } }\n");
    failSend.on = true;
    await expect(call()).resolves.toMatchObject({ structuredContent: { status: "preparing", reused: false } });
    await vi.waitFor(() => expect(store.list()).toHaveLength(1));
    const [run] = store.list();
    expect(run?.managerRecoveryPrompt).toContain("verified origin checkout");
    failSend.on = false;
    await (runtime as never as { watchManagers(now: number, current: () => boolean): Promise<void> }).watchManagers(Date.now(), () => true);
    expect(store.get(run!.id)?.managerRecoveryPrompt).toBeNull();
    expect(sent.filter(({ agentId }) => agentId === "agent-2")).toHaveLength(1);
    expect(created.agents).toHaveLength(2);
  });

  it("does not treat a disabled default provider as available", async () => {
    const { runtime, created, paseo } = await setup({ shop: false });
    paseo.providers.listAvailable = async () => ({ providers: [{ provider: "claude", available: true }, { provider: "codex", available: true }] });
    paseo.providers.listModels = async (provider: string) => {
      if (provider === "claude") throw new Error("Provider 'claude' is disabled");
      return { models: [{ id: "test-model" }] };
    };
    await runtime.openProjectManager("shop");
    expect(created.agents[0]!.options.config.provider).toBe("codex/test-model");
  });

  it("uses the same fallback for a hidden background manager", async () => {
    const { runtime, created, paseo, roots } = await setup({ shop: true });
    await write(roots.shop!, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_playbooks_manager: { mode: plan }\n");
    paseo.providers.listAvailable = async () => ({ providers: [{ provider: "claude", available: true }, { provider: "devin", available: true }] });
    paseo.providers.listModels = async (provider: string) => {
      if (provider === "claude") throw new Error("Provider 'claude' is disabled");
      return { models: [{ id: "adaptive" }] };
    };
    await runtime.openProjectPlaybooksManager("ws-shop");
    expect(created.agents[0]!.options.config.provider).toBe("devin/adaptive");
    expect(created.agents[0]!.options.config.modeId).toBe("plan");
  });

  it("is created in a hidden background workspace on the project root, with no code tools, subscribed to its project's events", async () => {
    const { runtime, created, roots } = await setup({ shop: true });
    await write(roots.shop!, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { provider: claude, model: claude-opus-5-5 }\n");
    const opened = await runtime.openProjectPlaybooksManager("ws-shop");
    expect(opened).toEqual({ projectId: "shop", workspaceId: "side-shop", agentId: "agent-1", created: true });
    expect(created.workspaces[0]).toMatchObject({ background: true, source: { kind: "directory", path: roots.shop } });
    expect(created.workspaces[0]).not.toHaveProperty("internal");
    const { options } = created.agents[0]!;
    expect(options.labels[PROJECT_PLAYBOOKS_MANAGER_LABEL]).toBe("true");
    expect(options.title).toBe("Project Playbooks Manager");
    expect(options.config.options).not.toHaveProperty("disallowedTools");
    expect(options.config.options.allowedTools).toEqual(expect.arrayContaining(["mcp__paseo__create_agent", "mcp__paseo__list_gates"]));
    expect(options.prompt).toContain('Project Playbooks Manager of the project "SHOP"');
    expect(options.prompt).toContain("Rules of shop.");
    const [subscription] = await runtime.bus.list("agent-1");
    expect(subscription).toMatchObject({ types: DEFAULT_PROJECT_PLAYBOOKS_MANAGER_WATCH, filter: { projectId: "shop" } });
  });

  it("starts a foreground project manager with defaults for a registered project without a workspace", async () => {
    const { runtime, created, roots, state, archive } = await setup({ shop: false });
    expect(await runtime.projectManagerStatuses()).toEqual([]);
    const [opened, concurrent] = await Promise.all([runtime.openProjectManager("shop"), runtime.openProjectManager("shop")]);
    expect(opened).toEqual({ projectId: "shop", workspaceId: "side-shop", agentId: "agent-1", created: true });
    expect(concurrent).toEqual(opened);
    expect(created.workspaces).toMatchObject([{ title: "Project Playbooks Manager", background: false, source: { kind: "directory", path: roots.shop, projectId: "shop" } }]);
    expect(created.agents).toHaveLength(1);
    expect(created.agents[0]!.options.background).toBe(false);
    expect(created.agents[0]!.options.config.provider).toBe("codex/test-model");
    expect(created.agents[0]!.options.prompt).toContain('You are the Project Playbooks Manager of the project "SHOP"');
    expect(created.agents[0]!.options.prompt).toContain("provider codex, model test-model");
    expect(await runtime.openProjectManager("shop")).toMatchObject({ agentId: "agent-1", created: false });
    state["agent-1"] = { status: "running", used: 0 };
    expect(await runtime.projectManagerStatuses()).toEqual([{ projectId: "shop", status: "running" }]);
    archive("agent-1");
    expect(await runtime.projectManagerStatuses()).toEqual([]);
  });

  it.each(["local", "worktree"] as const)("applies the selected %s execution when creating a manager", async (isolation) => {
    const { runtime, created, roots } = await setup({ shop: false });
    const cwd = roots.shop!;
    if (isolation === "worktree") {
      execFileSync("git", ["init", "-qb", "main"], { cwd });
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base", "--allow-empty"], { cwd });
    }
    const home = await tempDir("playbooks-execution-");
    await write(home, "plugin-data/workspace-executions/test.json", JSON.stringify({
      version: 1, pid: process.pid, expiresAt: Date.now() + 60_000,
      choices: [{ id: "choice", label: "Execution", isolation, metadata: { execution: isolation } }],
    }));
    vi.stubEnv("PASEO_HOME", home);
    try {
      await expect(runtime.openProjectManager("shop", "expired")).rejects.toThrow("no longer available");
      expect(created.workspaces).toHaveLength(0);
      const opened = await runtime.openProjectManager("shop", JSON.stringify(["test.json", "choice"]));
      expect(created.workspaces).toMatchObject([{
        source: isolation === "worktree" ? { kind: "worktree", cwd, action: "branch-off", refName: "main" } : { kind: "directory", path: cwd },
        metadata: { execution: isolation },
      }]);
      await expect(runtime.openProjectManager("shop", "expired")).resolves.toMatchObject({ agentId: opened.agentId, created: false });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("opens an existing conversation from the former background workspace", async () => {
    const { runtime, created, roots } = await setup({ shop: true });
    const first = await runtime.openProjectPlaybooksManager("ws-shop");
    await write(roots.shop!, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { invalid: true }\n");
    expect(await runtime.openProjectManager("shop")).toEqual({ ...first, created: false });
    expect(created.agents).toHaveLength(1);
    expect(created.workspaces).toHaveLength(1);
  });

  it("is reused while alive, shared by concurrent opens, and recreated in the same workspace once archived", async () => {
    const { runtime, created, archive } = await setup({ shop: true });
    const [a, b] = await Promise.all([runtime.openProjectPlaybooksManager("ws-shop"), runtime.openProjectPlaybooksManager("ws-shop")]);
    expect(b).toEqual(a);
    expect(created.agents).toHaveLength(1);
    expect(await runtime.openProjectPlaybooksManager("ws-shop")).toMatchObject({ agentId: "agent-1", created: false });
    archive("agent-1");
    expect(await runtime.openProjectPlaybooksManager("ws-shop")).toEqual({ projectId: "shop", workspaceId: "side-shop", agentId: "agent-2", created: true });
    expect(created.workspaces).toHaveLength(1);
  });

  it("restarts on request: the old agent is archived and the new one starts from the saved hand-off", async () => {
    const { runtime, created } = await setup({ shop: true });
    const first = await runtime.openProjectPlaybooksManager("ws-shop");
    await runtime.projectManagerHandoff(first.agentId, "LEDGER-42", false);
    const next = await runtime.restartProjectPlaybooksManager("ws-shop");
    expect(next).toMatchObject({ projectId: "shop", workspaceId: "side-shop", agentId: "agent-2", created: true });
    expect(created.agents[1]!.options.prompt).toContain("LEDGER-42");
    expect(await runtime.openProjectPlaybooksManager("ws-shop")).toMatchObject({ agentId: "agent-2", created: false });
    expect(created.workspaces).toHaveLength(1);
  });

  it("is one per project", async () => {
    const { runtime, created } = await setup({ shop: true, blog: true });
    const shop = await runtime.openProjectPlaybooksManager("ws-shop");
    const blog = await runtime.openProjectPlaybooksManager("ws-blog");
    expect(shop.agentId).not.toBe(blog.agentId);
    expect(created.workspaces).toHaveLength(2);
    expect((await runtime.bus.list(blog.agentId))[0]?.filter).toEqual({ projectId: "blog" });
  });

  it("is refused for a project without project_manager/ files, or with invalid ones", async () => {
    const { runtime, roots } = await setup({ shop: false });
    await expect(runtime.openProjectPlaybooksManager("ws-shop")).rejects.toThrow(/has no ProjectPlaybooksManager/);
    await write(roots.shop!, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { nope: 1 }\n");
    await expect(runtime.openProjectPlaybooksManager("ws-shop")).rejects.toThrow(/have errors/);
  });

  it("is listed per project with its config state and agent", async () => {
    const { runtime } = await setup({ shop: true, blog: false });
    await runtime.openProjectPlaybooksManager("ws-shop");
    const projects = await runtime.projectManagerProjects([
      { projectId: "shop", workspaceId: "ws-shop" },
      { projectId: "blog", workspaceId: "ws-blog" },
    ]);
    expect(projects).toMatchObject([
      { projectId: "shop", configured: true, agentId: "agent-1", activeRuns: 0 },
      { projectId: "blog", configured: false, agentId: null, activeRuns: 0 },
    ]);
  });
});

describe("the ProjectPlaybooksManager column's list", () => {
  it("asks the projects at once, not one after the other, and keeps the input's order", async () => {
    const names = Array.from({ length: 30 }, (_, index) => `p${index}`);
    const { runtime, latency } = await setup(Object.fromEntries(names.map((name) => [name, true])));
    for (const name of names) await runtime.openProjectPlaybooksManager(`ws-${name}`);
    latency.ms = 20;
    const started = performance.now();
    const projects = await runtime.projectManagerProjects(names.map((name) => ({ projectId: name, workspaceId: `ws-${name}` })));
    const took = performance.now() - started;
    console.log(`[bench] projectManagerProjects, 30 projects, 20 ms per agent lookup: ${took.toFixed(0)} ms`);
    expect(projects.map((project) => project.projectId)).toEqual(names);
    expect(projects.every((project) => project.agentId !== null)).toBe(true);
    // One after the other would take 30 x 20 ms.
    expect(took).toBeLessThan(300);
  });

  it("leaves out a project whose workspace is gone", async () => {
    const { runtime } = await setup({ shop: true });
    const projects = await runtime.projectManagerProjects([
      { projectId: "gone", workspaceId: "ws-gone" },
      { projectId: "shop", workspaceId: "ws-shop" },
    ]);
    expect(projects.map((project) => project.projectId)).toEqual(["shop"]);
  });
});

describe("a ProjectPlaybooksManager's session", () => {
  it("carries the project label, the configured subagent model and the relay and analytics tools", async () => {
    const { runtime, created, roots } = await setup({ shop: true });
    await write(roots.shop!, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { provider: claude, model: claude-opus-5-5, subagents: { provider: codex, model: some-model } }\n");
    await runtime.openProjectPlaybooksManager("ws-shop");
    const { options } = created.agents[0]!;
    expect(options.labels).toMatchObject({ [PROJECT_PLAYBOOKS_MANAGER_LABEL]: "true", "playbooks/project": "shop" });
    expect(options.prompt).toContain("provider codex, model some-model");
    expect(options.config.options.allowedTools).toEqual(expect.arrayContaining(["mcp__paseo__respond_to_permission", "mcp__paseo__get_analytics", "mcp__paseo__save_decision_ledger"]));
  });

  it("never runs in an existing workspace, and needs no workspace of its own: it branches off its project root", async () => {
    const { runtime } = await setup({ shop: true });
    const project_manager = await runtime.openProjectPlaybooksManager("ws-shop");
    const caller = { id: project_manager.agentId, workspaceId: project_manager.workspaceId };
    expect(await runtime.isProjectPlaybooksManager(project_manager.agentId)).toBe(true);
    expect(await runtime.isProjectPlaybooksManager("someone-else")).toBe(false);
    await expect(runtime.startPlaybookInWorkspace(caller, { playbook: "pr", inputs: {}, newWorkspace: false, workspaceId: "ws-shop" })).rejects.toThrow(/no `isolation: { mode: worktree }`/);
    // No workspaceId: the base is its own workspace, so it is not refused for a missing one.
    await expect(runtime.startPlaybookInWorkspace(caller, { playbook: "pr", inputs: {}, newWorkspace: true, workspaceId: undefined })).rejects.not.toThrow(/workspaceId is missing|own hidden/);
    await expect(runtime.startPlaybookInWorkspace({ id: "x", workspaceId: null }, { playbook: "pr", inputs: {}, newWorkspace: true, workspaceId: undefined })).rejects.toThrow(/workspaceId is missing/);
  });

  it("reads project_manager.runs, puts it in the prompt, and refuses invalid values", async () => {
    const { runtime, created, roots } = await setup({ shop: true });
    expect((await loadProjectPlaybooksManager(roots.shop!)).config?.runs).toBeUndefined();
    await write(roots.shop!, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { runs: { max_concurrent: 2, confirm_bulk: true } }\n");
    expect((await loadProjectPlaybooksManager(roots.shop!)).config?.runs).toEqual({ maxConcurrent: 2, confirmBulk: true });
    await runtime.openProjectPlaybooksManager("ws-shop");
    expect(created.agents[0]!.options.prompt).toContain("at most 2 runs of this project active at once");
    for (const bad of ["{ max_concurrent: 0 }", "{ max_concurrent: -1 }", "{ max_concurrent: 1.5 }", "{ max_concurrent: lots }", "{ confirm_bulk: yes please }", "{ confirm_bulk: 1 }", "{ other: 1 }", "5"]) {
      await write(roots.shop!, `${PLAYBOOKS}/project_manager/project_manager.yaml`, `project_manager: { runs: ${bad} }\n`);
      const load = await loadProjectPlaybooksManager(roots.shop!);
      expect(load.errors.length, bad).toBeGreaterThan(0);
      expect(load.config).toBeNull();
    }
  });

  it("defaults the subagents to the manager's target outside the built-in provider and reads the restart threshold", async () => {
    const { runtime, created, roots } = await setup({ shop: true });
    await runtime.openProjectPlaybooksManager("ws-shop");
    expect(created.agents[0]!.options.config.provider).toBe("codex/test-model");
    expect(created.agents[0]!.options.prompt).toContain("provider codex, model test-model");
    await write(roots.shop!, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { session: { restart_above_tokens: 5000 } }\n");
    expect((await loadProjectPlaybooksManager(roots.shop!)).config?.restartAboveTokens).toBe(5000);
  });

  it("applies project_manager.subagents.mode to the subagents it creates, and ignores a bad value with a warning", async () => {
    const { runtime, created, roots } = await setup({ shop: true });
    await write(roots.shop!, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { subagents: { mode: acceptEdits } }\n");
    await runtime.openProjectPlaybooksManager("ws-shop");
    expect(created.agents[0]!.options.prompt).toContain('settings: { modeId: "acceptEdits" }');
    for (const bad of ["42", "not a mode!", "[plan]"]) {
      await write(roots.shop!, `${PLAYBOOKS}/project_manager/project_manager.yaml`, `project_manager: { subagents: { mode: ${bad} } }\n`);
      const load = await loadProjectPlaybooksManager(roots.shop!);
      expect(load.errors).toEqual([]);
      expect(load.config?.subagents?.mode).toBeUndefined();
      expect(load.warnings[0]).toMatch(/subagents\.mode.*ignored/);
    }
  });

  it("makes subagents inherit project_manager.mode unless subagents.mode is set", async () => {
    const run = async (yaml: string) => {
      const { runtime, created, roots } = await setup({ shop: true });
      await write(roots.shop!, `${PLAYBOOKS}/project_manager/project_manager.yaml`, yaml);
      await runtime.openProjectPlaybooksManager("ws-shop");
      return created.agents[0]!.options.prompt as string;
    };
    expect(await run("project_manager: { mode: bypassPermissions }\n")).toContain('settings: { modeId: "bypassPermissions" }');
    expect(await run("project_manager: { mode: bypassPermissions, subagents: { mode: plan } }\n")).toContain('settings: { modeId: "plan" }');
    expect(await run("project_manager: { model: claude-sonnet-5-5 }\n")).not.toContain("modeId");
  });

  describe("tier failover", () => {
    const configure = async () => {
      const made = await setup({ shop: true });
      await write(made.roots.shop!, `${PLAYBOOKS}/defaults/main.yaml`, `tiers:
  worker:
    - { provider: claude, model: first, mode: bypassPermissions }
    - { provider: codex, model: second, mode: full-access }
    - { provider: backup, model: third, mode: default }
providers: { usage: { check: false }, exhausted_for: 2h }
`);
      await write(made.roots.shop!, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { tier: worker, subagents: { tier: worker } }");
      await made.runtime.openProjectPlaybooksManager("ws-shop");
      await made.runtime.projectManagerHandoff("agent-1", "Continue task 42.", false);
      return made;
    };

    it.each(["disabled", "missing model", "unselectable model"])("skips an unavailable target before startup (%s)", async (reason) => {
      const made = await setup({ shop: true });
      await write(made.roots.shop!, `${PLAYBOOKS}/defaults/main.yaml`, `tiers:
  worker:
    - { provider: claude, model: first, mode: bypassPermissions }
    - { provider: codex, model: second, mode: full-access }
providers: { usage: { check: false } }
`);
      await write(made.roots.shop!, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { tier: worker, subagents: { tier: worker } }");
      made.paseo.providers.listModels = async (provider: string) => {
        if (provider === "codex") return { models: [{ id: "current", aliases: ["second"] }] };
        if (reason === "disabled") throw new Error("Provider 'claude' is disabled");
        return { models: reason === "missing model" ? [{ id: "other" }] : [{ id: "first", isSelectable: false }] };
      };
      await made.runtime.openProjectPlaybooksManager("ws-shop");
      expect(made.created.agents[0]!.options.config.provider).toBe("codex/second");
      expect(made.created.agents[0]!.options.prompt).toContain("provider codex, model second");
    });

    it.each(["manager", "subagent"])("reports an unusable %s chain before creating an agent", async (kind) => {
      const { runtime, paseo, roots, created } = await setup({ shop: true });
      await write(roots.shop!, `${PLAYBOOKS}/defaults/main.yaml`, `tiers:
  worker:
    - { provider: claude, model: missing }
    - { provider: codex, model: disabled }
`);
      const target = kind === "manager" ? "tier: worker" : "subagents: { tier: worker }";
      await write(roots.shop!, `${PLAYBOOKS}/project_manager/project_manager.yaml`, `project_manager: { ${target} }`);
      paseo.providers.listModels = async () => ({ models: [{ id: "test-model" }, { id: "disabled", isSelectable: false }] });

      await expect(runtime.openProjectPlaybooksManager("ws-shop")).rejects.toThrow(/No usable Project Playbooks Manager.*target/);
      expect(created.agents).toHaveLength(0);
    });

    it("moves through the ordered chain on quota failures, preserves the ledger, and keeps the target on restart", async () => {
      const { runtime, created, timeline, live } = await configure();
      timeline["agent-1"] = [{ item: { type: "error", message: "out of tokens" } }];
      await runtime.onTurnEnded("agent-1", "failed");
      expect(created.agents[1]!.options.config).toMatchObject({ provider: "codex/second", modeId: "full-access" });
      expect(created.agents[1]!.options.prompt).toContain("Continue task 42.");
      expect(created.agents[1]!.options.prompt).toContain("provider codex, model second");
      expect(created.agents[1]!.options.prompt).toContain("backup/third");
      await runtime.restartProjectPlaybooksManager("ws-shop");
      expect(created.agents[2]!.options.config.provider).toBe("codex/second");
      timeline["agent-3"] = [{ item: { type: "assistant_message", text: "You've hit your weekly limit" } }];
      await runtime.onTurnEnded("agent-3", "completed");
      expect(created.agents[3]!.options.config.provider).toBe("backup/third");
      timeline["agent-4"] = [{ item: { type: "error", message: "out of credits" } }];
      await runtime.onTurnEnded("agent-4", "failed");
      expect(created.agents).toHaveLength(4);
      expect(live.max).toBe(1);
    });

    it("skips usage-blocked targets at launch and compaction replacement, then uses providers.fallback", async () => {
      const { runtime, roots, created, usageData, failSend, state } = await setup({ shop: true });
      await write(roots.shop!, `${PLAYBOOKS}/defaults/main.yaml`, `tiers:
  worker:
    - { provider: claude, model: first, mode: bypassPermissions }
    - { provider: codex, model: second, mode: full-access }
providers: { fallback: [backup/third], usage: { threshold: 90 } }
`);
      await write(roots.shop!, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { tier: worker, session: { compact_above_tokens: 1000 } }");
      usageData.providers = [
        { providerId: "claude", status: "available", windows: [{ id: "weekly", usedPct: 95 }] },
        { providerId: "codex", status: "available", windows: [{ id: "weekly", usedPct: 100 }] },
      ];
      await runtime.openProjectPlaybooksManager("ws-shop");
      expect(created.agents[0]!.options.config).toEqual({ provider: "backup/third" });
      await runtime.projectManagerHandoff("agent-1", "Keep this through compaction failure.", false);
      state["agent-1"] = { status: "idle", used: 2000 };
      failSend.on = true;
      await runtime.onTurnEnded("agent-1", "completed");
      expect(created.agents[1]!.options.config).toEqual({ provider: "backup/third" });
      expect(created.agents[1]!.options.prompt).toContain("Keep this through compaction failure.");
    });

    it("fails over when compaction ends on quota instead of retrying the exhausted provider", async () => {
      const { runtime, created, timeline } = await configure();
      await runtime.projectManagerHandoff("agent-1", "Ledger during compaction.", true);
      await runtime.onTurnEnded("agent-1", "completed");
      timeline["agent-1"] = [{ item: { type: "error", message: "out of tokens" } }];
      await runtime.onTurnEnded("agent-1", "failed");
      expect(created.agents[1]!.options.config.provider).toBe("codex/second");
      expect(created.agents[1]!.options.prompt).toContain("Ledger during compaction.");
    });

    it("does not fail over on other errors or cancelled turns", async () => {
      const { runtime, created, timeline } = await configure();
      timeline["agent-1"] = [{ item: { type: "error", message: "connection closed" } }];
      await runtime.onTurnEnded("agent-1", "failed");
      timeline["agent-1"] = [{ item: { type: "error", message: "out of tokens" } }];
      await runtime.onTurnEnded("agent-1", "canceled");
      expect(created.agents).toHaveLength(1);
    });
  });

  describe("context compaction", () => {
    const COMPACT = "project_manager: { session: { compact_above_tokens: 1000, hard_limit_tokens: 3000 } }\n";
    const compactSetup = async (yaml = COMPACT) => {
      const made = await setup({ shop: true });
      await write(made.roots.shop!, `${PLAYBOOKS}/project_manager/project_manager.yaml`, yaml);
      await made.runtime.openProjectPlaybooksManager("ws-shop");
      return made;
    };

    it("compacts the same agent, idle and above the threshold, with the saved ledger in the instructions", async () => {
      const { runtime, created, sent, state } = await compactSetup();
      await runtime.projectManagerHandoff("agent-1", "Ledger: human chose A.", false);
      state["agent-1"] = { status: "idle", used: 500 };
      await runtime.onTurnEnded("agent-1", "completed");
      expect(sent).toEqual([]);
      state["agent-1"] = { status: "idle", used: 2000 };
      await runtime.onTurnEnded("agent-1", "completed");
      expect(sent).toHaveLength(1);
      expect(sent[0]!.text.startsWith("/compact ")).toBe(true);
      expect(sent[0]!.text).toContain("Ledger: human chose A.");
      expect(created.agents).toHaveLength(1);
      expect(await runtime.openProjectPlaybooksManager("ws-shop")).toMatchObject({ agentId: "agent-1", created: false });
    });

    it("never compacts mid-turn: a failed or canceled turn does not trigger it", async () => {
      const { runtime, sent, state } = await compactSetup();
      state["agent-1"] = { status: "idle", used: 2000 };
      await runtime.onTurnEnded("agent-1", "canceled");
      await runtime.onTurnEnded("agent-1", "failed");
      expect(sent).toEqual([]);
    });

    it("re-injects the ledger once the compaction ended, with the notices held meanwhile, and says it is compacting", async () => {
      const { runtime, sent, state } = await compactSetup();
      await runtime.projectManagerHandoff("agent-1", "LEDGER-7", false);
      state["agent-1"] = { status: "idle", used: 2000 };
      await runtime.onTurnEnded("agent-1", "completed");
      expect(await runtime.projectManagerProjects([{ projectId: "shop", workspaceId: "ws-shop" }])).toMatchObject([{ agentId: "agent-1", compacting: true }]);
      state["agent-1"] = { status: "running", used: 0 };
      await runtime.onTurnEnded("sub-1abcdef", "completed", "agent-1");
      expect(sent).toHaveLength(1);
      state["agent-1"] = { status: "idle", used: 0 };
      await runtime.onTurnEnded("agent-1", "completed");
      expect(sent).toHaveLength(2);
      expect(sent[1]!.text).toContain("Context compacted");
      expect(sent[1]!.text).toContain("LEDGER-7");
      expect(sent[1]!.text).toContain("sub-1abc");
      expect(await runtime.projectManagerProjects([{ projectId: "shop", workspaceId: "ws-shop" }])).toMatchObject([{ compacting: false }]);
    });

    it("compacts when the ProjectPlaybooksManager asks with save_decision_ledger restart, and does not compact again until it grew well past what was left", async () => {
      const { runtime, sent, state } = await compactSetup();
      await runtime.projectManagerHandoff("agent-1", "L", true);
      state["agent-1"] = { status: "idle", used: 10 };
      await runtime.onTurnEnded("agent-1", "completed");
      expect(sent[0]!.text).toMatch(/^\/compact /);
      state["agent-1"] = { status: "idle", used: 1500 };
      await runtime.onTurnEnded("agent-1", "completed");
      expect(sent).toHaveLength(2);
      for (const used of [1600, 1800]) {
        state["agent-1"] = { status: "idle", used };
        await runtime.onTurnEnded("agent-1", "completed");
      }
      expect(sent.filter((message) => message.text.startsWith("/compact"))).toHaveLength(1);
      state["agent-1"] = { status: "idle", used: 2500 };
      await runtime.onTurnEnded("agent-1", "completed");
      expect(sent.filter((message) => message.text.startsWith("/compact"))).toHaveLength(2);
    });

    it("falls back to a safe replacement when the compaction cannot be sent: the old agent is archived before the new one is created", async () => {
      const { runtime, created, state, failSend, archivedAt, live } = await compactSetup();
      await runtime.projectManagerHandoff("agent-1", "LEDGER-9", false);
      failSend.on = true;
      state["agent-1"] = { status: "idle", used: 2000 };
      await runtime.onTurnEnded("agent-1", "completed");
      expect(created.agents).toHaveLength(2);
      expect(created.agents[1]!.options.prompt).toContain("LEDGER-9");
      expect(archivedAt["agent-1"]).toBeTruthy();
      expect(live.max).toBe(1);
      expect(created.workspaces).toHaveLength(1);
    });

    it("falls back to a safe replacement when the compaction fails, or leaves the context above the hard limit", async () => {
      for (const after of [{ outcome: "failed" as const, used: 0 }, { outcome: "completed" as const, used: 3500 }]) {
        const { runtime, created, state, live, archivedAt } = await compactSetup();
        state["agent-1"] = { status: "idle", used: 2000 };
        await runtime.onTurnEnded("agent-1", "completed");
        expect(created.agents).toHaveLength(1);
        state["agent-1"] = { status: "idle", used: after.used };
        await runtime.onTurnEnded("agent-1", after.outcome);
        expect(created.agents).toHaveLength(2);
        expect(archivedAt["agent-1"]).toBeTruthy();
        expect(live.max).toBe(1);
      }
    });

    it("reads the thresholds: compact_above_tokens, its older name restart_above_tokens, the default, and a hard limit of 1.5x", async () => {
      const { projectManagerLimits } = await import("./project_manager");
      expect(projectManagerLimits(null)).toEqual({ compact: 300_000, hard: 450_000 });
      expect(projectManagerLimits({ restartAboveTokens: 1000 })).toEqual({ compact: 1000, hard: 1500 });
      expect(projectManagerLimits({ restartAboveTokens: 1000, compactAboveTokens: 2000 })).toEqual({ compact: 2000, hard: 3000 });
      expect(projectManagerLimits({ compactAboveTokens: 2000, hardLimitTokens: 500 })).toEqual({ compact: 2000, hard: 2000 });
      const dir = await tempDir("sk-limits-");
      await write(dir, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { session: { restart_above_tokens: 5000 } }\n");
      const old = await loadProjectPlaybooksManager(dir);
      expect(old).toMatchObject({ errors: [], warnings: [], config: { restartAboveTokens: 5000 } });
      await write(dir, `${PLAYBOOKS}/project_manager/project_manager.yaml`, "project_manager: { session: { compact_above_tokens: 5000, hard_limit_tokens: 9000 } }\n");
      expect((await loadProjectPlaybooksManager(dir)).config).toMatchObject({ compactAboveTokens: 5000, hardLimitTokens: 9000 });
    });

    it("compacts at the old restart_above_tokens threshold of an existing config", async () => {
      const { runtime, created, sent, state } = await compactSetup("project_manager: { session: { restart_above_tokens: 1000 } }\n");
      state["agent-1"] = { status: "idle", used: 1200 };
      await runtime.onTurnEnded("agent-1", "completed");
      expect(sent[0]!.text).toMatch(/^\/compact /);
      expect(created.agents).toHaveLength(1);
    });
  });

  describe("at most one live ProjectPlaybooksManager per project", () => {
    it("holds when a restart, a replacement and opens run at the same time", async () => {
      const { runtime, created, live, state, failSend, archivedAt } = await setup({ shop: true });
      await runtime.openProjectPlaybooksManager("ws-shop");
      failSend.on = true;
      state["agent-1"] = { status: "idle", used: 400_000 };
      await Promise.all([runtime.onTurnEnded("agent-1", "completed"), runtime.restartProjectPlaybooksManager("ws-shop"), runtime.openProjectPlaybooksManager("ws-shop"), runtime.openProjectPlaybooksManager("ws-shop")]);
      expect(live.max).toBe(1);
      expect(Object.values(archivedAt).filter((value) => value === null)).toHaveLength(1);
      expect(created.workspaces).toHaveLength(1);
    });

    it("does not replace an agent twice for two concurrent triggers", async () => {
      const { runtime, created, state, failSend, live } = await setup({ shop: true });
      await runtime.openProjectPlaybooksManager("ws-shop");
      failSend.on = true;
      state["agent-1"] = { status: "idle", used: 400_000 };
      await Promise.all([runtime.onTurnEnded("agent-1", "completed"), runtime.onTurnEnded("agent-1", "completed")]);
      expect(created.agents).toHaveLength(2);
      expect(live.max).toBe(1);
    });

    it("keeps a replacement that was cut short from leaving two: a duplicate found at the next launch is archived", async () => {
      const { runtime, created, labels, archivedAt } = await setup({ shop: true });
      await runtime.openProjectPlaybooksManager("ws-shop");
      labels["ghost"] = { [PROJECT_PLAYBOOKS_MANAGER_LABEL]: "true", "playbooks/project": "shop" };
      archivedAt["ghost"] = null;
      await runtime.restartProjectPlaybooksManager("ws-shop");
      expect(archivedAt["ghost"]).toBeTruthy();
      expect(created.agents).toHaveLength(2);
      expect(Object.values(archivedAt).filter((value) => value === null)).toHaveLength(1);
    });

    it("cleans up duplicates at startup: keeps the one the record names, archives the others", async () => {
      const dir = await tempDir("project_manager-dup-");
      const root = path.join(dir, "shop");
      await write(root, `${PLAYBOOKS}/project_manager/instructions.md`, "Rules.\n");
      const store = new RunStore(path.join(dir, "data", "runs"));
      await store.init();
      await write(dir, "data/project_manager.json", JSON.stringify({ shop: { workspaceId: "side-shop", agentId: "agent-2" } }));
      const archived: string[] = [];
      const agents = ["agent-1", "agent-2", "agent-3"].map((id) => ({ agent: { id, labels: { [PROJECT_PLAYBOOKS_MANAGER_LABEL]: "true", "playbooks/project": "shop" }, archivedAt: null, createdAt: `2026-01-01T00:00:0${id.slice(-1)}Z` } }));
      const paseo = { agents: { ref: (id: string) => ({ archive: async () => void archived.push(id), refresh: async () => null }), list: async () => ({ entries: agents }) }, workspaces: { ref: () => ({}) } };
      const runtime = new Runtime(store, {});
      runtimes.push(runtime);
      await runtime.attach(paseo as never);
      await vi.waitFor(() => expect(archived.sort()).toEqual(["agent-1", "agent-3"]));
    });
  });

  it("is told at the end of a turn about open gates waiting for a human, once per gate", async () => {
    const { runtime, store, sent } = await setup({ shop: true });
    await runtime.openProjectPlaybooksManager("ws-shop");
    await runtime.onTurnEnded("agent-1", "completed");
    expect(sent).toEqual([]);
    const gate = (id: string) => ({ id, stepId: "review", status: "pending" }) as never;
    await store.create({ id: "run_a", projectId: "shop", status: "waiting_gate", createdAt: "2026-01-01T00:00:00Z", steps: {}, after: {}, gates: [gate("g1")] } as never);
    await runtime.onTurnEnded("agent-1", "completed");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain("run_a · review (gate g1)");
    await runtime.onTurnEnded("agent-1", "completed");
    expect(sent).toHaveLength(1);
    await store.create({ id: "run_b", projectId: "shop", status: "waiting_gate", createdAt: "2026-01-01T00:00:00Z", steps: {}, after: {}, gates: [gate("g2")] } as never);
    await runtime.onTurnEnded("agent-1", "completed");
    expect(sent).toHaveLength(2);
    expect(sent[1]?.text).toContain("run_b");
    expect(sent[1]?.text).not.toContain("run_a");
  });

  it("holds a subagent's finish notice while the ProjectPlaybooksManager is busy and sends it when it is idle", async () => {
    const { runtime, sent, state } = await setup({ shop: true });
    await runtime.openProjectPlaybooksManager("ws-shop");
    state["agent-1"] = { status: "running", used: 0 };
    await runtime.onTurnEnded("sub-1abcdef", "completed", "agent-1");
    expect(sent).toEqual([]);
    state["agent-1"] = { status: "idle", used: 0 };
    await runtime.onTurnEnded("agent-1", "completed");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("sub-1abc");
    await runtime.onTurnEnded("sub-2xyzabc", "completed", "agent-1");
    expect(sent).toHaveLength(2);
  });

  describe("event notices", () => {
    const eventSetup = async () => {
      const made = await setup({ shop: true }, { debounceMs: 0 });
      made.runtime.bus.register({ type: "t.ping", description: "", payload: z.object({ n: z.number() }), line: (event) => `- t.ping ${event.payload.n}` });
      await made.runtime.openProjectPlaybooksManager("ws-shop");
      await made.runtime.bus.subscribe("agent-1", { kind: "agent", target: "agent-1" }, ["t.ping"]);
      const pings = () => made.sent.filter((message) => message.text.includes("t.ping"));
      return { ...made, pings };
    };

    it("keep being delivered after the ProjectPlaybooksManager's turns end", async () => {
      const { runtime, pings } = await eventSetup();
      await runtime.bus.emit("t.ping", { n: 1 }, { source: "test" });
      await runtime.bus.flush();
      expect(pings()).toHaveLength(1);
      await runtime.onTurnEnded("agent-1", "completed");
      await runtime.bus.emit("t.ping", { n: 2 }, { source: "test" });
      await runtime.bus.flush();
      expect(pings()).toHaveLength(2);
    });

    it("wait while the ProjectPlaybooksManager is in a turn and go out when it ends", async () => {
      const { runtime, pings, state } = await eventSetup();
      runtime.onTurnStarted("agent-1");
      state["agent-1"] = { status: "running", used: 0 };
      await runtime.bus.emit("t.ping", { n: 1 }, { source: "test" });
      await runtime.bus.flush();
      expect(pings()).toHaveLength(0);
      state["agent-1"] = { status: "idle", used: 0 };
      await runtime.onTurnEnded("agent-1", "completed");
      expect(pings()).toHaveLength(1);
    });
  });
});


describe("needYou", () => {
  it("counts the gates of the project's open runs that wait for a human", async () => {
    const { runtime, store } = await setup({ shop: true });
    const gate = (status: string, decider: unknown = { by: "human" }, escalated: unknown = null) => ({ status, decider, escalated });
    const run = (projectId: string, gates: unknown[], over: Record<string, unknown> = {}) => ({ projectId, status: "running", archivedAt: null, gates, ...over });
    vi.spyOn(store, "list").mockReturnValue([
      run("shop", [gate("pending"), gate("approved"), gate("pending", { by: "role", role: "r" }, null)]),
      run("shop", [gate("pending")], { archivedAt: "2026-01-01" }),
      run("blog", [gate("pending")]),
    ] as never);
    const [shop] = await runtime.projectManagerProjects([{ projectId: "shop", workspaceId: "ws-shop" }]);
    expect(shop).toMatchObject({ activeRuns: 1, needYou: 1 });
  });
});

describe("the example ProjectPlaybooksManager", () => {
  it("is valid", async () => {
    const examples = path.resolve(__dirname, "..", "examples");
    expect(await loadProjectPlaybooksManager(examples)).toMatchObject({ configured: true, errors: [], config: { mode: "plan" } });
  });
});

describe("this repository's own ProjectPlaybooksManager", () => {
  it("loads without errors", async () => {
    const repo = path.resolve(__dirname, "..");
    const load = await loadProjectPlaybooksManager(repo);
    expect(load).toMatchObject({ configured: true, errors: [], config: { model: "claude-sonnet-5-5", watch: DEFAULT_PROJECT_PLAYBOOKS_MANAGER_WATCH } });
    expect(load.instructions).toContain("extend-playbook-format");
  });
});
