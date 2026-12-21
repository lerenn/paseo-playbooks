import { createHash } from "node:crypto";

// A complete inventory includes other consumers of the checkout and its storage,
// even when those consumers are outside the visible workspace or daemon.
export const activity = [
  "turns", "children", "otherRuns", "afterTasks", "launches", "scripts", "daemonWriters",
  "terminals", "services", "streams", "permissions", "questions", "messages", "setup", "other",
] as const;
export const guarantees = [
  "consistentSnapshot", "completeInventory", "isolatedTree", "retainedStorage", "durableTranscript",
  "exactSessionRestore", "durableReceipts", "admissionBarrier", "writerFence", "exclusiveRoute", "cycleValid", "conditionalClose",
  "coldHistory", "watchContinuity", "gateway", "provider", "settledTurns",
] as const;

export interface Host {
  server: string;
  version: 1;
  validUntil: number;
  workspaceGeneration: number;
  consumerGeneration: number;
  watches: string;
  eventSequence: number;
  retired: boolean;
  admissionTerm: number;
  /** Optional provider attestation. Classification stays with the storage authority. */
  retention?: {
    checkpointId: string;
    essential: "retained" | "unknown";
    policy: "retain-all" | "verified-rebuildable-only";
  };
  agentId: string;
  restoredSessionId?: string;
  restoredAgentId?: string;
  approval?: { reference: string; validUntil: number };
  ownerId: string;
  ownerGeneration: number;
  routeGeneration: number;
  routeId: string;
  cycleId: string;
  barrierId: string;
  providerTerm: number;
  /** Monotonic across *all* changes to this cut, including revocations and new activity. */
  snapshotRevision: number;
  lastActivity: number;
  /** Opaque retained identities. Never provider credentials or transcript contents. */
  sessionId: string;
  tree: string;
  checkpointId: string;
  activity: Partial<Record<typeof activity[number], "idle" | "active" | "unknown">>;
  guarantees: Partial<Record<typeof guarantees[number], boolean>>;
  externalManager?: boolean;
  /** Current logical admission, independent of physical capacity. */
  admission?: Partial<Record<"authorized" | "dependencies" | "quota" | "slots", boolean>>;
}

export interface Subject {
  kind: "run" | "conversation";
  id: string;
  projectId: string;
  workspaceId: string;
  owner: string;
  sequence: number;
  binding: string;
  conversationAgent?: string;
  gates: { id: string; decision: string | null }[];
  since: number;
  due: number;
  waiting: boolean;
  veto: string[];
  holds: string[];
  action: string | null;
}

export function conversation(input: Pick<Subject, "id" | "projectId" | "workspaceId" | "owner" | "sequence"> & {
  agent: string;
  state: "idle" | "collected" | "stopped" | "message" | "busy" | "archived" | "unknown" | "safety-stop";
  messageId?: string;
}): Subject {
  const { id, projectId, workspaceId, owner, sequence, state, agent, messageId } = input;
  const waiting = ["idle", "collected", "stopped"].includes(state) && messageId === undefined;
  const action = state === "message" && identifier(messageId) ? digest([messageId]) : null;
  return {
    kind: "conversation", id, projectId, workspaceId, owner, sequence, conversationAgent: agent, binding: digest(agent), gates: [],
    since: 0, due: Infinity, waiting, action, holds: action ? [] : ["no user turn"],
    veto: identifier(agent) && (waiting || action) ? [] : ["conversation not resumable"],
  };
}

export interface Snapshot {
  consumer: Subject;
  host?: Host;
}

export function digest(fields: unknown): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export const identifier = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const counter = (v: number | undefined): v is number => v !== undefined && Number.isSafeInteger(v) && v >= 0;
const grace = 10 * 60_000;

/** Reasons contain categories only. No prompts, answers, paths or provider handles. */
export function assess({ consumer, host }: Snapshot, now: number) {
  const veto = [...consumer.veto];
  const holds = [...consumer.holds];
  const { sequence, owner, action, waiting, since } = consumer;
  if (host?.version !== 1 || !counter(host.validUntil) || host.validUntil <= now) veto.push("unsupported or expired host");
  if (consumer.kind === "run" && host?.externalManager !== true) veto.push("manager in workspace or unknown");
  if (consumer.kind === "conversation" && consumer.conversationAgent !== host?.agentId) veto.push("agent mismatch");
  const proof = host?.retention;
  if (!proof || proof.essential !== "retained" || proof.checkpointId !== host?.checkpointId ||
      !["retain-all", "verified-rebuildable-only"].includes(proof.policy)) veto.push("unverified retention");
  const approval = host?.approval;
  if (!approval || !identifier(approval.reference) || !counter(approval.validUntil) || approval.validUntil <= now) holds.push("missing or expired approval");
  if (![consumer.projectId, consumer.workspaceId, consumer.id, owner, host?.ownerId, host?.server, host?.tree, host?.watches,
        host?.agentId, host?.sessionId, host?.checkpointId, host?.routeId, host?.cycleId, host?.barrierId].every(identifier)) veto.push("missing identity or checkpoint");
  if (![sequence, host?.eventSequence, host?.lastActivity, now].every(counter) ||
      ![host?.admissionTerm, host?.workspaceGeneration, host?.consumerGeneration, host?.snapshotRevision, host?.providerTerm, host?.ownerGeneration, host?.routeGeneration]
        .every(n => counter(n) && n > 0)) veto.push("missing or invalid generation or clock");
  if (host && (host.lastActivity > now || since > now || !counter(since))) veto.push("inconsistent activity time");
  if (Object.keys(host?.activity ?? {}).some(key => !activity.some(name => name === key))) veto.push("unknown activity category");
  for (const name of activity) {
    const state = host?.activity?.[name];
    if (state !== "idle") veto.push(name + (state === "active" ? " active" : " unknown"));
  }
  for (const name of guarantees) if (host?.guarantees?.[name] !== true) veto.push("missing " + name);
  for (const name of ["authorized", "dependencies", "quota", "slots"] as const) {
    if (host?.admission?.[name] !== true) holds.push("awaiting " + name);
  }

  const resident = [...veto];
  if (!waiting || consumer.due <= now) resident.push("no quiet pause or human wait");
  if (!(now - Math.max(host?.lastActivity ?? NaN, since) >= grace)) resident.push("activity grace");
  return { resident, veto, holds, action: !veto.length && !holds.length ? action : null, sequence, owner };
}
