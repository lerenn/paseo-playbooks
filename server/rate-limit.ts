import type { RateHold, Run, RunPriorityView } from "../shared/types";
import { isDeferred, waitsForHuman } from "../shared/gates";
import { isActive, isPaused, isPipeline, runDependencyWait, runningAfterTasks } from "../shared/types";
import type { RateLimitsConfig } from "./config";
import { instantOfOpenMs, isClosedAt, openMs, type ClosedHours } from "./closed-hours";
import { windowModel, type ProviderUsage, type UsageSnapshot, type UsageWindow } from "./usage";

/**
 * Rate limiting of playbook steps (ADR 2026-11-20-rate-limiting): global limits on running steps and admitted runs, and
 * pacing against each provider's usage windows. This file holds the decisions; the runtime applies them between steps and
 * lifts them by itself. A running step is never interrupted.
 */

/** What the limiter says about a run that wants to start a step: held (with why) or free to go. */
export type HoldVerdict = Pick<RateHold, "kind" | "reason" | "provider" | "window" | "retryAt"> & Partial<Pick<RateHold, "estimatedCost" | "headroom" | "position" | "priority">>;

const HOUR = 3_600_000;

const WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, ten: 10, twelve: 12, twenty: 20 };

/** The length of a usage window, from its id or label (`five_hour`, `5h`, `weekly`, `7-day`), or null when it cannot be told. */
export function windowLengthMs(window: Pick<UsageWindow, "id" | "label"> & { windowMinutes?: number | null }): number | null {
  if (typeof window.windowMinutes === "number" && window.windowMinutes > 0) return window.windowMinutes * 60_000;
  const text = `${window.id} ${window.label ?? ""}`.toLowerCase();
  const count = /(\d+)\s*[-_ ]?\s*(h|hr|hrs|hour|hours|d|day|days)\b/.exec(text);
  if (count) return Number(count[1]) * (count[2]!.startsWith("h") ? HOUR : 24 * HOUR);
  const word = /\b(one|two|three|four|five|six|seven|eight|ten|twelve|twenty)[-_ ]?(hour|day)/.exec(text);
  if (word) return WORDS[word[1]!]! * (word[2] === "hour" ? HOUR : 24 * HOUR);
  if (/week/.test(text)) return 7 * 24 * HOUR;
  if (/month/.test(text)) return 30 * 24 * HOUR;
  if (/dai?ly|\bday\b/.test(text)) return 24 * HOUR;
  if (/hour/.test(text)) return HOUR;
  return null;
}

/**
 * The cumulative ceiling (percent) of a window at `now`: `usable * elapsed / length`, so a 100-hour window with 97 usable
 * allows 0.97 points an hour. With closed hours (ADR 2026-11-23-quota-closed-hours) the closed time is left out of both the
 * elapsed time and the length: `usable * open elapsed / open length`, flat while a slot is closed. A window with no open hour
 * falls back to the plain rule (`closedIgnored`). Null when the window's length or reset time is unknown.
 */
export function paceCeiling(window: UsageWindow & { windowMinutes?: number | null }, usable: number, nowMs: number, closed?: ClosedHours | null): { ceiling: number; startMs: number; lengthMs: number; closed?: ClosedHours; frozen?: boolean; closedIgnored?: boolean } | null {
  const length = windowLengthMs(window);
  const resets = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  if (!length || !Number.isFinite(resets)) return null;
  const startMs = resets - length;
  const elapsed = Math.min(length, Math.max(0, nowMs - startMs));
  const plain = { ceiling: (usable * elapsed) / length, startMs, lengthMs: length };
  if (!closed || closed.slots.length === 0) return plain;
  const total = openMs(closed, startMs, resets);
  if (total <= 0) return { ...plain, closedIgnored: true };
  const open = openMs(closed, startMs, startMs + elapsed);
  return { ceiling: (usable * open) / total, startMs, lengthMs: length, closed, frozen: nowMs >= startMs && nowMs < resets && isClosedAt(closed, nowMs) };
}

export function usedPct(window: UsageWindow): number | null {
  return window.usedPct ?? (window.remainingPct !== undefined && window.remainingPct !== null ? 100 - window.remainingPct : null);
}

const pct = (value: number) => `${Math.round(value * 10) / 10}%`;

/** One provider-wide usage window with what the pacing needs of it. Percent points of the window throughout. */
export interface WindowRoom {
  provider: string;
  id: string;
  name: string;
  used: number;
  /** The most the playbooks may have used by now: what is allowed so far, never above the usable percent (the hard cap). */
  ceiling: number;
  usable: number;
  /** Window start and length (ms) when known (what is allowed so far needs both); null for a window with no pace. */
  startMs: number | null;
  lengthMs: number | null;
  resetsAt: number | null;
  /** Closed hours in effect for this window (it has open hours): what is allowed so far counts only open time. */
  closed?: ClosedHours;
  /** Now falls in a closed slot: what is allowed so far is flat. */
  frozen?: boolean;
  /** Closed hours are set but the window has no open hour: the plain linear rule applies. */
  closedIgnored?: boolean;
}

/** The room left in a window before reservations: what is allowed so far minus usage (negative when usage is ahead of the pace). */
export const roomHeadroom = (room: WindowRoom): number => room.ceiling - room.used;

/**
 * The provider-wide windows of a usage entry that can be paced on: those that report usage and have not already reset (a
 * reading whose window reset is stale; the next refresh settles it). A window whose length is unknown only has the hard cap.
 */
export function windowRooms(entry: ProviderUsage, usable: number, nowMs: number, closed?: ClosedHours | null): WindowRoom[] {
  const rooms: WindowRoom[] = [];
  for (const window of entry.windows ?? []) {
    if (windowModel(window.id)) continue;
    const used = usedPct(window);
    if (used === null) continue;
    const resets = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    if (Number.isFinite(resets) && resets <= nowMs) continue;
    const pace = paceCeiling(window, usable, nowMs, closed);
    rooms.push({ provider: entry.providerId, id: window.id, name: window.label ?? window.id, used, ceiling: pace ? Math.min(pace.ceiling, usable) : usable, usable, startMs: pace?.startMs ?? null, lengthMs: pace?.lengthMs ?? null, resetsAt: Number.isFinite(resets) ? resets : null, ...(pace?.closed ? { closed: pace.closed } : {}), ...(pace?.frozen ? { frozen: true } : {}), ...(pace?.closedIgnored ? { closedIgnored: true } : {}) });
  }
  return rooms;
}

/** When `needed` points (usage plus reservations plus the cost) fit under what is allowed so far, or the window's reset when they never will; null when unknown. */
export function roomFreeAt(room: WindowRoom, needed: number): number | null {
  if (needed >= room.usable) return room.resetsAt;
  if (room.startMs === null || room.lengthMs === null) return null;
  if (room.closed && room.resetsAt !== null) return instantOfOpenMs(room.closed, room.startMs, room.resetsAt, (needed / room.usable) * openMs(room.closed, room.startMs, room.resetsAt));
  return room.startMs + (needed / room.usable) * room.lengthMs;
}

/** Waits between failed reads of the usage endpoint, in order (the last repeats). */
export const QUOTA_BACKOFF_MS = [60_000, 120_000, 300_000, 600_000];

/** The default length of a "continue anyway" override, and its longest. */
export const OVERRIDE_DEFAULT_MS = HOUR;
export const OVERRIDE_MAX_MS = 24 * HOUR;

export interface Reading {
  entry: ProviderUsage | null;
  /** When a successful read produced it. */
  at: number;
}

/** What a successful read changed, per provider: the reading before (null the first time) and after. */
export interface ReadChange {
  provider: string;
  before: Reading | null;
  after: Reading;
}

/** What the pacing knows about a provider now. */
export type Probe =
  /** "Continue anyway" is on: not paced. */
  | { state: "override" }
  /** No fresh enough reading: new work is held with this verdict. */
  | { state: "unavailable"; verdict: HoldVerdict }
  /** The provider reports no usage (no entry, not available, no window): it cannot be paced. */
  | { state: "unreported" }
  | { state: "ok"; rooms: WindowRoom[] };

/** One provider as the pacing sees it now (see `QuotaPacer.view`). */
export interface PacerView {
  provider: string;
  state: "ok" | "override" | "unavailable" | "unreported";
  /** When the usage was last read (ms), null when never. */
  readAt: number | null;
  overrideUntil: number | null;
  entry: ProviderUsage | null;
  /** The provider's usage reading as a condition of the provider, whatever runs ask (see `ProviderUsageState`). */
  usage: ProviderUsageState;
}

/**
 * Whether the provider's usage can be read (ADR 2026-11-23-provider-usage-unavailable). Unavailable = the reading is missing or older
 * than `max_age` AND reads have been failing (a start-up read that has not ended yet is not a failure). Derived from the pacer's
 * readings and its failure streak; nothing is stored.
 */
export interface ProviderUsageState {
  available: boolean;
  /** First failure of the current streak (ms); null while available. */
  since: number | null;
  /** The last successful read (ms), null when never. */
  lastReadAt: number | null;
  /** A short reason for the last failure ("HTTP 429", the first line of the error), null while available. */
  reason: string | null;
  /** Failed reads in a row. */
  failures: number;
}

/** A short reason from the error of a failed read: its HTTP status when it names one, else its first line (80 characters at most). */
export function failureReason(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).trim();
  const status = /\b(?:HTTP\s*)?([45]\d\d)\b/.exec(text);
  if (status) return `HTTP ${status[1]}`;
  const line = text.split("\n")[0]!.trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line || "read failed";
}

/**
 * The provider usage the quota pacing decides from. A reading younger than `refreshMs` is used; an older one under `maxAgeMs`
 * still decides while one background refresh runs; an older one holds with "quota data unavailable". A failed read never
 * touches the readings and is retried with a backoff. `onChange` is called when a read succeeds (with what changed), so held runs are released at once.
 */
export class QuotaPacer {
  private readings = new Map<string, Reading>();
  private inflight: Promise<void> | null = null;
  private failures = 0;
  /** First failed read of the current streak and the short reason of the last one (cleared by a successful read). */
  private failingSince: number | null = null;
  private lastFailure: string | null = null;
  private nextAttempt = 0;
  private overrides = new Map<string, number>();
  /** Providers asked about, so a read records "no entry" for one the daemon does not list. */
  private asked = new Set<string>();

  constructor(
    private readonly fetch: () => Promise<UsageSnapshot>,
    private readonly onChange: (changes: ReadChange[]) => void = () => undefined,
    private readonly clock: () => number = Date.now,
    private readonly onFailure: () => void = () => undefined,
  ) {}

  /** What the pacing knows about `provider` now (and starts a background refresh when its reading is due). */
  probe(provider: string, config: RateLimitsConfig["quota"]): Probe {
    const now = this.clock();
    this.asked.add(provider);
    const until = this.overrides.get(provider);
    if (until !== undefined && until > now) return { state: "override" };
    const reading = this.readings.get(provider);
    const age = reading ? now - reading.at : Infinity;
    if (age >= config.refreshMs) this.refresh();
    if (!reading || age > config.maxAgeMs) {
      return { state: "unavailable", verdict: { kind: "quota", reason: `waiting for quota data on ${provider}`, provider, window: null, retryAt: new Date(Math.max(now, this.nextAttempt)).toISOString() } };
    }
    const entry = reading.entry;
    if (!entry || (entry.status !== undefined && entry.status !== "available")) return { state: "unreported" };
    const rooms = windowRooms(entry, config.usablePercent, now, config.closedHours);
    return rooms.length === 0 ? { state: "unreported" } : { state: "ok", rooms };
  }

  /** Starts a read unless one is running or the backoff has not ended (single-flight). */
  refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    if (this.clock() < this.nextAttempt) return Promise.resolve();
    this.inflight = this.load().finally(() => void (this.inflight = null));
    return this.inflight;
  }

  private async load(): Promise<void> {
    try {
      const snapshot = await this.fetch();
      const at = this.clock();
      const before = new Map(this.readings);
      this.failures = 0;
      this.failingSince = null;
      this.lastFailure = null;
      this.nextAttempt = 0;
      for (const provider of this.asked) this.readings.set(provider, { entry: null, at });
      for (const entry of snapshot.providers) this.readings.set(entry.providerId, { entry, at });
      const changes = [...this.readings].map(([provider, after]) => ({ provider, before: before.get(provider) ?? null, after })).filter((change) => change.after.at === at);
      this.onChange(changes);
    } catch (error) {
      this.nextAttempt = this.clock() + QUOTA_BACKOFF_MS[Math.min(this.failures, QUOTA_BACKOFF_MS.length - 1)]!;
      this.failures += 1;
      this.failingSince ??= this.clock();
      this.lastFailure = failureReason(error);
      try {
        this.onFailure();
      } catch {
        // A listener never changes the pacing.
      }
    }
  }

  /** Lets steps of runs that use `provider` start for `ms` (default one hour, at most a day) despite the pacing. */
  override(provider: string, ms: number = OVERRIDE_DEFAULT_MS): string {
    const until = this.clock() + Math.min(Math.max(ms, 60_000), OVERRIDE_MAX_MS);
    this.overrides.set(provider, until);
    this.onChange([]);
    return new Date(until).toISOString();
  }

  clearOverride(provider: string): void {
    this.overrides.delete(provider);
  }

  /** The usage reading of `provider` as a condition of the provider (see `ProviderUsageState`). */
  usageState(provider: string, config: RateLimitsConfig["quota"]): ProviderUsageState {
    const now = this.clock();
    const reading = this.readings.get(provider);
    const stale = !reading || now - reading.at > config.maxAgeMs;
    const down = stale && this.failures > 0;
    return { available: !down, since: down ? this.failingSince : null, lastReadAt: reading ? reading.at : null, reason: down ? this.lastFailure : null, failures: this.failures };
  }

  /** The usage state of every provider the pacing has a reading or a question for. */
  usageStates(config: RateLimitsConfig["quota"]): Map<string, ProviderUsageState> {
    return new Map([...new Set([...this.readings.keys(), ...this.asked])].sort().map((provider) => [provider, this.usageState(provider, config)]));
  }

  /** What the pacing holds about every provider it has a reading or a question for, for the Burn rate limiting tab (reads only; starts a refresh when one is due). */
  view(config: RateLimitsConfig["quota"]): PacerView[] {
    const now = this.clock();
    if (this.readings.size === 0 || [...this.readings.values()].some((reading) => now - reading.at >= config.refreshMs)) void this.refresh();
    const ids = new Set([...this.readings.keys(), ...this.asked]);
    return [...ids].sort().map((provider) => {
      const reading = this.readings.get(provider);
      const until = this.overrides.get(provider);
      const age = reading ? now - reading.at : Infinity;
      const entry = reading?.entry ?? null;
      let state: PacerView["state"];
      if (until !== undefined && until > now) state = "override";
      else if (!reading || age > config.maxAgeMs) state = "unavailable";
      else if (!entry || (entry.status !== undefined && entry.status !== "available") || windowRooms(entry, config.usablePercent, now, config.closedHours).length === 0) state = "unreported";
      else state = "ok";
      return { provider, state, readAt: reading ? reading.at : null, overrideUntil: until !== undefined && until > now ? until : null, entry, usage: this.usageState(provider, config) };
    });
  }

  /** The active overrides: provider → ISO end. */
  activeOverrides(): Record<string, string> {
    const now = this.clock();
    return Object.fromEntries([...this.overrides].filter(([, until]) => until > now).map(([provider, until]) => [provider, new Date(until).toISOString()]));
  }
}

// ---------------------------------------------------------------- global limits

/** Steps that count against the step limit: running agent and script steps of active runs. A gate, a hand-off and a fan-out are not work (a fan-out step waits for runs that need the capacity it would hold). Nor is a dependency wait: a script step whose last check said "not yet" under `script.wait` burns no tokens and holds nothing (ADR 2026-12-01-dependency-wait). */
export function runningStepCount(runs: Run[]): number {
  let count = 0;
  for (const run of runs) {
    if (run.archivedAt || isPipeline(run) || !isActive(run)) continue;
    for (const step of run.playbook.steps) {
      const state = run.steps[step.id];
      if ((step.kind === "agent" || step.kind === "script") && state?.status === "running" && !state.attempts.at(-1)?.dependencyWait) count += 1;
    }
  }
  return count;
}

/**
 * When the run began waiting at a gate (ms), or null when it is not waiting (ADR 2026-11-24-gate-waiting-releases-reservation).
 * Waiting = active, not paused by a human, no running, ready, queued or reported step and no running after-task (so a fan-out waiting on
 * its children, whose step is running, is not waiting), and at least one open gate, every open gate waiting for a human (a gate a role
 * decider still holds will be decided by an agent within minutes: the run is about to go on). A step held for quota is ready, so it is not
 * waiting either. Derived from run state alone, so a restart sees the same answer: the instant is the latest of the run's own events
 * (an attempt starting or ending, a gate opening, being deferred, returned to review or decided). `deferred`: every open gate is deferred
 * (Waiting), which releases the reservation without the grace (ADR 2026-11-24-deferred-releases-now-returning-first).
 */
export function gateWaiting(run: Run): { since: number; deferred: boolean } | null {
  if (!isActive(run) || isPaused(run) || run.status !== "waiting_gate" || runningAfterTasks(run).length > 0) return null;
  const open = run.gates.filter((gate) => gate.status === "pending");
  if (open.length === 0 || !open.every((gate) => waitsForHuman(gate))) return null;
  for (const state of Object.values(run.steps)) if (["running", "ready", "queued", "reported"].includes(state.status)) return null;
  let since = Date.parse(run.createdAt);
  const note = (iso: string | null | undefined) => {
    const at = iso ? Date.parse(iso) : NaN;
    if (!Number.isNaN(at) && (Number.isNaN(since) || at > since)) since = at;
  };
  for (const state of Object.values(run.steps)) for (const attempt of state.attempts) { note(attempt.startedAt); note(attempt.endedAt); }
  for (const gate of run.gates) { note(gate.requestedAt); note(gate.decidedAt); note(gate.deferral?.deferredAt); note(gate.deferral?.returnedAt); }
  return Number.isNaN(since) ? null : { since, deferred: open.every((gate) => isDeferred(gate)) };
}

/**
 * The queue priority of a run: a manual override (`priorityOverride`), else its own (`start_playbook`), else its playbook's
 * `quota_limit.priority`; a fan-out child without an override follows its parent's (not the parent's override: that reaches children by
 * inheritance only, see ADR 2026-11-23-run-quota-priority-override). Higher goes first.
 */
export function runPriority(run: Run, runs: Run[]): number {
  if (run.priorityOverride !== null && run.priorityOverride !== undefined) return run.priorityOverride;
  const root = run.parent ? runs.find((candidate) => candidate.id === run.parent?.runId) : undefined;
  const owner = root ?? run;
  return owner.priority ?? owner.playbook.rateLimit.priority;
}

/**
 * What the Runs view shows of an active run's priority (null for a run that is over: nothing to reorder). The caller decides
 * whether the run's project paces; `parents` is the set of run ids that have children (see `parentIds`).
 */
export function priorityViewOf(run: Run, runs: Run[], parents: Set<string>): RunPriorityView {
  return {
    priority: runPriority(run, runs),
    defaultPriority: runPriority({ ...run, priorityOverride: null }, runs),
    override: run.priorityOverride ?? null,
    hasChildren: parents.has(run.id),
    inheritChildren: run.inheritChildPriority ?? false,
    exempt: run.quotaExempt ?? false,
    inheritChildExempt: run.inheritChildExempt ?? false,
  };
}

/** The ids of the runs some other run lists as its parent. */
export const parentIds = (runs: Run[]): Set<string> => new Set(runs.flatMap((run) => (run.parent ? [run.parent.runId] : [])));

/** Whether any agent or script step of the run has started (the run is past admission). */
export const hasStarted = (run: Run): boolean => Object.values(run.steps).some((state) => state.attempts.length > 0);

/** Queue order: higher priority first, ties oldest first. */
export const byQueue = (runs: Run[]) => (a: Run, b: Run) => runPriority(b, runs) - runPriority(a, runs) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/**
 * The runs the optional playbook cap admits: runs already started first (an admitted run is never pre-empted), then by priority,
 * then the oldest, up to `limit` (a stable order, so a hold never alternates between runs). A run started by a fan-out belongs to its
 * parent's admission, and a pipeline or an ended run takes no place. A run with a step running is always admitted: the cap only holds between steps.
 * A run in a dependency wait takes no place either (ADR 2026-12-01-dependency-wait-timers): it burns nothing. When its wait ends and it wants to
 * start its next step, it is a started run again and goes first; if the places went to other runs meanwhile, it is held (`playbooks`) like any run between steps.
 */
export function admittedRunIds(runs: Run[], limit: number | null): Set<string> | null {
  if (limit === null) return null;
  const queue = byQueue(runs);
  const candidates = runs.filter((run) => !run.archivedAt && !run.parent && !isPipeline(run) && isActive(run) && !isPaused(run) && runDependencyWait(run) === null).sort((a, b) => Number(hasStarted(b)) - Number(hasStarted(a)) || queue(a, b));
  const admitted = new Set<string>();
  for (const run of candidates) if (admitted.size < limit) admitted.add(run.id);
  return admitted;
}

/** The providers a run's agent steps start on (the primary target of each step's chain; a step with no provider uses `fallbackProvider`). */
export function runProviders(run: Run, fallbackProvider: string): string[] {
  const providers = new Set<string>();
  for (const step of run.playbook.steps) {
    if (step.kind !== "agent") continue;
    const status = run.steps[step.id]?.status;
    if (status === "completed" || status === "skipped") continue;
    providers.add(step.agent.provider ?? fallbackProvider);
  }
  return [...providers];
}

/** The hold the global limits put on `run` wanting to start a step now, or null. `reserved` are steps already being started. */
export function limitVerdict(run: Run, runs: Run[], config: Pick<RateLimitsConfig, "steps" | "playbooks">, reserved: number): HoldVerdict | null {
  const admitted = admittedRunIds(runs, config.playbooks);
  let owner = run;
  const seen = new Set([run.id]);
  while (owner.parent) {
    const parent = runs.find((candidate) => candidate.id === owner.parent?.runId);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    owner = parent;
  }
  if (admitted && !admitted.has(owner.id) && !Object.values(run.steps).some((state) => state.status === "running")) {
    return { kind: "playbooks", reason: `playbook limit reached: ${config.playbooks} run${config.playbooks === 1 ? "" : "s"} at a time; this run waits until one ends or the limit rises`, provider: null, window: null, retryAt: null };
  }
  if (config.steps !== null && runningStepCount(runs) + reserved >= config.steps) {
    return { kind: "steps", reason: `step limit reached: ${config.steps} step${config.steps === 1 ? "" : "s"} running at a time; the next step starts when one ends`, provider: null, window: null, retryAt: null };
  }
  return null;
}
