import { expect, it, vi } from "vitest";
import { leanRun } from "../shared/lean";
import { agentTarget, attemptTarget, hostName, playbookAgents, selectedOnline } from "./host-activity";

const hosts = [
  { serverId: "a", status: "online", label: "home" },
  { serverId: "b", status: "online", label: "home" },
  { serverId: "c", status: "offline", label: "remote" },
] as const;

it("queries only explicit online selections and never substitutes another host", () => {
  expect(selectedOnline(hosts, [])).toEqual([]);
  expect(selectedOnline(hosts, ["a"])).toEqual([hosts[0]]);
  expect(selectedOnline(hosts, ["a", "c", "b"])).toEqual(hosts.slice(0, 2));
  expect(agentTarget(hosts, "c", "same")).toBeNull();
  expect(agentTarget(hosts, "removed", "same")).toBeNull();
});

it("opens a step's agent on its own host, and nothing when that host is not connected", () => {
  const cwd = "/repo";
  expect(attemptTarget(hosts, { agentId: "x" })).toEqual({ agentId: "x" });
  expect(attemptTarget(hosts, { agentId: "x", host: { serverId: "b", cwd } })).toEqual({ serverId: "b", agentId: "x" });
  expect(attemptTarget(hosts, { agentId: "x", host: { serverId: "c", cwd } })).toBeNull();
  expect(attemptTarget(hosts, { agentId: "x", host: { serverId: "unknown", cwd } })).toBeNull();
  expect(attemptTarget([], { agentId: "x" })).toEqual({ agentId: "x" });
  // Attempts with no agent behind them have nothing to open.
  expect(attemptTarget(hosts, { agentId: "unstarted:run_x:work:1", host: { serverId: "b", cwd } })).toBeNull();
  expect(attemptTarget(hosts, { agentId: "script:run_x:work:1" })).toBeNull();
});

it("names a host by its label, or its id when the app does not know it", () => {
  expect(hostName(hosts, "c")).toBe("remote");
  expect(hostName(hosts, "unknown")).toBe("unknown");
});

it("reads the host from the listed run", () => {
  const host = { serverId: "b", cwd: "/repo" };
  const attempt = { n: 1, agentId: "x", host, inputs: {}, report: null, prompt: "long", lastMessage: null };
  const run = { history: [], playbook: { roles: {}, steps: [] }, steps: { work: { attempts: [attempt, { ...attempt, n: 2 }] } } };
  expect(leanRun(run as never).steps.work!.attempts.map((a) => attemptTarget(hosts, a))).toEqual([{ serverId: "b", agentId: "x" }, { serverId: "b", agentId: "x" }]);
});

it("keeps identical run and agent IDs separate and routes to the source host", async () => {
  const agent = { id: "same", labels: { "playbooks/run": "run_1" }, status: "idle", updatedAt: "2026-01-01" };
  const list = vi.fn().mockResolvedValue({ entries: [{ agent }], pageInfo: {} });
  const rows = (await Promise.all(["a", "b"].map(id => playbookAgents(id, { list }, new AbortController().signal)))).flat();
  expect(new Set(rows.map(r => r.key)).size).toBe(2);
  expect(rows.map(r => agentTarget(hosts, r.serverId, r.agentId))).toEqual([
    { serverId: "a", agentId: "same" }, { serverId: "b", agentId: "same" },
  ]);
});

it("follows pages, skips unrelated agents and includes both manager labels", async () => {
  const list = vi.fn()
    .mockResolvedValueOnce({ entries: [{ agent: { title: "Playbook Manager" } }], pageInfo: { nextCursor: "more" } })
    .mockResolvedValueOnce({ entries: ["playbooks/manager", "playbooks/project_manager"].map(id => ({ agent: { id, labels: { [id]: "true" } } })), pageInfo: {} });
  const rows = await playbookAgents("a", { list }, new AbortController().signal);
  expect(rows.map(r => r.agentId)).toEqual(["playbooks/manager", "playbooks/project_manager"]);
  expect(list.mock.calls[1][0]).toMatchObject({ page: { cursor: "more" }, filter: { includeArchived: false }, includeBackground: true });
});
