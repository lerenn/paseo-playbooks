import type { getPaseoClient, PluginHostSummary } from "@getpaseo/plugin/client";
import { PROJECT_PLAYBOOKS_MANAGER_LABEL } from "../shared/project_manager";

export function selectedOnline(hosts: readonly PluginHostSummary[], selected: readonly string[]) {
  return hosts.filter(h => h.status === "online" && selected.includes(h.serverId));
}

export function agentTarget(hosts: readonly PluginHostSummary[], serverId: string, agentId: string) {
  return selectedOnline(hosts, [serverId]).length ? { serverId, agentId } : null;
}

type Agents = ReturnType<typeof getPaseoClient>["agents"];
export async function playbookAgents(serverId: string, agents: Pick<Agents, "list">, signal: AbortSignal) {
  const rows = new Map<string, { key: string; serverId: string; agentId: string; title: string; status: string; updatedAt: string }>();
  let cursor: string | undefined;
  do {
    if (signal.aborted) break;
    const page = await agents.list({
      includeBackground: true, filter: { includeArchived: false },
      page: { limit: 100, ...(cursor ? { cursor } : {}) },
    });
    for (const { agent } of page.entries) {
      const labels = agent.labels;
      if (!labels?.["playbooks/run"] && labels?.["playbooks/manager"] !== "true" && labels?.[PROJECT_PLAYBOOKS_MANAGER_LABEL] !== "true") continue;
      const key = JSON.stringify([serverId, agent.id]);
      rows.set(key, { key, serverId, agentId: agent.id, title: agent.title || agent.id, status: agent.status, updatedAt: agent.updatedAt });
    }
    cursor = page.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return [...rows.values()];
}
