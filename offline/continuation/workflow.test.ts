import { resolve } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { cancelRun, completeStep, decideGate, endTurn, newRun, pauseRun, recordReport,
  releaseDelayed, requestGate, resumeRun, startAttempt } from "../../server/engine";
import { loadPlaybooks } from "../../server/loader";
import type { Playbook, Run } from "../../shared/types";
import { assess } from "./eligibility";
import { cycle, fixture, host, raw, reservation, setup, tick } from "./harness";
import { workflow } from "./workflow";

let pr: Playbook;
let capability: Playbook;
beforeAll(async () => {
  const { entries } = await loadPlaybooks(resolve(__dirname, "../../examples"));
  pr = entries.find(e => e.id === "pr")!.playbook!;
  capability = entries.find(e => e.id === "capability")!.playbook!;
});

const iso = (t: number) => new Date(tick(t)).toISOString();
function run(count = 1) {
  const playbook = structuredClone(pr);
  const template = capability.steps.find(s => s.id === "approve")!;
  const gates = Array.from({ length: count }, (_, n) =>
    ({ ...template, id: "approval" + n, needs: [], on: {} }));
  playbook.steps[0]!.needs = gates.map(g => g.id);
  playbook.steps.unshift(...gates);
  const r = newRun({
    id: "run", inputs: { request: "synthetic" }, playbook, workspaceId: "sample",
    projectId: "project", branch: "topic", managerAgentId: "manager", now: iso(1), workspaceDir: "/tree",
    worktree: { path: "/tree", branch: "topic", base: "main", baseSha: "base", state: "active",
      linked: [], workspaceSnapshot: "original" },
  });
  for (const gate of gates) requestGate(r, gate.id, "secret question", iso(2));
  return r;
}

function answer(r: Run, n = 0, decision = "approved") {
  return decideGate(r, r.gates[n]!.id,
    { by: "reviewer", decision, comment: "secret answer", via: "panel", now: iso(9) });
}

const inspect = (r: Run, h = host()) => assess({ consumer: workflow(r), host: h }, tick(8));

it("waits for terminal, gate and pause, recovers a lost event and settles one original continuation", () => {
  const r = run();
  pauseRun(r, iso(3));
  const x = setup(() => workflow(r));
  x.h.activity.terminals = "active";
  expect(x.db.park(cycle, tick(5))).toContain("terminals active");
  x.h.activity.terminals = "idle";
  x.h.lastActivity = tick(6);
  expect(x.db.park(cycle, tick(6))).toContain("activity grace");
  x.h.retired = false;
  expect(x.db.park(cycle, tick(7))).toContain("no retired checkpoint");
  x.h.retired = true;
  expect(x.db.park(cycle, tick(8))).toEqual([]);
  expect(answer(r).alreadyDecided).toBe(false);
  x.h.snapshotRevision++;
  const waiting = x.db.reconcile(cycle, tick(9));
  expect(waiting.phase).toBe("parked");
  expect(waiting.reasons).toContain("manual pause");
  expect(answer(r).alreadyDecided).toBe(true);
  x.restart();
  expect(x.db.reconcileAll(tick(10))[0]).toEqual(waiting);
  resumeRun(r, iso(11));
  x.h.snapshotRevision++;
  x.h.eventSequence = 47;
  const saved = structuredClone(r);
  const queued = x.db.reconcileAll(tick(11))[0]!;
  expect(queued.phase).toBe("queued");
  expect(queued.eventSequence).toBe(47);
  for (const _hint of [47, 47, 46]) expect(x.peer.reconcile(cycle, tick(12))).toEqual(queued);
  expect(x.db.reserve(reservation, tick(12)).phase).toBe("reserved");
  expect(x.peer.reconcile(cycle, tick(13)).grant).toBeUndefined();
  x.bind();
  x.admit();
  expect(x.db.reconcile(cycle, tick(14), raw).grant).toEqual(fixture);
  const send = x.peer.claim(cycle, tick(15))!;
  expect(x.db.claim(cycle, tick(15))).toBeUndefined();
  const destination = [send(tick(16)), send(tick(16))].filter(Boolean);
  expect(destination).toEqual([expect.any(String)]);
  x.restart();
  expect(x.db.reconcileAll(tick(17))[0]?.reasons).toContain("delivery unresolved");
  x.authority.delivered = () => ({ operation: destination[0]!, receiptId: "effect" });
  const settled = x.db.reconcileAll(tick(17))[0]!;
  expect(settled.phase).toBe("settled");
  expect(settled.settlement).toBe("effect");
  expect(x.peer.reconcile(cycle, tick(18), raw)).toEqual(settled);
  expect(x.db.reconcileAll(tick(18))).toEqual([]);
  expect(JSON.stringify(settled)).not.toContain("secret");
  expect(r).toEqual(saved);
});

it.each(["lookup", "claim", "send"] as const)(
  "holds at %s when admission withholds the action despite positive host facts and a durable bind", boundary => {
    const r = run();
    const x = setup(() => workflow(r));
    expect(x.db.park(cycle, tick(8))).toEqual([]);
    answer(r);
    x.h.snapshotRevision = 12;
    const queued = x.db.reconcile(cycle, tick(11));
    x.db.reserve(reservation, tick(14));
    for (const t of [14, 15]) expect(x.db.reconcile(cycle, tick(t)).grant).toBeUndefined();
    x.bind();
    x.admit();
    const current = x.authority.admission!;
    let allowed = boundary !== "lookup";
    x.authority.admission = query => allowed ? current(query) : undefined;
    const initial = x.db.reconcile(cycle, tick(16), raw);
    if (boundary === "lookup") {
      expect(initial.phase).toBe("reserved");
      expect(initial.grant).toBeUndefined();
      expect(initial.reasons).toContain("admission unresolved");
      x.restart();
      expect(x.peer.claim(cycle, tick(16))).toBeUndefined();
      allowed = true;
      expect(x.db.reconcileAll(tick(17))[0]).toMatchObject({
        phase: "ready", request: queued.request, reservation, grant: fixture,
      });
      return;
    }
    expect(initial.phase).toBe("ready");
    allowed = boundary !== "claim";
    const send = x.peer.claim(cycle, tick(17));
    if (boundary === "claim") {
      expect(send).toBeUndefined();
      expect(x.db.read(cycle).operation).toBeUndefined();
      expect(x.db.read(cycle).phase).toBe("reserved");
    } else {
      allowed = false;
      expect(send!(tick(18))).toBeUndefined();
      allowed = true;
      expect(send!(tick(18))).toBeUndefined();
      x.restart();
      expect(x.db.claim(cycle, tick(19))).toBeUndefined();
      expect(x.db.read(cycle).resolution).toBe("lookup original delivery or escalate");
    }
    expect(x.db.read(cycle).grant).toEqual(fixture);
    expect(x.db.read(cycle).gates).toEqual(queued.gates);
  });

it("keeps a second gate pending across unpause, late hints and duplicate decisions", () => {
  const r = run(2);
  pauseRun(r, iso(3));
  const x = setup(() => workflow(r));
  expect(x.db.park(cycle, tick(8))).toEqual([]);
  resumeRun(r, iso(9));
  expect(resumeRun(r, iso(9))).toBe(false);
  x.h.snapshotRevision++;
  expect(x.db.reconcile(cycle, tick(9), raw).request).toBeUndefined();
  answer(r);
  x.h.snapshotRevision++;
  const first = x.db.reconcile(cycle, tick(9));
  expect(first.reasons).toContain("pending gate");
  expect(first.request).toBeUndefined();
  expect(r.gates.map(g => g.status)).toEqual(["approved", "pending"]);
  answer(r, 1);
  x.h.snapshotRevision++;
  expect(x.db.reconcile(cycle, tick(10)).phase).toBe("queued");
});

it("lets only the engine release a durable delay after a missed timer", () => {
  const r = run(0);
  Object.assign(r.steps.investigate!, { status: "pending", waitUntil: iso(12) });
  const x = setup(() => workflow(r));
  expect(x.db.park(cycle, tick(8))).toEqual([]);
  expect(x.db.reconcile(cycle, tick(11)).phase).toBe("parked");
  x.restart();
  expect(x.db.reconcileAll(tick(12))[0]?.request).toBeUndefined();
  expect(releaseDelayed(r, iso(12)).ready).toEqual(["investigate"]);
  x.h.snapshotRevision++;
  expect(x.db.reconcileAll(tick(12))[0]?.phase).toBe("queued");
});

it("drains a paused worker and its report before eligibility, without adding an attempt", () => {
  const r = run(0);
  startAttempt(r, "investigate", { agentId: "worker", brief: "work", now: iso(2), readonlySnapshot: null });
  pauseRun(r, iso(3));
  expect(inspect(r).resident).toContain("step:running");
  recordReport(r, "worker", { outcome: "success", summary: "ok", outputs: { plan: "done" } }, iso(4));
  endTurn(r, "worker", { turnEnd: "completed", lastMessage: null, now: iso(5) });
  expect(inspect(r).resident).toContain("step:reported");
  completeStep(r, "investigate", { outcome: "success", now: iso(6) });
  const x = setup(() => workflow(r));
  expect(x.db.park(cycle, tick(8))).toEqual([]);
  resumeRun(r, iso(9));
  x.h.snapshotRevision++;
  expect(x.db.reconcile(cycle, tick(9)).phase).toBe("queued");
  expect(r.steps.investigate!.attempts).toHaveLength(1);
  expect(r.steps.implement!.attempts).toHaveLength(0);
});

it("does not turn a terminal answer into demand", () => {
  const r = run();
  const x = setup(() => workflow(r));
  expect(x.db.park(cycle, tick(8))).toEqual([]);
  answer(r, 0, "rejected");
  expect(r.status).toBe("failed");
  x.h.snapshotRevision++;
  expect(x.db.reconcile(cycle, tick(9)).phase).toBe("withdrawn");
  expect(answer(r).alreadyDecided).toBe(true);
  expect(r.steps.investigate!.attempts).toHaveLength(0);
});

it("requires a real gate transition and recovers it after loss of every hint", () => {
  const r = run();
  const x = setup(() => workflow(r));
  expect(x.db.park(cycle, tick(8))).toEqual([]);
  x.restart();
  expect(x.db.reconcileAll(tick(8))[0]?.request).toBeUndefined();
  answer(r);
  x.h.snapshotRevision += 2;
  x.restart();
  const queued = x.db.reconcileAll(tick(9))[0]!;
  expect(queued.phase).toBe("queued");
  x.restart();
  expect(x.db.reconcileAll(tick(11))).toEqual([queued]);
  expect(r.gates).toHaveLength(1);
});

it.each(["running", "ready", "reported", "queued", "waiting"] as const)("a %s sibling vetoes a quiet gate", status => {
  const r = run();
  r.steps.investigate!.status = status;
  expect(inspect(r).resident.length).toBeGreaterThan(0);
});

it.each(["permission", "manager_question", "admission"] as const)("rejects live %s gates", kind => {
  const r = run();
  r.gates[0]!.kind = kind;
  expect(inspect(r).resident).toContain("live " + kind);
});

it("requires a human decider, external manager and no work in progress, even on a pause", () => {
  const r = run();
  pauseRun(r, iso(3));
  r.gates[0]!.decider = { by: "manager" };
  r.after.check = { status: "running", startedAt: iso(3), endedAt: null, detail: null };
  r.managerRecoveryPrompt = "pending";
  r.inbox.push("report");
  expect(inspect(r, { ...host(), externalManager: false }).resident).toEqual(expect.arrayContaining([
    "non-human decider", "manager in workspace or unknown", "after-task running", "manager attention pending",
    "manager unavailable",
  ]));
  expect(r.managerAgentId).toBe("manager");
});

it("preserves a safety pause and report despite an answer and a grant hint", () => {
  const r = run();
  const x = setup(() => workflow(r));
  expect(x.db.park(cycle, tick(8))).toEqual([]);
  answer(r);
  pauseRun(r, iso(9), { agentId: "worker", stepId: "investigate" });
  r.steps.investigate!.status = "reported";
  x.h.snapshotRevision++;
  const saved = structuredClone(r);
  expect(inspect(r).resident).toContain("provider safety stop");
  expect(x.db.reconcile(cycle, tick(10), raw).phase).toBe("withdrawn");
  expect(r).toEqual(saved);
});

it.each(["completed", "failed", "canceled", "archived", "transfer", "gate missing", "changed answer",
  "tree changed", "decision incomplete", "script active", "held", "manual review", "rate hold"])(
  "vetoes %s before dispatch and preserves prior evidence", reason => {
    const r = run();
    const x = setup(() => workflow(r));
    expect(x.db.park(cycle, tick(8))).toEqual([]);
    answer(r);
    x.h.snapshotRevision = 12;
    x.db.reconcile(cycle, tick(9));
    x.db.reserve(reservation, tick(10));
    x.bind();
    x.admit();
    x.db.reconcile(cycle, tick(11));
    const send = x.db.claim(cycle, tick(12))!;
    switch (reason) {
      case "completed": case "failed": r.status = reason; break;
      case "canceled": cancelRun(r, "ended", iso(13)); break;
      case "archived": r.archivedAt = iso(13); break;
      case "transfer": r.managerAgentId = "replacement"; break;
      case "gate missing": r.gates = []; break;
      case "changed answer": r.gates[0]!.comment = "different"; break;
      case "tree changed": r.worktree!.path += "/new"; break;
      case "decision incomplete": r.gates[0]!.decidedAt = null; break;
      case "script active": r.steps.review!.status = "running"; break;
      case "held": r.held.push("investigate"); break;
      case "manual review": r.gates[0]!.status = "pending"; r.status = "waiting_gate"; break;
      case "rate hold": r.rateHold = {} as Run["rateHold"]; break;
    }
    const before = structuredClone(r);
    expect(send(tick(13))).toBeUndefined();
    expect(x.db.read(cycle).grant).toEqual(fixture);
    expect(x.peer.claim(cycle, tick(14))).toBeUndefined();
    expect(r).toEqual(before);
  });

it("does not grant a deferred gate, an invalid decider or a competing interactive session", () => {
  const r = run();
  pauseRun(r, iso(3));
  r.gates[0]!.deferral = { reason: "later", condition: { kind: "manual", note: "" }, remindAt: null, deferredAt: iso(3),
    deferredBy: "human", returnedAt: null, returnedBy: null, returnNote: null };
  const x = setup(() => workflow(r));
  expect(x.db.park(cycle, tick(8))).toEqual([]);
  expect(x.db.reconcile(cycle, tick(9)).request).toBeUndefined();
  x.h.activity.terminals = "active";
  expect(x.db.reconcile(cycle, tick(10)).phase).toBe("withdrawn");
  expect(r.pausedAt).toBe(iso(3));
  expect(r.gates[0]?.status).toBe("pending");
  answer(r);
  r.gates[0]!.decidedVia = "manager";
  expect(inspect(r).veto).toContain("invalid decider");
});

it.each(["decider", "escalation", "target", "summary", "details", "decider agent"])("keeps the original gate %s immutable", change => {
  const r = run();
  const x = setup(() => workflow(r));
  expect(x.db.park(cycle, tick(8))).toEqual([]);
  answer(r);
  const gate = r.gates[0]!;
  if (change === "decider") {
    gate.decider = { by: "manager" };
    gate.decidedVia = "manager";
  } else if (change === "escalation") gate.escalated = "changed";
  else if (change === "summary") gate.summary = "different";
  else if (change === "details") gate.details = "different";
  else if (change === "decider agent") gate.deciderAgentId = "different";
  else gate.gotoTarget = "different";
  x.h.snapshotRevision++;
  expect(x.db.reconcile(cycle, tick(9)).phase).toBe("withdrawn");
});
