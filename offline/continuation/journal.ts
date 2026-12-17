import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { assess, digest, identifier, type Host, type Snapshot, type Subject } from "./eligibility";
import { lookupResult, matchesReceipt, type Receipt, type Reservation, type ReturnRequested } from "./receipt";

/** Synchronous, synthetic reads under one simulated host barrier. No effect APIs. */
export interface Authority {
  current(cycleId: string): Snapshot | undefined;
  lookup?(reservation: Reservation): string;
  /** Read the open committed allocation and exact eligible action under the same barrier.
   * Return the receipt verified during this read. Uncertain evidence yields undefined. */
  admission?(query: { requestId: string; reservationId: string; readId: string; now: number }): {
    readId: string;
    checkedAt: number;
    admissionTerm: number;
    committed: true;
    grant: Receipt;
    ready: { requestId: string; actionKey: string; intent: string };
  } | undefined;
  delivered?(operation: string): { operation: string; receiptId: string } | undefined;
}

interface Cycle {
  cycleId: string;
  binding: string;
  gates: Subject["gates"];
  parkedAtSequence: number;
  parkedAtRevision: number;
  revision: number;
  term: number;
  sequence: number;
  eventSequence: number;
  fingerprint: string;
  phase: "parked" | "queued" | "reserved" | "ready" | "claimed" | "settled" | "withdrawn";
  reasons: string[];
  actionKey?: string;
  intent?: string;
  eligibleAt?: number;
  resolution?: "lookup original delivery or escalate";
  request?: ReturnRequested;
  reservation?: Reservation;
  pendingBinding?: Receipt;
  grant?: Receipt;
  claimTerm?: number;
  operation?: string;
  settlement?: string;
}

type Input =
  | { kind: "observe"; receipt?: string }
  | { kind: "reserve"; reservation: Reservation }
  | { kind: "claim" }
  | { kind: "dispatch"; operation: string }
  | { kind: "invalidate" };

function binding(c: Subject, h: Host) {
  return digest([h.server, c.projectId, c.workspaceId, h.workspaceGeneration, c.kind, c.id, h.consumerGeneration,
    c.binding, c.owner, h.ownerId, h.ownerGeneration, h.routeId, h.routeGeneration, h.tree, h.agentId, h.sessionId, h.watches,
    h.retention?.policy, h.checkpointId, h.cycleId, h.barrierId]);
}

function request(c: Subject, h: Host, requestId: string): ReturnRequested {
  return {
    workspaceId: c.workspaceId, cycleId: h.cycleId, ownerId: h.ownerId, ownerGeneration: h.ownerGeneration,
    routeId: h.routeId, routeGeneration: h.routeGeneration, providerTerm: h.providerTerm, barrierId: h.barrierId,
    snapshotRevision: h.snapshotRevision, checkpointId: h.checkpointId, sessionId: h.sessionId, requestId,
  };
}

function preserves(previous: Cycle, c: Subject, h: Host) {
  return binding(c, h) === previous.binding && c.sequence >= previous.sequence &&
    h.snapshotRevision >= previous.revision && h.providerTerm >= previous.term &&
    h.eventSequence >= previous.eventSequence &&
    (h.snapshotRevision > previous.revision || previous.fingerprint === digest(c)) &&
    previous.gates.every(({ id, decision }) => c.gates.some(g => g.id === id && (!decision || g.decision === decision)));
}

function withdraw(c: Cycle, ...reasons: string[]) {
  c.phase = "withdrawn";
  c.reasons = reasons;
  delete c.request;
}

function hold(c: Cycle, reason: string) {
  if (c.phase === "ready") c.phase = "reserved";
  c.reasons = [reason];
  return {};
}

/**
 * Local, file-backed simulation only. All participants share one SQLite journal.
 * Notifications carry no state or authority. A scan on startup or a timer can
 * rediscover every outstanding obligation, including ambiguous delivery.
 */
export class Journal {
  private db: DatabaseSync;

  constructor(file: string, private source: Authority, private nextId: () => string = randomUUID) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS cycles (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, active INTEGER NOT NULL, state TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS exclusive_cycle ON cycles(workspace) WHERE active = 1;
      CREATE TABLE IF NOT EXISTS claimed (action TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY) STRICT;
    `);
  }

  close() { this.db.close(); }

  private atomic<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  read(id: string): Cycle {
    const row = this.db.prepare("SELECT state FROM cycles WHERE id=?").get(id);
    if (!row) throw new Error("Unknown park cycle");
    return JSON.parse(row.state as string);
  }

  /** Requires an already retained, retired checkpoint. Never requests retirement. */
  park(id: string, now: number) {
    return this.atomic(() => {
      const snapshot = this.source.current(id);
      const h = snapshot?.host;
      if (!snapshot || !h || h.cycleId !== id || h.retired !== true) return ["no retired checkpoint"];
      const { resident } = assess(snapshot, now);
      if (resident.length) return resident;
      const c = snapshot.consumer;
      const state: Cycle = {
        cycleId: id, phase: "parked", binding: binding(c, h), gates: c.gates, reasons: [],
        parkedAtSequence: c.sequence, parkedAtRevision: h.snapshotRevision, revision: h.snapshotRevision,
        term: h.providerTerm, sequence: c.sequence, eventSequence: h.eventSequence, fingerprint: digest(c),
      };
      const result = this.db.prepare("INSERT OR IGNORE INTO cycles VALUES (?, ?, 1, ?)")
        .run(id, digest([h.server, c.workspaceId]), JSON.stringify(state));
      return result.changes ? [] : ["cycle already used or workspace occupied"];
    });
  }

  reconcileAll(now: number) {
    return this.db.prepare("SELECT id FROM cycles WHERE active=1").all().map(row => this.reconcile(row.id as string, now));
  }

  reconcile(id: string, now: number, receipt?: string) {
    return this.apply(id, now, { kind: "observe", receipt }).state;
  }

  /** A capacity offer only. It cannot grant, bind or send. */
  reserve(reservation: Reservation, now: number) {
    return this.apply(reservation.cycleId, now, { kind: "reserve", reservation }).state;
  }

  /** An uncontrolled arrival invalidates the cycle permanently. */
  demand(id: string) {
    return this.apply(id, 0, { kind: "invalidate" }).state;
  }

  /** Only the transaction that creates the claim gets this volatile, single-use right. */
  claim(id: string, now: number) {
    const { claim } = this.apply(id, now, { kind: "claim" });
    if (!claim) return undefined;
    let used = false;
    return (at: number) => {
      if (used) return undefined;
      used = true;
      return this.apply(id, at, { kind: "dispatch", operation: claim }).dispatch;
    };
  }

  private apply(id: string, now: number, input: Input) {
    return this.atomic(() => {
      const state = this.read(id);
      const result = this.advance(state, now, input);
      const active = state.phase !== "settled" &&
        (state.phase !== "withdrawn" || !!state.reservation || !!state.operation);
      this.db.prepare("UPDATE cycles SET active=?, state=? WHERE id=?").run(+active, JSON.stringify(state), id);
      return { state, ...result };
    });
  }

  private advance(s: Cycle, now: number, input: Input): { claim?: string; dispatch?: string } {
    if (s.phase === "settled") return {};
    if (input.kind === "invalidate") {
      withdraw(s, "cycle invalidated");
      return {};
    }
    // A restart never reconstructs a send right. Even a negative reply cannot
    // prove that it is safe to send again. Only settle the original operation.
    if (s.operation && input.kind !== "dispatch") {
      const effect = attempt(() => this.source.delivered?.(s.operation!));
      if (effect && effect.operation === s.operation && identifier(effect.receiptId)) {
        s.settlement = effect.receiptId;
        delete s.resolution;
        s.phase = "settled";
        s.reasons = [];
      } else s.reasons = ["delivery unresolved"];
      return {};
    }
    const cut = attempt(() => this.source.current(s.cycleId));
    const h = cut?.host;
    if (!cut || !h) return hold(s, "authority unavailable");
    const c = cut.consumer;
    const { veto, holds, action } = assess(cut, now);
    if (!preserves(s, c, h) || h.retired !== true) withdraw(s, "checkpoint or generation changed");
    else if (veto.length) withdraw(s, ...veto);
    else if (s.phase !== "withdrawn") {
      s.revision = h.snapshotRevision;
      s.term = h.providerTerm;
      s.sequence = c.sequence;
      s.eventSequence = h.eventSequence;
      s.fingerprint = digest(c);
      s.gates = c.gates;
      s.reasons = holds;
      if (!action || c.sequence <= s.parkedAtSequence || h.snapshotRevision <= s.parkedAtRevision) {
        // Before reservation no external bind is possible. Withdraw only the
        // offer and keep the logical wait visible to a later scan.
        if (s.phase === "queued") {
          delete s.request;
          s.phase = "parked";
        } else if (s.reservation) withdraw(s, "eligibility revoked", ...holds);
        return {};
      }
      const intent = digest([s.binding, c.sequence, action, c.gates, h.approval]);
      const key = digest([h.server, c.projectId, c.workspaceId, c.kind, c.id, action]);
      if (s.phase === "queued" && s.request && s.actionKey === key &&
          (intent !== s.intent || !isDeepStrictEqual(s.request, request(c, h, s.request.requestId)))) {
        // A hold and renewal may both have occurred between scans. Preserve
        // the logical wait but never use a capacity offer from the old cut.
        delete s.request;
      }
      if (!s.request) {
        // The same turn/step cannot be claimed again under a fresh physical cycle.
        if (s.actionKey !== key) s.eligibleAt = now;
        s.actionKey = key;
        if (this.db.prepare("SELECT 1 FROM claimed WHERE action=?").get(s.actionKey)) {
          withdraw(s, "action already claimed");
          return {};
        }
        const requestId = this.nextId();
        if (!identifier(requestId)) throw new Error("Missing request identity");
        this.db.prepare("INSERT INTO requests VALUES (?)").run(requestId);
        s.intent = intent;
        s.request = request(c, h, requestId);
        s.phase = "queued";
        return {};
      }
      if (intent !== s.intent || !isDeepStrictEqual(s.request, request(c, h, s.request.requestId))) {
        withdraw(s, "return no longer current");
      }
    }

    const pinned = s.grant ?? s.pendingBinding;
    if (s.phase === "withdrawn") {
      if (s.reservation && !pinned && this.lookup(s.reservation).status === "absent") delete s.reservation;
      return {};
    }
    if (input.kind === "reserve") {
      const { reservationId, ...offered } = input.reservation;
      if (s.phase === "queued" && identifier(reservationId) && isDeepStrictEqual(offered, s.request)) {
        s.reservation = input.reservation;
        s.phase = "reserved";
      }
      return {};
    }
    if (!s.reservation) return {};
    const result = this.lookup(s.reservation);
    if (result.status === "absent" && !pinned) {
      delete s.reservation;
      withdraw(s, "reservation fenced absent");
      return {};
    }
    if (result.status !== "bound" || (pinned && !isDeepStrictEqual(pinned, result.receipt))) {
      return hold(s, "binding unresolved");
    }
    // A durable bind survives an admission hold. Never drop or replace its writer.
    if (!pinned) s.pendingBinding = result.receipt;
    if (input.kind === "observe" && input.receipt !== undefined && !matchesReceipt(input.receipt, result.receipt)) {
      return hold(s, "binding unresolved");
    }
    if (!this.admitted(s, result.receipt, h.admissionTerm, now)) return hold(s, "admission unresolved");
    const firstGrant = !s.grant;
    s.grant ??= result.receipt;
    delete s.pendingBinding;
    if (h.restoredSessionId !== h.sessionId || h.restoredAgentId !== h.agentId) {
      return hold(s, "exact session not verified");
    }
    if (s.phase === "reserved") s.phase = "ready";
    if (firstGrant) return {};
    if (s.phase === "ready" && input.kind === "claim") {
      this.db.prepare("INSERT INTO claimed VALUES (?)").run(s.actionKey!);
      s.operation = digest([s.intent, s.grant]);
      s.claimTerm = h.admissionTerm;
      s.resolution = "lookup original delivery or escalate";
      s.phase = "claimed";
      return { claim: s.operation };
    }
    if (s.phase === "claimed" && input.kind === "dispatch" && s.operation === input.operation &&
        s.claimTerm === h.admissionTerm) {
      return { dispatch: s.operation };
    }
    return {};
  }

  private lookup(reservation: Reservation) {
    const raw = attempt(() => this.source.lookup?.({ ...reservation }));
    return raw ? lookupResult(raw, reservation) : { status: "unknown" as const };
  }

  private admitted(s: Cycle, grant: Receipt, admissionTerm: number, now: number) {
    const { requestId, reservationId } = grant;
    const readId = randomUUID();
    return attempt(() => isDeepStrictEqual(
      this.source.admission?.({ requestId, reservationId, readId, now }),
      { readId, checkedAt: now, admissionTerm, committed: true, grant,
        ready: { requestId, actionKey: s.actionKey, intent: s.intent } },
    )) === true;
  }
}

function attempt<T>(read: () => T): T | undefined {
  try { return read(); } catch { return undefined; }
}
