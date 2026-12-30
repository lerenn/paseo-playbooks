import type { getPaseoClient, PluginHostSummary } from "@getpaseo/plugin/client";
import { type Attempt, isAgentlessAttempt } from "../shared/types";
import { PROJECT_PLAYBOOKS_MANAGER_LABEL } from "../shared/project_manager";

export function selectedOnline(hosts: readonly PluginHostSummary[], selected: readonly string[]) {
  return hosts.filter(h => h.status === "online" && selected.includes(h.serverId));
}

export function agentTarget(hosts: readonly PluginHostSummary[], serverId: string, agentId: string) {
  return selectedOnline(hosts, [serverId]).length ? { serverId, agentId } : null;
}

/** What `navigation.openAgent` opens; without a `serverId`, an agent of the current host. */
export type AgentLink = { agentId: string; serverId?: string };

/** The agent a press on an attempt opens, on the host it runs on; null when there is none, or when the app is not connected to that host. */
export function attemptTarget(hosts: readonly PluginHostSummary[], attempt: Pick<Attempt, "agentId" | "host">): AgentLink | null {
  if (isAgentlessAttempt(attempt.agentId)) return null;
  return attempt.host ? agentTarget(hosts, attempt.host.serverId, attempt.agentId) : { agentId: attempt.agentId };
}

export function hostName(hosts: readonly PluginHostSummary[], serverId: string): string {
  return hosts.find((host) => host.serverId === serverId)?.label || serverId;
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
