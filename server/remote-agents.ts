import type { PluginHandlerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];

/** The labels Paseo keeps an agent's parent in: its snapshot has no other field for it. */
const PARENT_LABEL = "paseo.parent-agent-id";
const PARENT_SERVER_LABEL = "paseo.parent-server-id";

/** How far below a step agent a subagent may be, as for the agents of the plugin's own daemon. */
const MAX_DEPTH = 10;
const PAGE_SIZE = 200;
/** A list longer than this many pages is cut: the read stays bounded on a busy host. */
const MAX_PAGES = 5;

export interface RemoteAgentEntry {
  id: string;
  archivedAt?: string | null;
  labels?: Record<string, string>;
  status?: string;
  pendingPermissions?: unknown[];
}

/** The agents of a host that match `filter`, over at most `MAX_PAGES` pages. */
export async function listRemoteAgents(api: PaseoApi, filter: { labels?: Record<string, string>; projectKeys?: string[] }): Promise<RemoteAgentEntry[]> {
  const found: RemoteAgentEntry[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const listed = await api.agents.list({ filter, includeBackground: true, page: { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) } });
    found.push(...listed.entries.map((entry) => entry.agent as RemoteAgentEntry));
    cursor = listed.pageInfo?.nextCursor ?? undefined;
    if (!cursor) break;
  }
  return found;
}

/** The agents that carry exactly these labels and that no other agent started. The host's own filter is not relied on. */
export function labelled(entries: RemoteAgentEntry[], wanted: Record<string, string>): RemoteAgentEntry[] {
  return entries.filter(({ archivedAt, labels }) => !archivedAt && labels?.[PARENT_LABEL] === undefined && Object.entries(wanted).every(([key, value]) => labels?.[key] === value));
}

/** The agents that work for `rootId` on the host `serverId`, directly or through another agent. */
export function subagentsOf(entries: RemoteAgentEntry[], rootId: string, serverId: string): RemoteAgentEntry[] {
  const parents = new Map(entries.map(({ id, labels }) => {
    const server = labels?.[PARENT_SERVER_LABEL];
    // A parent on another host is not the agent that has this id here.
    return [id, server === undefined || server === serverId ? labels?.[PARENT_LABEL] : undefined];
  }));
  return entries.filter(({ id, archivedAt }) => {
    if (archivedAt || id === rootId) return false;
    let current = parents.get(id);
    for (let depth = 1; current && depth < MAX_DEPTH; depth++) {
      if (current === rootId) return true;
      current = parents.get(current);
    }
    return false;
  });
}
