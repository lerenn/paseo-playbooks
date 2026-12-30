import { type Attempt, type Gate, isAgentlessAttempt, type Run, type StepHost } from "../shared/types";

/**
 * Which agent: each daemon chooses its own ids, so an id alone does not tell. An agent of the plugin's own daemon is its plain id, one of
 * a step or a gate with a `host` is `serverId/id` (such an id has no `/`). Whatever is kept, looked up or compared per agent uses this;
 * the plain id is only for the API of the agent's daemon, for texts, and in the run, where `host` stands beside it.
 */
export type AgentKey = string;

export const agentKey = (agentId: string, serverId?: string): AgentKey => (serverId === undefined ? agentId : `${serverId}/${agentId}`);

/** The agent of an attempt. An attempt that no agent works on is on no daemon. */
export const attemptAgent = ({ agentId, host }: Pick<Attempt, "agentId" | "host">): AgentKey => agentKey(agentId, isAgentlessAttempt(agentId) ? undefined : host?.serverId);

/** The role decider of a gate; null while it has none. */
export const deciderAgent = ({ deciderAgentId, remoteDecider }: Pick<Gate, "deciderAgentId" | "remoteDecider">): AgentKey | null => (deciderAgentId === null ? null : agentKey(deciderAgentId, remoteDecider?.host.serverId));

/** An agent of a step or a gate with a `host`. */
export interface HostedAgent { agentId: string; host: StepHost }

export const hostedKey = ({ agentId, host }: HostedAgent): AgentKey => agentKey(agentId, host.serverId);

/** The agents of a run that have a `host`, those replaced within an attempt too. */
export function hostedAgentsOf(run: Run): HostedAgent[] {
  return [
    ...Object.values(run.steps).flatMap((state) => state.attempts.flatMap(({ agentId, agents, host }) => (host
      ? [...new Set([agentId, ...agents.map((agent) => agent.agentId)])].filter((id) => !isAgentlessAttempt(id)).map((id) => ({ agentId: id, host })) : []))),
    ...run.gates.flatMap(({ deciderAgentId, remoteDecider }) => (deciderAgentId && remoteDecider ? [{ agentId: deciderAgentId, host: remoteDecider.host }] : [])),
  ];
}

/** Whether a step or a gate of this run has, or had, an agent of the plugin's own daemon with this id. */
export function hasAgentHere(run: Run, agentId: string): boolean {
  return Object.values(run.steps).some((state) => state.attempts.some((attempt) => !attempt.host && (attempt.agentId === agentId || attempt.agents.some((agent) => agent.agentId === agentId))))
    || run.gates.some((gate) => !gate.remoteDecider && gate.deciderAgentId === agentId);
}
