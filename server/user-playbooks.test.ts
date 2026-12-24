import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { loadPlaybooks, hasPlaybooks, projectFolderNameOf } from "./loader";
import { chooseDefinition, resolveForNewRun } from "./fresh";
import { validateTool } from "./tools";
import { Runtime } from "./runtime";
import { RunStore } from "./store";
import { pluginDataDir } from "./data-dir";

const exec = promisify(execFile);
const INITIAL_HOME = process.env.PASEO_HOME;
const temps: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  process.env.PASEO_HOME = INITIAL_HOME;
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  for (const dir of temps.splice(0)) {
    await exec("chmod", ["-R", "u+rwx", dir]).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

async function tmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

async function writeFileAt(root: string, rel: string, body: string): Promise<void> {
  const file = path.join(root, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body);
}

const GATE_PLAYBOOK = (title: string) => `title: ${title}\nsteps:\n  - id: approve\n    gate: { question: Ready? }\n`;
const ROLE_PLAYBOOK = (title: string) => `title: ${title}\nsteps:\n  - id: work\n    role: { name: implementer }\n`;
const ROLE = "title: Implementer\nreadonly: false\n";

/** A workspace with a .paseo/plugins/playbooks repository folder. */
async function workspace(files: Record<string, string> = {}): Promise<string> {
  const dir = await tmp("user-pb-ws-");
  const root = path.join(dir, ".paseo/plugins/playbooks");
  await mkdir(root, { recursive: true });
  for (const [rel, body] of Object.entries(files)) await writeFileAt(root, rel, body);
  return dir;
}

/** A user playbooks directory under a fresh PASEO_HOME, with one project folder. */
async function userHome(files: Record<string, string>): Promise<{ home: string; root: string }> {
  const home = await tmp("user-pb-home-");
  process.env.PASEO_HOME = home;
  const root = path.join(home, "plugins", "playbooks");
  await mkdir(root, { recursive: true });
  for (const [rel, body] of Object.entries(files)) await writeFileAt(root, rel, body);
  return { home, root };
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always", ...args], { cwd })).stdout.trim();
}

/** A checkout with committed playbooks, pushed to a bare origin/main. */
async function repoWithOrigin(files: Record<string, string>): Promise<{ dir: string; origin: string }> {
  const base = await tmp("user-pb-git-");
  const origin = path.join(base, "origin.git");
  const dir = path.join(base, "ws");
  await mkdir(origin);
  await git(origin, "init", "-q", "--bare");
  await git(base, "clone", "-q", origin, dir);
  for (const [rel, body] of Object.entries(files)) await writeFileAt(dir, rel, body);
  await git(dir, "add", "-A");
  await git(dir, "commit", "-qm", "init");
  await git(dir, "branch", "-M", "main");
  await git(dir, "push", "-q", "origin", "main");
  await git(dir, "remote", "set-head", "origin", "main").catch(() => undefined);
  return { dir, origin };
}

function fakePaseo(workspace: Record<string, unknown>) {
  const ref = (id: string) => ({
    refresh: async () => (id === workspace.id ? workspace : null),
    send: async () => undefined,
    archive: async () => undefined,
    reload: async () => undefined,
    timeline: { refetch: async () => ({ entries: [] }) },
  });
  return {
    agents: { ref, list: async () => ({ entries: [] }) },
    workspaces: { ref: (id: string) => ({ ...ref(id), ...workspace, refresh: async () => (id === workspace.id ? workspace : null) }), list: async () => ({ entries: [workspace], pageInfo: { nextCursor: null } }) },
    projects: { list: async () => ({ projects: [] }) },
    providers: { listModels: async () => ({ models: [] }) },
  };
}

async function attachRuntime(paseo: unknown): Promise<{ runtime: Runtime; store: RunStore }> {
  const dir = await tmp("user-pb-data-");
  const store = new RunStore(path.join(dir, "runs"));
  await store.init();
  const runtime = new Runtime(store);
  runtimes.push(runtime);
  await runtime.attach(paseo as never);
  return { runtime, store };
}

describe("user playbooks directory", () => {
  it("discovers <project>/<id>.yaml with its own roles and reports the user source", async () => {
    const ws = await workspace({ "base.yaml": GATE_PLAYBOOK("Base") });
    await userHome({
      "alpha/custom.yaml": ROLE_PLAYBOOK("Custom"),
      "alpha/roles/implementer/role.yaml": ROLE,
      "alpha/roles/implementer/instructions.md": "Do local work.",
    });
    const loaded = await loadPlaybooks(ws, { projectId: "proj-1", projectName: "alpha" });
    const custom = loaded.entries.find((entry) => entry.id === "custom")!;
    expect(custom.repo).toBe("user");
    expect(custom.errors).toEqual([]);
    expect(custom.file.replace(/\\/g, "/")).toBe(path.join(process.env.PASEO_HOME!, "plugins", "playbooks", "alpha", "custom.yaml").replace(/\\/g, "/"));
    expect(custom.playbook!.title).toBe("Custom");
    expect(custom.playbook!.roles.implementer!.instructions).toBe("Do local work.");
    expect(loaded.entries.find((entry) => entry.id === "base")!.repo).toBe("default");
    expect(await hasPlaybooks(ws, { projectId: "proj-1", projectName: "alpha" })).toBe(true);
  });

  it("hasPlaybooks finds a user-only playbook and ignores other projects", async () => {
    const ws = await workspace();
    await userHome({ "alpha/only.yaml": GATE_PLAYBOOK("Only user") });
    expect(await hasPlaybooks(ws, { projectId: "proj-1", projectName: "alpha" })).toBe(true);
    expect(await hasPlaybooks(ws, { projectId: "proj-1", projectName: "beta" })).toBe(false);
    expect(await hasPlaybooks(ws, { projectId: "proj-1" })).toBe(false);
  });

  it("scopes by project name, accepts the project id, and prefers the project name when both exist", async () => {
    const ws = await workspace();
    await userHome({
      "alpha/a.yaml": GATE_PLAYBOOK("Alpha"),
      "beta/b.yaml": GATE_PLAYBOOK("Beta"),
      "proj-99/p.yaml": GATE_PLAYBOOK("By id"),
      "proj-1/from-id.yaml": GATE_PLAYBOOK("ById but shadowed"),
    });
    const byName = await loadPlaybooks(ws, { projectId: "proj-1", projectName: "alpha" });
    expect(byName.entries.map((entry) => entry.id)).toEqual(["a"]);
    const byOther = await loadPlaybooks(ws, { projectId: "proj-1", projectName: "beta" });
    expect(byOther.entries.map((entry) => entry.id)).toEqual(["b"]);
    const byId = await loadPlaybooks(ws, { projectId: "proj-99" });
    expect(byId.entries.map((entry) => entry.id)).toEqual(["p"]);
    const unknown = await loadPlaybooks(ws, { projectId: "missing", projectName: "missing" });
    expect(unknown.entries).toEqual([]);
    // The matching project name is read; the project id folder is only the fallback.
    expect(byName.entries.map((entry) => entry.id)).not.toContain("from-id");
  });

  it("overrides the repository definition with the same id, reports the override, and keeps other definitions", async () => {
    const ws = await workspace({ "deploy.yaml": GATE_PLAYBOOK("Repo deploy"), "keep.yaml": GATE_PLAYBOOK("Keep") });
    await userHome({
      "alpha/deploy.yaml": GATE_PLAYBOOK("Local deploy"),
      "alpha/extra.yaml": GATE_PLAYBOOK("Extra"),
    });
    const loaded = await loadPlaybooks(ws, { projectId: "proj-1", projectName: "alpha" });
    const deploys = loaded.entries.filter((entry) => entry.id === "deploy");
    expect(deploys).toHaveLength(1);
    expect(deploys[0]).toMatchObject({ repo: "user", overrides: "default" });
    expect(deploys[0]!.playbook!.title).toBe("Local deploy");
    expect(loaded.entries.find((entry) => entry.id === "keep")!.playbook!.title).toBe("Keep");
    expect(loaded.entries.find((entry) => entry.id === "extra")!.repo).toBe("user");
    expect(loaded.diagnostics.join("\n")).toMatch(/user playbook "deploy".*overrides default:deploy/);
    const resolved = await resolveForNewRun(ws, loaded);
    expect(resolved.find((item) => item.entry.id === "deploy")).toMatchObject({ source: "user" });
  });

  it("gives an isolated run the user override and reports source user in its definition", async () => {
    const iso = "title: Repo iso\nisolation: worktree\nsteps:\n  - id: work\n    role: { name: implementer }\n";
    const ws = await workspace({ "iso.yaml": iso, "roles/implementer/role.yaml": ROLE, "roles/implementer/instructions.md": "Repo work." });
    await userHome({
      "alpha/iso.yaml": iso.replace("Repo iso", "Local iso"),
      "alpha/roles/implementer/role.yaml": ROLE,
      "alpha/roles/implementer/instructions.md": "Local work.",
    });
    const loaded = await loadPlaybooks(ws, { projectId: "proj-1", projectName: "alpha" });
    const chosen = await chooseDefinition({
      projectId: "proj-1", projectName: "alpha", playbook: loaded.entries.find((entry) => entry.id === "iso")!.playbook!,
      worktreeDir: ws, baseRef: "origin/main", baseSha: "abc", fetchError: null,
    });
    expect(chosen.playbook.title).toBe("Local iso");
    expect(chosen.definition).toMatchObject({ source: "user", ref: null, sha: null, warning: null });
  });

  it("reads the user directory in non-manager sessions (loadPlaybooks on the agent cwd) and listPlaybooksForAgent", async () => {
    const ws = await workspace({ "deploy.yaml": GATE_PLAYBOOK("Repo deploy") });
    await userHome({ "alpha/deploy.yaml": GATE_PLAYBOOK("Local deploy"), "alpha/only.yaml": GATE_PLAYBOOK("Only user") });
    const project = { id: "ws", projectId: "proj-1", projectDisplayName: "alpha", projectRootPath: ws, workspaceDirectory: ws };
    const { runtime } = await attachRuntime(fakePaseo(project));
    const loaded = await runtime.listPlaybooksForAgent({ id: "caller", workspaceId: "ws", cwd: ws });
    expect(loaded.entries.find((entry) => entry.id === "deploy")!.playbook!.title).toBe("Local deploy");
    expect(loaded.entries.find((entry) => entry.id === "deploy")!.repo).toBe("user");
    expect(loaded.entries.find((entry) => entry.id === "only")!.repo).toBe("user");
    expect(projectFolderNameOf(project)).toBe("alpha");
    expect(projectFolderNameOf({ projectRootPath: path.join("/repos", "agent-nexus") })).toBe("agent-nexus");
  });

  it("reads the user directory on the Project Playbooks Manager path (verified origin default branch)", async () => {
    const { dir } = await repoWithOrigin({ ".paseo/plugins/playbooks/deploy.yaml": GATE_PLAYBOOK("Repo deploy"), ".paseo/plugins/playbooks/base.yaml": GATE_PLAYBOOK("Base") });
    await userHome({
      "alpha/deploy.yaml": GATE_PLAYBOOK("Local deploy"),
      "alpha/manager-only.yaml": GATE_PLAYBOOK("Manager only"),
    });
    const data = await tmp("user-pb-store-");
    const store = new RunStore(path.join(data, "runs"));
    await store.init();
    const runtime = new Runtime(store);
    runtimes.push(runtime);
    const verified = await (runtime as unknown as {
      verifiedProjectPlaybooks: (projectId: string, root: string, projectName?: string) => Promise<{ entries: Awaited<ReturnType<typeof loadPlaybooks>>["entries"] }>;
    }).verifiedProjectPlaybooks("proj-1", dir, "alpha");
    const deploy = verified.entries.find((entry) => entry.id === "deploy")!;
    expect(deploy.repo).toBe("user");
    expect(deploy.overrides).toBe("default");
    expect(deploy.playbook!.title).toBe("Local deploy");
    expect(verified.entries.find((entry) => entry.id === "manager-only")!.repo).toBe("user");
    expect(verified.entries.find((entry) => entry.id === "base")!.playbook!.title).toBe("Base");
  });

  it("reports source user (and overrides) from validate_playbooks on both workspace and verified-project paths", async () => {
    const ws = await workspace({ "deploy.yaml": GATE_PLAYBOOK("Repo deploy"), "base.yaml": GATE_PLAYBOOK("Base") });
    await userHome({ "alpha/deploy.yaml": GATE_PLAYBOOK("Local deploy"), "alpha/only.yaml": GATE_PLAYBOOK("Only user") });
    const workspaceRuntime = { projectContextOf: async () => ({ projectId: "proj-1", projectName: "alpha" }) } as unknown as Runtime;
    const agent = { id: "caller", workspaceId: "ws", cwd: ws };
    const execute = (runtime: Runtime, input: Record<string, unknown>) => (validateTool(runtime).execute as (input: unknown, context: unknown) => Promise<{ isError?: boolean; structuredContent?: { results?: Array<Record<string, unknown>> } }>)(input, { agent });
    const workspaceResult = await execute(workspaceRuntime, { view: "compact" });
    expect(workspaceResult.isError).not.toBe(true);
    const workspaceResults = workspaceResult.structuredContent!.results!;
    const workspaceDeploy = workspaceResults.find((result) => result.id === "deploy")!;
    expect(workspaceDeploy).toMatchObject({ source: "user", overrides: "default", valid: true });
    expect(workspaceResults.find((result) => result.id === "only")!.source).toBe("user");
    expect(workspaceResults.find((result) => result.id === "base")!.source).toBe("workspace");

    const loaded = await loadPlaybooks(ws, { projectId: "proj-1", projectName: "alpha" });
    const managerRuntime = {
      verifiedTarget: async () => ({ entries: loaded.entries, ref: "origin/main", sha: "abc" }),
    } as unknown as Runtime;
    const managerResult = await execute(managerRuntime, { projectId: "proj-1", view: "compact" });
    const managerResults = managerResult.structuredContent!.results!;
    expect(managerResults.find((result) => result.id === "deploy")).toMatchObject({ source: "user", overrides: "default", valid: true });
    expect(managerResults.find((result) => result.id === "base")!.source).toBe("origin");
  });

  it("can be disabled or pointed at another directory through config.yaml", async () => {
    const ws = await workspace();
    const { home } = await userHome({ "alpha/only.yaml": GATE_PLAYBOOK("Only user") });
    const configFile = path.join(pluginDataDir(), "config.yaml");
    await mkdir(path.dirname(configFile), { recursive: true });
    await writeFile(configFile, "user_playbooks:\n  enabled: false\n");
    expect((await loadPlaybooks(ws, { projectId: "proj-1", projectName: "alpha" })).entries).toEqual([]);

    const custom = await tmp("user-pb-custom-");
    await writeFileAt(custom, "alpha/custom.yaml", GATE_PLAYBOOK("Custom dir"));
    await writeFile(configFile, `user_playbooks:\n  enabled: true\n  dir: ${custom.replace(/\\/g, "/")}\n`);
    process.env.PASEO_HOME = home;
    const loaded = await loadPlaybooks(ws, { projectId: "proj-1", projectName: "alpha" });
    expect(loaded.entries.map((entry) => entry.id)).toEqual(["custom"]);
  });
});
