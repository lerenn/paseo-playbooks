import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as engine from "./engine";
import { loadPlaybooks } from "./loader";
import { Runtime } from "./runtime";
import { RunStore } from "./store";
import { managerTools, runTools } from "./tools";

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
