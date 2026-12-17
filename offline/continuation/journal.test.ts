import { expect, it } from "vitest";
import { activity, assess, conversation, guarantees, type Host } from "./eligibility";
import { cycle, fixture, host, raw, reservation, setup, tick } from "./harness";
import { lookupResult, matchesReceipt } from "./receipt";

const who = { id: "conversation", agent: "worker", owner: "interactive", projectId: "project", workspaceId: "sample" };
const idle = () => conversation({ ...who, sequence: 7, state: "idle" });
const prompt = () => conversation({ ...who, sequence: 8, state: "message", messageId: "incoming" });
function queued(state: "idle" | "stopped" | "collected" = "idle") {
  let c = conversation({ ...who, sequence: 7, state });
  const x = setup(() => c);
  expect(x.db.park(cycle, tick(7))).toEqual([]);
  expect(x.db.read(cycle).phase).toBe("parked");
  expect(x.db.reconcile(cycle, tick(8)).request).toBeUndefined();
  c = prompt();
  x.h.snapshotRevision = 12;
  const queued = x.db.reconcile(cycle, tick(9));
  expect(queued.phase).toBe("queued");
  expect(x.peer.reconcile(cycle, tick(9))).toEqual(queued);
  return x;
}

function reserved() {
  const x = queued();
  expect(x.db.reserve(reservation, tick(10)).phase).toBe("reserved");
  return x;
}

it.each(["idle", "collected", "stopped"] as const)("returns a %s conversation only for a new message", state => {
  const x = queued(state);
  x.db.reserve(reservation, tick(10));
  x.bind();
  x.admit();
  expect(x.db.reconcile(cycle, tick(11)).grant).toEqual(fixture);
  const once = x.db.claim(cycle, tick(12))!;
  const operation = once(tick(13))!;
  expect(operation).toEqual(expect.any(String));
  expect(once(tick(13))).toBeUndefined();
  x.authority.delivered = () => ({ operation, receiptId: "effect" });
  expect(x.peer.reconcile(cycle, tick(14)).phase).toBe("settled");
});

it.each(["archived", "busy", "unknown", "safety-stop", "message"] as const)("holds %s without a new durable turn", state => {
  const consumer = conversation({ ...who, sequence: 7, state });
  expect(assess({ consumer, host: host() }, tick(8)).veto).toContain("conversation not resumable");
});

it("requires optional host support and rejects unsupported versions and expired authority", () => {
  const consumer = idle();
  for (const h of [undefined, { ...host(), version: 2 } as unknown as Host, { ...host(), validUntil: tick(8) }]) {
    expect(assess({ consumer, host: h }, tick(8)).veto).toContain("unsupported or expired host");
  }
  expect(assess({ consumer: prompt() }, tick(9)).action).toBeNull();
});

it.each(guarantees)("missing %s keeps the workspace resident and vetoes demand", key => {
  const h = host();
  delete h.guarantees[key];
  expect(assess({ consumer: idle(), host: h }, tick(7)).resident).toContain("missing " + key);
  expect(assess({ consumer: prompt(), host: h }, tick(9)).action).toBeNull();
});

it.each(activity)("requires positive idle evidence for %s", key => {
  for (const value of ["active", "unknown", undefined] as const) {
    const h = host();
    h.activity[key] = value;
    expect(assess({ consumer: idle(), host: h }, tick(7)).resident).toEqual([key + (value === "active" ? " active" : " unknown")]);
  }
});

it("accepts the exact wire fixture irrespective of field order", () => {
  expect(matchesReceipt(raw, fixture)).toBe(true);
  expect(matchesReceipt(JSON.stringify(Object.fromEntries(Object.entries(fixture).reverse())), fixture)).toBe(true);
  const opaque = { ...fixture, writerId: '5 "x": 1' };
  expect(matchesReceipt(JSON.stringify(opaque), opaque)).toBe(true);
});

it.each(Object.keys(fixture))("rejects a missing, duplicated, null or different %s", key => {
  const value = fixture[key as keyof typeof fixture];
  const duplicate = raw.replace("{", '{"' + key + '":' + JSON.stringify(value) + ',');
  for (const wire of [duplicate, ...[null, undefined, "", 0, typeof value === "number" ? value + 1 : value + "-other"]
    .map(v => JSON.stringify({ ...fixture, [key]: v }))]) {
    expect(matchesReceipt(wire, fixture)).toBe(false);
    if (!["receiptId", "writerId"].includes(key) || wire === duplicate) {
      expect(lookupResult('{"status":"bound","receipt":' + wire + '}', reservation).status).toBe("unknown");
    }
  }
});

it("rejects malformed, extended, fractional and rounded wire values and ambiguous absence", () => {
  for (const wire of [raw.replace("{", '{"extra":1,'), raw.replace("{", '{"\\u0076ersion":"bad",'),
    ...["-1", "3.1", "3.0000000000000001", "3e0", "9007199254740992"].map(n => raw.replace(': 3,', ': ' + n + ','))]) {
    expect(lookupResult('{"status":"bound","receipt":' + wire + '}', reservation).status).toBe("unknown");
  }
  for (const wire of ["", "null", raw, '{"status":"absent","receipt":null}', '{"status":"bound","status":"absent"}']) {
    expect(lookupResult(wire, reservation)).toEqual({ status: "unknown" });
  }
});

it("serializes competing capacity offers and accepts one authoritative writer on lost reply", () => {
  const x = reserved();
  const other = { ...reservation, reservationId: "other" };
  expect(x.peer.reserve(other, tick(11)).reservation).toEqual(reservation);
  expect(x.peer.reconcile(cycle, tick(11), raw).grant).toBeUndefined();
  x.bind();
  x.admit();
  const rival = JSON.stringify({ ...fixture, writerId: "second" });
  expect(x.peer.reconcile(cycle, tick(11), rival).grant).toBeUndefined();
  x.restart();
  const grant = x.db.reconcileAll(tick(11))[0]!;
  expect(grant.grant).toEqual(fixture);
  expect(x.peer.reconcile(cycle, tick(11), raw)).toEqual(grant);
  x.bind({ ...fixture, writerId: "second" });
  expect(x.db.claim(cycle, tick(12))).toBeUndefined();
  expect(x.db.read(cycle).grant).toEqual(fixture);
});

it("pins the first binding while admission is unavailable and rejects a conflicting absence or writer", () => {
  const x = reserved();
  x.bind();
  expect(x.db.reconcile(cycle, tick(11), raw).grant).toBeUndefined();
  x.restart();
  x.authority.lookup = () => '{"status":"absent"}';
  expect(x.peer.reconcile(cycle, tick(12)).reservation).toEqual(reservation);
  const rival = { ...fixture, writerId: "replacement" };
  x.bind(rival);
  x.admit(rival);
  expect(x.db.reconcile(cycle, tick(13)).grant).toBeUndefined();
  x.bind();
  x.admit();
  expect(x.db.reconcile(cycle, tick(14)).grant).toEqual(fixture);
});

it.each(["unavailable", "exception", "missing term", "provider term", "uncommitted", "read ID", "time",
  "receipt", "reservation", "request", "action", "intent", "missing readiness"])(
  "rejects invalid current admission evidence at every boundary (%s)", fault => {
    const x = reserved();
    x.bind();
    x.admit();
    const good = x.authority.admission!;
    const bad: typeof good = query => {
      const proof = structuredClone(good(query)!);
      switch (fault) {
        case "exception": throw new Error();
        case "missing term": Reflect.deleteProperty(proof, "admissionTerm"); break;
        case "provider term": proof.admissionTerm = fixture.providerTerm; break;
        case "uncommitted": Object.assign(proof, { committed: false }); break;
        case "read ID": proof.readId = "stale"; break;
        case "time": proof.checkedAt--; break;
        case "receipt": proof.grant.receiptId = "other"; break;
        case "reservation": proof.grant.reservationId = "other"; break;
        case "request": proof.ready.requestId = "other"; break;
        case "action": proof.ready.actionKey = "other"; break;
        case "intent": proof.ready.intent = "other"; break;
        case "missing readiness": Reflect.deleteProperty(proof, "ready"); break;
      }
      return proof;
    };
    const missing = fault === "unavailable" ? undefined : bad;
    x.authority.admission = missing;
    expect(x.db.reconcile(cycle, tick(11)).grant).toBeUndefined();
    x.authority.admission = good;
    expect(x.db.reconcile(cycle, tick(11)).phase).toBe("ready");
    x.authority.admission = missing;
    expect(x.peer.claim(cycle, tick(12))).toBeUndefined();
    x.authority.admission = good;
    const send = x.db.claim(cycle, tick(12))!;
    x.authority.admission = missing;
    expect(send(tick(13))).toBeUndefined();
    x.authority.admission = good;
    expect(send(tick(13))).toBeUndefined();
    expect(x.peer.claim(cycle, tick(14))).toBeUndefined();
  });

it("requires a fresh read even for the same action and timestamp", () => {
  const x = reserved();
  x.bind();
  x.admit();
  const current = x.authority.admission!;
  let saved: ReturnType<typeof current>;
  x.authority.admission = query => saved ??= current(query);
  expect(x.db.reconcile(cycle, tick(11)).phase).toBe("ready");
  expect(x.peer.claim(cycle, tick(11))).toBeUndefined();
  saved = undefined;
  const send = x.db.claim(cycle, tick(11))!;
  expect(send(tick(11))).toBeUndefined();
});

it("holds an open reservation on missing or uncertain evidence and releases only fenced absence", () => {
  const x = reserved();
  for (const response of [undefined, () => { throw new Error(); }, () => '{"status":"unknown"}',
    () => JSON.stringify({ status: "bound", receipt: { ...fixture, providerTerm: 2 } })]) {
    x.authority.lookup = response;
    const s = x.db.reconcile(cycle, tick(11));
    expect(s.reservation).toEqual(reservation);
    expect(s.grant).toBeUndefined();
    expect(s.reasons).toContain("binding unresolved");
  }
  x.authority.lookup = () => '{"status":"absent"}';
  expect(x.db.reconcile(cycle, tick(11)).reservation).toBeUndefined();
  x.bind();
  expect(x.peer.reconcile(cycle, tick(11), raw).phase).toBe("withdrawn");
});

it.each(["ownerId", "ownerGeneration", "agentId", "routeGeneration", "providerTerm", "snapshotRevision", "workspaceGeneration",
  "consumerGeneration", "routeId", "sessionId", "checkpointId", "tree", "watches", "barrierId", "cycleId"] as const)(
  "holds the original reservation on %s drift and refuses stale proof", key => {
    const x = reserved();
    const original = { ...x.h };
    const value = original[key];
    Object.assign(x.h, { [key]: typeof value === "number" ? value + 1 : "other" });
    const lost = x.db.reconcile(cycle, tick(11));
    expect(lost.reservation).toEqual(reservation);
    expect(lost.grant).toBeUndefined();
    Object.assign(x.h, original);
    x.bind();
    expect(x.peer.reconcile(cycle, tick(12), raw).grant).toBeUndefined();
  });

it("never clears an invalidated cycle, even with a matching late receipt", () => {
  const x = reserved();
  x.db.demand(cycle);
  x.restart();
  x.bind();
  expect(x.db.reconcile(cycle, tick(11), raw).phase).toBe("withdrawn");
  expect(x.peer.claim(cycle, tick(11))).toBeUndefined();
  expect(x.db.park(cycle, tick(12)).length).toBeGreaterThan(0);
});

it("distinguishes an invalid cycle from a fresh return and refuses the old offer", () => {
  const x = queued();
  x.db.demand(cycle);
  x.h.cycleId = "cycle-2";
  x.h.snapshotRevision++;
  x.authority.current = () => ({ consumer: idle(), host: x.h });
  expect(x.db.park("cycle-2", tick(10))).toEqual([]);
  x.h.snapshotRevision++;
  x.authority.current = () => ({ consumer: prompt(), host: x.h });
  const next = x.db.reconcile("cycle-2", tick(11));
  expect(next.request!.requestId).not.toBe(fixture.requestId);
  expect(x.db.reserve({ ...reservation, cycleId: "cycle-2" }, tick(11)).reservation).toBeUndefined();
  const second = { ...next.request!, reservationId: "reservation-2" };
  x.db.reserve(second, tick(11));
  x.bind();
  expect(x.db.reconcile("cycle-2", tick(12), raw).grant).toBeUndefined();
  const current = { ...fixture, ...second, writerId: "writer-c", receiptId: "receipt-2" };
  x.bind(current);
  x.admit(current);
  expect(x.db.reconcile("cycle-2", tick(13)).grant).toEqual(current);
});

it("does not mint a second logical send for the same turn in another park cycle", () => {
  const x = reserved();
  x.bind();
  x.admit();
  x.db.reconcile(cycle, tick(11));
  const operation = x.db.claim(cycle, tick(12))!(tick(13))!;
  x.authority.delivered = () => ({ operation, receiptId: "effect" });
  expect(x.peer.reconcile(cycle, tick(14)).phase).toBe("settled");
  x.h.cycleId = "later";
  x.h.snapshotRevision++;
  x.authority.current = () => ({ consumer: { ...idle(), sequence: 9 }, host: x.h });
  expect(x.peer.park("later", tick(15))).toEqual([]);
  x.h.snapshotRevision++;
  x.authority.current = () => ({ consumer: { ...prompt(), sequence: 10 }, host: x.h });
  expect(x.db.reconcile("later", tick(16)).reasons).toContain("action already claimed");
});

it("retains the original pending obligation across observer failure without a fallback", () => {
  const x = queued();
  const original = x.db.read(cycle);
  const current = x.authority.current;
  x.authority.current = () => { throw new Error("timeout"); };
  expect(x.db.reserve(reservation, tick(10)).reservation).toBeUndefined();
  x.restart();
  expect(x.db.reconcileAll(tick(11))[0]?.reasons).toContain("authority unavailable");
  x.authority.current = current;
  expect(x.db.reconcile(cycle, tick(12))).toEqual(original);
  x.h.routeId = "fallback";
  expect(x.peer.reconcile(cycle, tick(12)).phase).toBe("withdrawn");
});

it("rejects a stale reservation and a second live cycle for the workspace", () => {
  const x = queued();
  expect(x.db.reserve({ ...reservation, providerTerm: 2 }, tick(10)).reservation).toBeUndefined();
  x.authority.current = () => ({ consumer: idle(), host: { ...x.h, cycleId: "other" } });
  expect(x.peer.park("other", tick(10))).toContain("cycle already used or workspace occupied");
});

it.each(["authorized", "quota", "slots", "dependencies", "approval", "expiry", "session", "worker",
  "unknown", "cancel", "wrong receipt", "revision", "term", "owner"] as const)(
  "rechecks %s at the last send boundary", problem => {
    const x = reserved();
    x.bind();
    x.admit();
    x.db.reconcile(cycle, tick(11));
    const send = x.db.claim(cycle, tick(12))!;
    switch (problem) {
      case "approval": x.h.approval!.reference = "modified"; break;
      case "expiry": x.h.approval!.validUntil = tick(13); break;
      case "session": x.h.restoredSessionId = "new"; break;
      case "worker": x.h.restoredAgentId = "new"; break;
      case "unknown": x.authority.lookup = undefined; break;
      case "cancel": x.peer.demand(cycle); break;
      case "wrong receipt": x.bind({ ...fixture, receiptId: "other" }); break;
      case "revision": x.h.snapshotRevision++; break;
      case "term": x.h.providerTerm++; break;
      case "owner": x.h.ownerGeneration++; break;
      default: x.h.admission![problem] = false;
    }
    expect(send(tick(13))).toBeUndefined();
    x.restart();
    expect(x.db.claim(cycle, tick(14))).toBeUndefined();
  });

it("cannot reconstruct a volatile send right or infer settlement from uncertain evidence", () => {
  const x = reserved();
  x.bind();
  x.admit();
  x.restart();
  expect(x.db.reconcileAll(tick(11))[0]?.phase).toBe("ready");
  x.restart();
  expect(x.db.claim(cycle, tick(12))).toBeTypeOf("function");
  x.restart();
  for (const effect of [undefined, { operation: "other", receiptId: "effect" },
    { operation: x.db.read(cycle).operation!, receiptId: "" }]) {
    x.authority.delivered = () => effect;
    expect(x.db.reconcileAll(tick(13))[0]?.reasons).toContain("delivery unresolved");
    expect(x.peer.claim(cycle, tick(13))).toBeUndefined();
  }
});

it("blocks an unverified session after grant and requires the original binding at claim", () => {
  const x = reserved();
  x.bind();
  x.admit();
  x.h.restoredSessionId = undefined;
  const initial = x.db.reconcile(cycle, tick(11));
  expect(initial.phase).toBe("reserved");
  expect(initial.reasons).toContain("exact session not verified");
  expect(x.peer.reconcile(cycle, tick(11), raw)).toEqual(initial);
  expect(x.db.claim(cycle, tick(12))).toBeUndefined();
  x.h.restoredSessionId = fixture.sessionId;
  x.authority.lookup = () => '{"status":"unknown"}';
  expect(x.db.claim(cycle, tick(12))).toBeUndefined();
  expect(x.db.read(cycle).reservation).toEqual(reservation);
});

it("accepts a provider proof for verified rebuildable data without changing demand", () => {
  const h = host();
  const before = assess({ consumer: prompt(), host: h }, tick(9));
  h.retention!.policy = "verified-rebuildable-only";
  expect(assess({ consumer: idle(), host: h }, tick(7)).resident).toEqual([]);
  expect(assess({ consumer: prompt(), host: h }, tick(9))).toEqual(before);
  for (const proof of [undefined, { ...h.retention!, essential: "unknown" as const },
    { ...h.retention!, checkpointId: "wrong" }]) {
    const snapshot = { host: { ...h, retention: proof } };
    expect(assess({ consumer: idle(), ...snapshot }, tick(8)).resident).toContain("unverified retention");
    expect(assess({ consumer: prompt(), ...snapshot }, tick(9)).action).toBeNull();
  }
});

it("never substitutes another agent for the conversation", () => {
  const h = { ...host(), agentId: "replacement" };
  expect(assess({ consumer: idle(), host: h }, tick(7)).resident).toContain("agent mismatch");
  expect(assess({ consumer: prompt(), host: h }, tick(9)).action).toBeNull();
});

it("keeps a transiently inadmissible turn and fences its old offers", () => {
  const x = queued();
  x.h.admission!.quota = false;
  x.h.snapshotRevision++;
  expect(x.db.reconcile(cycle, tick(10)).request).toBeUndefined();
  x.restart();
  x.h.admission!.quota = true;
  x.h.snapshotRevision++;
  const back = x.db.reconcileAll(tick(11))[0]!;
  expect(back.eligibleAt).toBe(tick(9));
  expect(back.request!.requestId).not.toBe(fixture.requestId);
  x.h.snapshotRevision++;
  const newer = x.peer.reconcile(cycle, tick(12));
  expect(newer.eligibleAt).toBe(tick(9));
  expect(newer.request!.snapshotRevision).toBe(x.h.snapshotRevision);
  expect(x.db.reserve(reservation, tick(13)).reservation).toBeUndefined();
  expect(x.db.reserve({ ...newer.request!, reservationId: "new" }, tick(13)).phase).toBe("reserved");
});

it("fences an old admission leader without changing a provider receipt or replaying a claim", () => {
  const x = reserved();
  x.bind();
  x.admit();
  x.db.reconcile(cycle, tick(11));
  const send = x.db.claim(cycle, tick(12))!;
  x.h.admissionTerm++;
  x.admit();
  expect(send(tick(13))).toBeUndefined();
  x.restart();
  const held = x.db.reconcileAll(tick(14))[0]!;
  expect(held.grant).toEqual(fixture);
  expect(held.resolution).toBe("lookup original delivery or escalate");
  expect(x.peer.claim(cycle, tick(15))).toBeUndefined();
});

it("reconciles an approval renewal missed between scans without accepting the previous offer", () => {
  const x = queued();
  x.restart();
  x.h.approval = { reference: "reauthorized", validUntil: tick(28) };
  x.h.snapshotRevision += 2;
  const fresh = x.db.reconcileAll(tick(21))[0]!;
  expect(fresh.phase).toBe("queued");
  expect(fresh.eligibleAt).toBe(tick(9));
  expect(fresh.request!.requestId).not.toBe(fixture.requestId);
  expect(x.peer.reserve(reservation, tick(21)).reservation).toBeUndefined();
  expect(x.db.reserve({ ...fresh.request!, reservationId: "fresh" }, tick(22)).phase).toBe("reserved");
});
