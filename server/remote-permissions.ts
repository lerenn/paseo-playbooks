import { createHash, randomUUID } from "node:crypto";
import type { Attempt, Gate, Run, StepHost } from "../shared/types";
import { isActive } from "../shared/types";
import * as engine from "./engine";
import { REMOTE_REQUEST_MAX } from "../shared/gates";
import { hostText } from "./host-text";
import { appliedRemotePolicy, appliedRule, describeHostedPermission, permissionResponse, strictestPolicy, remoteDenyMessage, type PermissionRequestLike } from "./permissions";
import { listRemoteAgents, subagentsOf } from "./remote-agents";
import { type HostedAgent, hostedKey } from "./agent-key";
import type { StepHosts } from "./step-hosts";
import type { RunStore } from "./store";

export type RemoteRequest = PermissionRequestLike & { kind: string };
type Response = ReturnType<typeof permissionResponse> | { behavior: "allow"; selectedActionId: string };
/** What became of an answer: taken; sent, but the host could not be asked whether it was taken; or not sent, and why. */
type Answered = "taken" | "unconfirmed" | "gone" | "changed" | "not now";

/** Between two looks for requests of a remote step agent's own subagents: the wait on the step agent does not report them. */
const SCAN_MS = 15_000;
/** Between the reads that confirm an answer: `respondToPermission` only sends it. */
const CONFIRM_MS = [100, 400, 1_000, 2_000, 4_000];
/** Requests of one attempt that a human has to answer, and that a policy answers. A host or an agent that raises more is stopped: they fill the run and wake people without end. */
export const HUMAN_REQUESTS_MAX = 50;
export const POLICY_REQUESTS_MAX = 2_000;

/** What the runtime does for `RemotePermissions`. */
export interface RemotePermissionsRuntime {
  store: RunStore;
  hosts: StepHosts;
  /** The running attempt of a step on another host, when this agent works on it; null once the step moved on. */
  attempt(runId: string, stepId: string, agentId: string): HostedAttempt | null;
  /** Whether an agent a host shows is one no run has yet. */
  isNew(agent: HostedAgent): Promise<boolean>;
  stopping(): boolean;
  tick(): Promise<void>;
  tellManager(runId: string, line: string): Promise<void>;
  /** Ends the step's attempt as failed and has its agent stopped. */
  giveUp(runId: string, stepId: string, agent: HostedAgent, why: string): Promise<void>;
  /** Tests: the pause between two confirming reads, and between two looks at the subagents. */
  confirmMs?: number | undefined;
  scanMs?: number | undefined;
}

const now = () => new Date().toISOString();
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What a request asks for: an answer given to one must not reach another that has the same id. */
export function requestFingerprint({ kind, name, title, description, input, detail }: RemoteRequest): string {
  const sorted = (_key: string, value: unknown) => (value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value);
  try {
    return createHash("sha256").update(JSON.stringify([kind, name, title ?? null, description ?? null, input ?? null, detail ?? null], sorted)).digest("hex").slice(0, 32);
  } catch {
    // Nested too deeply to be compared: never the same as anything, so no answer reaches it.
    return randomUUID();
  }
}

type HostedAttempt = Attempt & { host: StepHost };
/** The attempt a request is raised in. */
interface Place { runId: string; stepId: string; attempt: HostedAttempt }

/**
 * What is decided for a request holds for that request only: a host chooses the ids of its agents and requests, and another host may use
 * the same ones. JSON, so no id can hold what separates it from the next.
 */
const agentIn = ({ runId, stepId, attempt }: Place, agentId: string) => JSON.stringify([runId, stepId, attempt.n, hostedKey({ agentId, host: attempt.host })]);
const requestKey = (place: Place, agentId: string, requestId: string, fingerprint: string | undefined) => JSON.stringify([...(JSON.parse(agentIn(place, agentId)) as unknown[]), requestId, fingerprint ?? null]);
/** Whether a key is this one, or begins with its parts. */
const within = (parts: string) => {
  const start = `${parts.slice(0, -1)},`;
  return (key: string) => key === parts || key.startsWith(start);
};

/** What a gate shows of a request: all of it, or its start and end with a line that says how much is missing. A human must not allow what they cannot see. */
export function requestView(details: string, where: string, unreadable = false): { details: string; partial?: true } {
  if (details.length < REMOTE_REQUEST_MAX) return unreadable ? { partial: true, details: `This request cannot be shown whole, so it cannot be allowed here. Deny it, or answer it in the agent's conversation ${where}.\n\n${details}` } : { details };
  const [start, end] = [details.slice(0, 10_000), details.slice(-8_000)];
  const missing = details.length - start.length - end.length;
  return { partial: true, details: `This request is too long to be shown whole, so it cannot be allowed here. Deny it, or answer it in the agent's conversation ${where}.\n\n${start}\n\n[${missing} characters not shown]\n\n${end}` };
}

/** The host of the step agent, or of its subagent, whose request a gate holds; null for a request of an agent of this daemon. */
export function gateHost(run: Run, gate: Gate): StepHost | null {
  if (gate.permission?.here) return null;
  // Only those are saved with a fingerprint.
  if (gate.kind !== "permission" || gate.permission?.fingerprint === undefined) return null;
  return run.steps[gate.stepId]?.attempts.at(-1)?.host ?? null;
}

/**
 * The tool permission requests of step agents on other hosts, and of their subagents there (ADR 2026-12-28-remote-step-permissions):
 * this daemon gets no event for them. They are read on the host, follow `permissions.remote`, and are answered on the host.
 */
export class RemotePermissions {
  /** Requests taken care of (see `key`), until the host does not list them any more. */
  private readonly handled = new Set<string>();
  /** When the host confirmed an answer: a list read before that may still hold the request, one read after it holds another one. */
  private readonly answered = new Map<string, number>();
  /** Answers that were sent and not confirmed: given again when the host still has the request. */
  private readonly unconfirmed = new Map<string, Response>();
  /** Requests whose failed answer is already in the run's history. */
  private readonly noted = new Set<string>();
  /** Requests whose gate is being answered: one decision at a time, and the sweep leaves them alone. */
  private readonly answering = new Set<string>();
  private readonly sweeping = new Set<string>();
  /** Subagents that raised a request (see `agentIn`), with the step agent they work for. */
  private readonly subagents = new Map<string, string>();
  /** Requests a policy answered, or tried to, in an attempt (`runId/stepId/n`). What went to a human is in the run. */
  private readonly raised = new Map<string, number>();

  constructor(private readonly runtime: RemotePermissionsRuntime) {}

  /** The step agent a request counts for: the agent itself, or the one its subagent works for. */
  private rootOf(run: Run, stepId: string, agentId: string): string {
    const attempt = run.steps[stepId]?.attempts.at(-1);
    const known = attempt?.host && this.subagents.get(agentIn({ runId: run.id, stepId, attempt: attempt as HostedAttempt }, agentId));
    if (known || !attempt?.host || attempt.agents.some((agent) => agent.agentId === agentId)) return known ?? agentId;
    // After a restart only the gate tells. One saved before `root` was: opened while this agent worked on the step, it is one of its subagents'.
    const since = attempt.agents.at(-1)?.at ?? attempt.startedAt;
    const gate = run.gates.findLast((candidate) => candidate.stepId === stepId && candidate.status === "pending" && candidate.permission?.agentId === agentId && candidate.permission.fingerprint !== undefined);
    return gate?.permission?.root ?? (gate && gate.requestedAt >= since ? attempt.agentId : agentId);
  }

  /** The last attempt of a step whose gate has a host (`gateHost`). */
  private placeOf(runId: string, stepId: string): Place {
    return { runId, stepId, attempt: this.runtime.store.get(runId)!.steps[stepId]!.attempts.at(-1) as HostedAttempt };
  }

  /** The step's running attempt, when a request of this agent still waits for an answer in it. */
  private waiting(runId: string, stepId: string, agentId: string, serverId?: string): HostedAttempt | null {
    const run = this.runtime.store.get(runId);
    const attempt = run && isActive(run) ? this.runtime.attempt(runId, stepId, this.rootOf(run, stepId, agentId)) : null;
    // Asked on another host than the one the step is on by now.
    return serverId === undefined || attempt?.host.serverId === serverId ? attempt : null;
  }

  /** The requests an agent waits on, as its host listed them at `readAt` or later. */
  async handle(runId: string, stepId: string, rootId: string, agentId: string, requests: RemoteRequest[], readAt: number): Promise<void> {
    const root = this.runtime.attempt(runId, stepId, rootId);
    if (!root) return;
    const place = { runId, stepId, attempt: root };
    if (agentId !== rootId) this.subagents.set(agentIn(place, agentId), rootId);
    this.listed(place, agentId, requests);
    // More at once than one attempt may raise: the last one read ends it.
    for (const request of requests.slice(0, HUMAN_REQUESTS_MAX + 1)) {
      const attempt = this.waiting(runId, stepId, agentId);
      if (attempt?.n !== root.n) return;
      const key = requestKey(place, agentId, request.id, requestFingerprint(request));
      if (this.handled.has(key) || readAt <= (this.answered.get(key) ?? 0)) continue;
      this.handled.add(key);
      if (request.kind === "tool") await this.handleTool(runId, stepId, attempt, rootId, agentId, request, key);
      else await this.noteQuestion(runId, stepId, attempt, rootId, agentId, request);
    }
  }

  /** The requests an agent has open now. One that is not among them is over, and so is what was decided for it: an id used again is a new request. */
  listed(place: Place, agentId: string, requests: readonly RemoteRequest[]): void {
    const open = new Set(requests.map((request) => requestKey(place, agentId, request.id, requestFingerprint(request))));
    const theirs = within(agentIn(place, agentId));
    const over = (key: string) => theirs(key) && !open.has(key) && !this.answering.has(key);
    for (const key of [...this.handled]) if (over(key)) this.handled.delete(key);
    for (const key of [...this.unconfirmed.keys()]) if (over(key)) this.unconfirmed.delete(key);
  }

  /** The run ended: nothing is asked or answered any more for its agents and their subagents. */
  forget(runId: string): void {
    const theirs = within(JSON.stringify([runId]));
    for (const known of [this.subagents, this.handled, this.noted, this.answered, this.unconfirmed]) for (const key of [...known.keys()]) if (theirs(key)) known.delete(key);
    for (const key of [...this.raised.keys()]) if (key.startsWith(`${runId}/`)) this.raised.delete(key);
  }

  /** The requests of an attempt that went to a human: each opened a gate, or is in the history as a question. Read from the run, so one seen again counts once, also after a restart. */
  private forHuman(run: Run, stepId: string, attempt: Attempt): number {
    return run.gates.filter((gate) => gate.kind === "permission" && !gate.permission?.here && gate.stepId === stepId && gate.requestedAt >= attempt.startedAt).length
      + run.history.filter((event) => event.type === "remote_permission" && event.stepId === stepId && event.at >= attempt.startedAt).length;
  }

  private byPolicy(runId: string, stepId: string, attempt: Attempt): number {
    return this.raised.get(`${runId}/${stepId}/${attempt.n}`) ?? 0;
  }

  private countByPolicy(runId: string, stepId: string, attempt: Attempt): void {
    this.raised.set(`${runId}/${stepId}/${attempt.n}`, this.byPolicy(runId, stepId, attempt) + 1);
  }

  /** The attempt raised more requests than it may: its step ends. */
  private async endFlood(runId: string, stepId: string, attempt: HostedAttempt, rootId: string, by: "human" | "policy"): Promise<void> {
    await this.closeGates(runId, stepId, rootId, "its step was ended");
    await this.runtime.giveUp(runId, stepId, { agentId: rootId, host: attempt.host }, `agent ${rootId} on host "${attempt.host.serverId}" and its subagents raised more than ${by === "human" ? HUMAN_REQUESTS_MAX : POLICY_REQUESTS_MAX} requests ${by === "human" ? "for a human" : "for a permission"} in this attempt`);
  }

  private async handleTool(runId: string, stepId: string, attempt: HostedAttempt, rootId: string, agentId: string, request: RemoteRequest, key: string): Promise<void> {
    const { store } = this.runtime;
    // On the plugin's own daemon, a subagent is an agent of this daemon that says who its parent is.
    const here = agentId !== rootId && await this.runtime.hosts.isOwnDaemon(attempt.host.serverId).catch(() => true);
    const applied = (here ? strictestPolicy : appliedRemotePolicy)(store.get(runId)!.playbook.permissions);
    // One line, cut: the name goes into the history and the panel's list. The gate's details show the request itself.
    const text = describeHostedPermission({ ...request, name: hostText(request.name, 100) }, `${agentId === rootId ? "" : "a subagent of the "}step agent of "${stepId}" ${agentId.slice(0, 8)}`,
      { host: JSON.stringify(attempt.host.serverId), directory: attempt.host.cwd, note: `the step's: the request gives none${agentId === rootId ? "" : ", and this subagent may work elsewhere"}` });
    const summary = hostText(text.summary);
    const rule = appliedRule(request, applied);
    const again = this.unconfirmed.get(key);
    const response: Response | null = again ?? (rule !== undefined ? { behavior: "allow", selectedActionId: "allow_once" }
      : applied.policy === "authorize" ? { behavior: "allow" }
      : applied.policy === "deny" ? { behavior: "deny", message: remoteDenyMessage(applied.text) } : null);
    if (!response) {
      const opened = await store.mutate(runId, (run) => {
        const raised = { stepId, serverId: attempt.host.serverId, agentId, requestId: request.id, fingerprint: requestFingerprint(request) };
        if (engine.openGateOf(run, raised)) return null;
        if (this.forHuman(run, stepId, attempt) >= HUMAN_REQUESTS_MAX) return "too many";
        const gate = engine.openRemotePermissionGate(run, { ...raised, root: rootId, ...text, summary, ...requestView(text.details, `on host "${attempt.host.serverId}"`, text.unreadable) }, now());
        if (gate) engine.noteEvent(run, "permission_escalated", stepId, `${summary} (${applied.text}) → gate ${gate.id}`, now());
        return gate;
      });
      if (opened === "too many") await this.endFlood(runId, stepId, attempt, rootId, "human");
      else if (opened) await this.runtime.tick();
      return;
    }
    if (!again && this.byPolicy(runId, stepId, attempt) >= POLICY_REQUESTS_MAX) return this.endFlood(runId, stepId, attempt, rootId, "policy");
    try {
      const answered = await this.answer(attempt.host, agentId, request.id, requestFingerprint(request), response, () => this.waiting(runId, stepId, agentId) !== null);
      // Raised again under the same id, or not for this attempt any more: the next look decides.
      if (answered !== "taken" && answered !== "unconfirmed") return void this.handled.delete(key);
      if (!again && !this.noted.has(key)) this.countByPolicy(runId, stepId, attempt);
      if (answered === "taken") this.confirmed(key);
      else this.keepUnconfirmed(key, response);
      const allow = response.behavior === "allow";
      if (again) {
        await store.mutate(runId, (run) => engine.noteEvent(run, "permission_answer_repeated", stepId, `${summary}: ${allow ? "allowed" : "denied"} again, since the first answer was not confirmed and the request was still open`, now()));
        return;
      }
      const by = rule !== undefined ? `allowed once by ${applied.allowText} rule ${rule}` : `${allow ? "allowed" : "denied"} by ${applied.by}`;
      await store.mutate(runId, (run) => engine.noteEvent(run, allow ? "permission_authorized" : "permission_denied", stepId, `${summary}: ${by}${answered === "unconfirmed" ? UNCONFIRMED : ""}`, now()));
    } catch (error) {
      // Not sent: a later look tries again.
      this.handled.delete(key);
      if (this.runtime.stopping()) return;
      console.error(`[playbooks] could not handle the permission request ${hostText(request.id, 100)} of agent ${agentId}:`, hostText(message(error)));
      // Counted once, however often it is tried: each such request is also a line in the history.
      if (!again && !this.noted.has(key)) this.countByPolicy(runId, stepId, attempt);
      await this.noteUnanswered(runId, stepId, attempt.host, key, summary, message(error));
    }
  }

  private confirmed(key: string): void {
    this.unconfirmed.delete(key);
    this.handled.delete(key);
    this.answered.set(key, Date.now());
  }

  /** The host may still have the request: the next look gives the same answer again. */
  private keepUnconfirmed(key: string, response: Response): void {
    this.unconfirmed.set(key, response);
    this.handled.delete(key);
  }

  /**
   * Answers a request on its host. The request is read first: it must still be there and ask for the same thing. Reading takes time, so
   * `mayAnswer` is asked in the same turn as the answer is sent. Throws when nothing was sent, or when the host still lists the request
   * after some seconds.
   */
  private async answer(host: StepHost, agentId: string, requestId: string, fingerprint: string | undefined, response: Response, mayAnswer: () => boolean): Promise<Answered> {
    const agent = await this.runtime.hosts.repeatable(host, async (api) => {
      const ref = api.agents.ref(agentId);
      const current = (await ref.refresh())?.agent;
      return { ref, request: this.pending(current, requestId) };
    });
    if (!agent.request) return "gone";
    if (requestFingerprint(agent.request) !== fingerprint) return "changed";
    if (!mayAnswer()) return "not now";
    await agent.ref.respondToPermission({ requestId, response });
    let read = false;
    for (const delay of [0, ...CONFIRM_MS]) {
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, this.runtime.confirmMs ?? delay));
      try {
        const request = this.pending((await agent.ref.refresh())?.agent, requestId);
        read = true;
        if (!request || requestFingerprint(request) !== fingerprint) return "taken";
      } catch {
        // The answer left: whether the host has it is what these reads are for, and the next one may succeed.
        read = false;
      }
    }
    if (!read) return "unconfirmed";
    throw new Error("it did not confirm the answer");
  }

  private pending(agent: { archivedAt?: string | null; pendingPermissions?: unknown[] } | undefined, requestId: string): RemoteRequest | undefined {
    if (!agent || agent.archivedAt) return undefined;
    return (agent.pendingPermissions as RemoteRequest[] | undefined)?.find((request) => request.id === requestId);
  }

  /** Says once per request that it could not be answered. */
  private async noteUnanswered(runId: string, stepId: string, host: StepHost, key: string, summary: string, why: string): Promise<void> {
    if (this.runtime.stopping() || this.noted.has(key)) return;
    this.noted.add(key);
    await this.runtime.store.mutate(runId, (run) => engine.noteEvent(run, "permission_unanswered", stepId, `${summary}: not answered on host "${host.serverId}" (${hostText(why)}); the request stays open`, now()));
  }

  /** A question, a plan or a mode change: a human's to answer, in the agent's conversation on its host. The manager is told once. */
  private async noteQuestion(runId: string, stepId: string, attempt: HostedAttempt, rootId: string, agentId: string, request: RemoteRequest): Promise<void> {
    const what = `agent ${agentId} on host "${attempt.host.serverId}" waits for a human (${hostText(request.name, 100)}, request ${hostText(request.id, 100)})`;
    const told = await this.runtime.store.mutate(runId, (run) => {
      if (run.history.some((event) => event.type === "remote_permission" && event.detail === what)) return "told";
      if (this.forHuman(run, stepId, attempt) >= HUMAN_REQUESTS_MAX) return "too many";
      engine.noteEvent(run, "remote_permission", stepId, what, now());
      return "new";
    });
    if (told === "too many") return this.endFlood(runId, stepId, attempt, rootId, "human");
    if (told === "new") await this.runtime.tellManager(runId, `step "${stepId}": ${what}. Only a human can answer it, in that agent's conversation on its host: tell them. You are woken when its turn ends.`);
  }

  /** Looks for requests of a remote step agent's subagents until `done`. A look that fails is made again: the wait on the step agent tells whether the host is lost. */
  async watchSubagents(runId: string, stepId: string, rootId: string, done: () => boolean): Promise<void> {
    let failed = false;
    for (;;) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.runtime.scanMs ?? SCAN_MS);
        (timer as unknown as { unref?: () => void }).unref?.();
      });
      const attempt = this.runtime.attempt(runId, stepId, rootId);
      if (!attempt || done()) return;
      try {
        await this.scan(runId, stepId, rootId, attempt.host);
        failed = false;
      } catch (error) {
        if (!failed) console.error(`[playbooks] could not look for requests of the subagents of ${rootId} on host "${attempt.host.serverId}":`, hostText(message(error)));
        failed = true;
      }
    }
  }

  private async scan(runId: string, stepId: string, rootId: string, host: StepHost): Promise<void> {
    const api = await this.runtime.hosts.api(host);
    const readAt = Date.now();
    const project = (await api.agents.ref(rootId).refresh())?.project?.projectKey;
    if (!project) return;
    const attempt = this.runtime.attempt(runId, stepId, rootId);
    if (!attempt) return;
    const known = (id: string) => this.subagents.get(agentIn({ runId, stepId, attempt }, id));
    for (const agent of subagentsOf(await listRemoteAgents(api, { projectKeys: [project] }), rootId, host.serverId)) {
      // An id that stands for another agent of a run is not this subagent's.
      if (known(agent.id) !== rootId && !(await this.runtime.isNew({ agentId: agent.id, host }))) continue;
      if ((agent.pendingPermissions?.length ?? 0) > 0 || known(agent.id) !== undefined) await this.handle(runId, stepId, rootId, agent.id, (agent.pendingPermissions ?? []) as RemoteRequest[], readAt);
    }
  }

  /** The open gates of a remote step agent and of its subagents. */
  private openGates(runId: string, stepId: string, rootId: string): Gate[] {
    const run = this.runtime.store.get(runId);
    return run?.gates.filter((gate) => gate.stepId === stepId && gate.status === "pending" && gateHost(run, gate) && (gate.permission!.root ?? this.rootOf(run, stepId, gate.permission!.agentId)) === rootId) ?? [];
  }

  /** Whether a human still has to answer this step agent or one of its subagents. */
  waitsForHuman(runId: string, stepId: string, rootId: string): boolean {
    return this.openGates(runId, stepId, rootId).length > 0;
  }

  /** Closes the open gates of a remote step agent and of its subagents. */
  async closeGates(runId: string, stepId: string, rootId: string, why: string): Promise<void> {
    const ids = new Set(this.openGates(runId, stepId, rootId).map((gate) => gate.id));
    if (ids.size > 0) await this.dismiss(runId, ids, why);
  }

  private async dismiss(runId: string, ids: Set<string>, why: string): Promise<void> {
    await this.runtime.store.mutate(runId, (run) => engine.dismissRemotePermissionGates(run, ids, why, now()));
  }

  /**
   * The decision of a gate whose agent runs on another host: answered there first, then recorded, so a decision that did not arrive never
   * looks like one that did. What the local path checks inside its mutation is checked in the same turn as the answer is sent.
   */
  async decide(runId: string, gateId: string, decision: engine.GateDecision, managerId?: string): Promise<{ alreadyDecided: boolean; gate: Gate }> {
    const { store } = this.runtime;
    // The engine's own checks, on a copy: who may decide, and which choices the gate has.
    const { gate, alreadyDecided } = engine.decideGate(structuredClone(store.get(runId)!), gateId, decision);
    if (alreadyDecided) return { alreadyDecided, gate };
    const permission = gate.permission!;
    const host = gateHost(store.get(runId)!, gate)!;
    const place = this.placeOf(runId, gate.stepId);
    const managerChanged = () => managerId !== undefined && store.get(runId)?.managerAgentId !== managerId;
    let refusal: string | null = null;
    let closed: Gate | null = null;
    // Reads `gate.id`, not `gateId`: a step id could name another gate by now.
    const mayAnswer = () => {
      const live = store.get(runId)?.gates.find((candidate) => candidate.id === gate.id && candidate.permission?.requestId === permission.requestId);
      refusal = null;
      closed = null;
      if (managerChanged()) refusal = "Manager changed during gate decision.";
      else if (this.waiting(runId, gate.stepId, permission.agentId, permission.serverId)?.n !== place.attempt.n) refusal = `gate "${gate.id}": its step no longer waits for an answer`;
      else if (live?.status !== "pending") closed = live ?? gate;
      return refusal === null && closed === null;
    };
    const key = requestKey(place, permission.agentId, permission.requestId, permission.fingerprint);
    if (this.answering.has(key)) throw new engine.EngineError(`gate "${gate.id}" is being answered right now`);
    this.answering.add(key);
    try {
      let answered: Answered;
      const response = permissionResponse(gate);
      try {
        answered = mayAnswer() ? await this.answer(host, permission.agentId, permission.requestId, permission.fingerprint, response, mayAnswer) : "not now";
      } catch (error) {
        await this.noteUnanswered(runId, gate.stepId, host, key, gate.summary, message(error));
        throw new engine.EngineError(`could not answer gate "${gate.id}" on host "${host.serverId}": ${hostText(message(error))}. The request stays open: try again.`);
      }
      if (refusal !== null) throw new engine.EngineError(refusal);
      if (closed) return { alreadyDecided: true, gate: closed };
      if (answered === "changed") {
        await this.dismiss(runId, new Set([gate.id]), "the agent asks for something else now");
        throw new engine.EngineError(`the request of gate "${gate.id}" changed on host "${host.serverId}": nothing was answered, and a new gate shows what it asks for now`);
      }
      if (answered === "gone") throw new engine.EngineError(`the request of gate "${gate.id}" is no longer open on host "${host.serverId}": it was answered there or its agent stopped`);
      if (answered === "unconfirmed") this.keepUnconfirmed(key, response);
      else this.confirmed(key);
      // The answer left: whatever changed since, it is recorded.
      const result = await store.mutate(runId, (run) => engine.recordDeliveredPermission(run, gate.id, decision));
      const allow = gate.status === "allow";
      const notes = `${managerChanged() ? "; the manager changed while the answer was on its way" : ""}${answered === "unconfirmed" ? UNCONFIRMED : ""}`;
      await store.mutate(runId, (run) => engine.noteEvent(run, allow ? "permission_authorized" : "permission_denied", gate.stepId, `${gate.summary}: ${allow ? "allowed" : "denied"} by ${gate.decidedBy ?? "a human"} (gate ${gate.id})${notes}`, now()));
      return { alreadyDecided: result.alreadyDecided, gate: result.gate };
    } finally {
      this.answering.delete(key);
    }
  }

  /** The sweep's check of one gate. Silence is not an answer: only the host, or the end of the step, closes the gate. */
  async sweep(runId: string, gate: Gate): Promise<void> {
    const { agentId, requestId, fingerprint } = gate.permission!;
    const key = requestKey(this.placeOf(runId, gate.stepId), agentId, requestId, fingerprint);
    if (this.runtime.stopping() || this.answering.has(key) || this.sweeping.has(key)) return;
    this.sweeping.add(key);
    try {
      const attempt = this.waiting(runId, gate.stepId, agentId, gate.permission!.serverId);
      if (!attempt) return await this.dismiss(runId, new Set([gate.id]), "its step no longer waits for it");
      const request = this.pending((await (await this.runtime.hosts.api(attempt.host)).agents.ref(agentId).refresh())?.agent, requestId);
      if (this.answering.has(key)) return;
      if (!request) await this.dismiss(runId, new Set([gate.id]), "the request no longer exists");
      else if (requestFingerprint(request) !== fingerprint) await this.dismiss(runId, new Set([gate.id]), "the agent asks for something else now");
    } catch (error) {
      if (!this.runtime.stopping()) console.error(`[playbooks] could not read the permission request ${hostText(requestId, 100)} of agent ${agentId} on its host:`, hostText(message(error)));
    } finally {
      this.sweeping.delete(key);
    }
  }
}

const UNCONFIRMED = "; sent, not confirmed by the host";
