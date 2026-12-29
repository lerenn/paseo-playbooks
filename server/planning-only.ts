import { createHash } from "node:crypto";
import { isDeferred } from "../shared/gates";
import { isAgentlessAttempt, isManagerless, isPipeline, isTerminal, PlanningOnlySchema, PlaybookSchema, RunDefinitionSchema, scriptAttemptId, type Gate, type PlanningOnly, type Run, type Step } from "../shared/types";
import { note } from "./event-core";

const ENABLED = "planning_only_enabled";
const HELD = "planning_only_held";

function requireProof(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(`Planning only: ${detail}`);
}

// Bind the run, including the actual expanded graph. Parse before hashing so schema
// defaults and property order on first load agree with subsequent snapshot reads.
function binding(run: Run): string {
  return createHash("sha256").update(JSON.stringify([
    run.id, run.createdAt, run.projectId, run.workspaceId, RunDefinitionSchema.parse(run.definition), PlaybookSchema.parse(run.playbook), run.inputs,
  ])).digest("hex");
}

function receipt(p: PlanningOnly): string {
  return `Enabled for ${p.runId} by ${p.actor} at ${p.sha} (${p.binding}). Only ${p.investigation} and ${p.review}. Reason: ${p.reason}`;
}

// Planning never executes the adoption path. Recognize only the direct
// dependency or its pinned read-only observation block, all still pending.
function adoptionPath(run: Run, investigation: string, check: Step): boolean {
  const block = check.id + "_facts";
  const chain = run.playbook.steps.filter(s => s.id.startsWith(block + "."));
  if (check.needs[0] !== investigation) return false;
  if (!chain.length && !run.playbook.blocks[block]) return check.needs.length === 1;
  if (run.playbook.blocks[block]?.playbook !== "github_observation" || chain.length !== 3 ||
      chain.some(s => s.afterTask || s.when?.length || s.needs.length !== 1)) return false;
  const [inventory, read, verify] = chain;
  // Check the whole input chain before pinning it. A correct receipt
  // reference alone cannot prove which facts went into verification.
  const output = (id: string, key: string) => "{{ steps." + id + ".outputs." + key + " }}";
  const wired = (step: Step, expected: Record<string, string>) =>
    Object.keys(step.inputs).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, source]) => step.inputs[key]?.source === source);
  const observation = (step: Step, mode: string, parent: string) =>
    step.id === block + "." + mode && step.kind === "script" && step.script?.endsWith("/pr-observations.py") &&
    step.needs[0] === parent;
  const urls = output(investigation, "existing_pr_urls");
  const scope = output(inventory.id, "scope");
  const deadline = output(inventory.id, "deadline");
  const facts = output(read.id, "facts");
  return !!(observation(inventory, "inventory", investigation) &&
    wired(inventory, { mode: "inventory", purpose: "adoption", consumer: "adopt_check", minutes: "10", urls }) &&
    read.id === block + ".read" && read.kind === "agent" && read.role === "github_observer" &&
    run.playbook.roles[read.role]?.readonly && read.needs[0] === inventory.id &&
    wired(read, { purpose: "adoption", scope, deadline }) &&
    observation(verify, "verify", read.id) &&
    wired(verify, { mode: "verify", purpose: "adoption", consumer: "adopt_check",
      scope, deadline, facts, observed: output(read.id, "observed_at") }) &&
    check.needs.length === 2 && check.needs[1] === verify.id &&
    wired(check, { facts_purpose: "adoption", facts, facts_receipt: output(verify.id, "receipt"),
      plan: output(investigation, "plan"), existing_pr_urls: urls, existing_pr_heads: output(investigation, "existing_pr_heads") }));
}

/** Recognize a single complete PR planning path, including an expanded nested block.
 * A step ending in "investigate" or a presentation group named "plan" is insufficient. */
function scope(run: Run) {
  const { steps, roles } = run.playbook;
  const ids = new Set(steps.map(step => step.id));
  const candidates = steps.filter(s => !s.afterTask && /(^|\.)investigate$/.test(s.id));
  requireProof(ids.size === steps.length && candidates.length === 1, "ambiguous or missing investigation");
  const inv = candidates[0]!;
  const prefix = inv.id.slice(0, -"investigate".length);
  const intake = steps.find(s => s.id === "dedupe");
  const test = steps.find(s => s.id === "selftest");
  requireProof(inv.needs.length === 0 ? !intake && !test :
    inv.needs.length === 1 && inv.needs[0] === "dedupe" &&
    intake?.kind === "script" && intake.script?.endsWith("/dedupe-run.sh") &&
    intake.needs.length === 1 && intake.needs[0] === "selftest" &&
    test?.kind === "script" && test.script?.endsWith("/gh-selftest.sh") && !test.needs.length,
    "unverified investigation prerequisites");
  const check = steps.find(s => s.id === prefix + "adopt_check");
  const review = steps.find(s => s.id === prefix + "plan_review");
  const implement = steps.find(s => s.id === prefix + "implement");
  const when = review?.when?.[0];
  requireProof(!Object.values(run.playbook.blocks).some(block => block.concurrency !== undefined), "unsupported block admissions");
  requireProof(inv.kind === "agent" && inv.role === "investigator" && roles[inv.role]?.readonly && !inv.when?.length &&
    inv.outcomes.includes("fix_needed") && inv.outcomes.includes("existing_pr") &&
    check?.kind === "script" && !check.afterTask && check.script?.split("/").at(-1) === "adopt-check.sh" &&
    adoptionPath(run, inv.id, check) &&
    review?.kind === "agent" && !review.afterTask && review.role === "advisor" && roles[review.role]?.readonly &&
    review.needs.length === 1 && review.needs[0] === check.id && review.when?.length === 1 &&
    when?.source.replace(/\s/g, "") === "{{steps." + check.id + ".outputs.adopted}}" &&
    when.values.length === 1 && when.values[0] === "false" && !when.loop && when.empty === undefined &&
    review.outcomes.includes("approved") && review.on.revise?.kind === "goto" && review.on.revise.target === inv.id &&
    implement?.kind === "agent" && implement.needs.includes(review.id), "unsupported pinned planning graph");
  return { investigation: inv.id, review: review.id, check: check.id };
}

function checkHistory(run: Run) {
  requireProof(run.history[0]?.type === "run_started" && run.seq === run.history.length &&
    run.history.every((event, i) => event.seq === i + 1), "incomplete run history");
}

/** Reconcile the entire attempt ledger, including earlier loops whose outputs
 * were reset. A retry or restart must never conceal an earlier adoption. */
function verifyAttempts(run: Run, investigation: string, review: string, check: string, activating: boolean) {
  const starts = new Map<string, number>();
  for (const e of run.history) {
    if (e.type === "step_started") {
      requireProof(e.stepId && run.steps[e.stepId], "unknown start in history");
      starts.set(e.stepId, (starts.get(e.stepId) ?? 0) + 1);
    }
    requireProof(e.type !== "after_started" && e.type !== "run_completed", "delivery or after-task already started");
  }
  for (const [id, state] of Object.entries(run.steps)) {
    const planning = id === investigation || id === review;
    requireProof((starts.get(id) ?? 0) === state.attempts.length && state.attempts.every((a, i) =>
      a.n === i + 1 && ((planning && !activating && i === state.attempts.length - 1 && state.status === "running") || (a.endedAt && a.turnEnd))),
      `missing attempt proof or work in progress at ${id}`);
    if (planning) continue;
    if (id === check) {
      requireProof(state.attempts.every((a, i) => a.agentId === scriptAttemptId(run.id, id, i + 1) &&
        a.outcome === "review" && a.report?.outcome === "review" && a.report.outputs.adopted === "false" &&
        a.report.outputs.pr_urls === "none"), "cannot prove prior non-adoption");
    } else if (id === "selftest" || id === "dedupe") {
      const expected = id === "selftest" ? "ok" : "clear";
      requireProof(state.status === "completed" && state.attempts.at(-1)?.outcome === expected &&
        state.attempts.at(-1)?.report?.outcome === expected &&
        state.attempts.every((a, i) => a.agentId === scriptAttemptId(run.id, id, i + 1)), "unverified preflight");
      continue;
    } else requireProof(!state.attempts.length, `work already started at ${id}`);
    requireProof(state.status === "pending" && !state.completedSeq && !Object.keys(state.outputs).length, `unsafe boundary at ${id}`);
  }
}

/** Admission happens while holding the same per-run queue as every attempt reservation.
 * No pending dispatch is grandfathered. A previous loop may have proved non-adoption. */
export function enablePlanningOnly(run: Run, actor: string, expectedSeq: number, expectedSha: string, reason: string, now: string) {
  requireProof(actor && actor === run.managerAgentId && !isManagerless(run), "only the current manager can restrict this run");
  requireProof(run.definition?.source === "origin" && run.definition.sha === expectedSha, "verify the pinned origin revision");
  requireProof(!run.planningOnly && !run.history.some(e => e.type === ENABLED), "already restricted");
  requireProof(run.seq === expectedSeq, "state changed, read get_run again");
  requireProof(["running", "waiting_gate"].includes(run.status) && !run.archivedAt && !run.parent && !isPipeline(run) &&
    !run.batch && !run.jobs.length && !run.outputs, "expected an active independent run");
  checkHistory(run);
  const { investigation, review, check } = scope(run);
  const inv = run.steps[investigation]!;
  requireProof(["waiting", "ready", "reported"].includes(inv.status) && run.steps[review]?.status === "pending",
    "restrict at a quiescent investigation before routing");
  requireProof(inv.status === "ready" || inv.attempts.at(-1)?.report, "missing investigation report");
  const gates = run.gates.filter(g => g.status === "pending");
  requireProof(inv.status === "waiting" ? gates.length === 1 && gates[0]!.stepId === investigation &&
    ["ask", "loop_limit"].includes(gates[0]!.kind) : gates.length === 0, "unverified waiting state");
  requireProof((run.status === "waiting_gate") === (gates.length === 1), "inconsistent gate status");
  requireProof(gates.every(g => g.decider.by !== "role" || (g.decider.role === "advisor" &&
    run.playbook.roles[g.decider.role]?.readonly)), "unverified planning decider");
  requireProof(!gates.some(g => g.deciderAgentId && g.escalated === null), "gate decider still running");
  verifyAttempts(run, investigation, review, check, true);
  const policy = PlanningOnlySchema.parse({
    runId: run.id, actor, at: now, reason, sha: expectedSha, binding: binding(run),
    investigation, review, seq: run.seq + 1, held: null,
  });
  run.planningOnly = policy;
  note(run, now, ENABLED, null, receipt(policy));
  validatePlanningOnly(run);
}

/** Check before repair/recovery and on writes. A missing policy with an activation
 * receipt is corruption, never a legacy unrestricted run. */
export function validatePlanningOnly(run: Run) {
  const p = run.planningOnly;
  if (!p) {
    requireProof(!run.history?.some(e => e.type.startsWith("planning_only_")), "missing restriction");
    return;
  }
  PlanningOnlySchema.parse(p);
  checkHistory(run);
  const proof = run.history[p.seq - 1];
  requireProof(run.history.filter(e => e.type === ENABLED).length === 1, "ambiguous activation");
  requireProof(!run.gates.some(g => g.status === "pending" && !["manager", p.investigation, p.review].includes(g.stepId)),
    "unexpected downstream gate");
  if (!isTerminal(run.status)) {
    const waiting = [p.investigation, p.review].filter(id => run.steps[id]?.status === "waiting");
    const questions = run.gates.filter(g => g.status === "pending" && (g.kind === "ask" || g.kind === "loop_limit"));
    requireProof(questions.length === waiting.length && questions.length <= 1 &&
      questions.every(g => g.stepId === waiting[0] && g.gotoTarget === p.investigation),
      "inconsistent planning gate");
  }
  const path = scope(run);
  requireProof(p.runId === run.id && p.sha === run.definition?.sha && p.binding === binding(run) &&
    path.investigation === p.investigation && path.review === p.review &&
    proof?.type === ENABLED && proof.at === p.at && proof.detail === receipt(p), "inconsistent restriction or pin");
  verifyAttempts(run, path.investigation, path.review, path.check, false);
  const stop = run.history.findLast(e => e.type === HELD || e.type === "run_restarted");
  requireProof((stop?.type === HELD ? stop.detail : null) === p.held, "inconsistent hold");
  requireProof(!run.batch && !run.parent && !run.jobs.length && !run.outputs && run.status !== "completed" &&
    run.playbook.steps.length === Object.keys(run.steps).length && run.playbook.steps.every(step => run.steps[step.id]) &&
    run.playbook.after.every(task => run.after[task.id] && run.after[task.id]!.status !== "running"), "unsafe run state");
  for (const [id, state] of Object.entries(run.steps)) {
    requireProof(!state.fanout && !state.fanoutPast.length, "unexpected fan-out");
    if (id === p.investigation || id === p.review) {
      const current = state.attempts.at(-1);
      const live = ["running", "reported", "waiting"].includes(state.status);
      requireProof(!live || (current && !isAgentlessAttempt(current.agentId) && !p.held), "invalid planning attempt");
      if (state.status === "running") requireProof(current?.readonlySnapshot && !current.guardUnarmed, "missing checkout proof");
      if (id === p.review && (live || state.status === "ready")) requireProof(reviewable(run, p), "review lacks investigation evidence");
    }
  }
  for (const e of run.history.slice(p.seq)) {
    if (e.type === "run_restarted") requireProof(e.stepId === p.investigation, "unexpected restart");
    if (e.type === "step_started") requireProof(e.stepId === p.investigation || e.stepId === p.review, "unexpected attempt");
  }
}

export function reviewable(run: Run, p: PlanningOnly) {
  const inv = run.steps[p.investigation]!;
  const a = inv.attempts.at(-1);
  return inv.status === "completed" && a?.outcome === "fix_needed" && a.report?.outcome === "fix_needed" &&
    typeof inv.outputs.plan === "string" && !!inv.outputs.plan.trim() && inv.outputs.plan === a.report.outputs.plan &&
    ["existing_pr_urls", "existing_pr_heads"].every(key => inv.outputs[key] === "none" && a.report!.outputs[key] === "none");
}

export function mayPlan(run: Run, id: string): boolean {
  const p = run.planningOnly;
  if (!p) return true;
  if (p.held || p.actor !== run.managerAgentId) return false;
  return id === p.investigation ? run.steps[p.review]?.status === "pending" : id === p.review && reviewable(run, p);
}

export function guardPlanning(run: Run, id: string) {
  validatePlanningOnly(run);
  requireProof(mayPlan(run, id), `cannot dispatch ${id}. Inspect the plan and seek separate execution authority.`);
}

/** The dispatched decider has its own role. Never infer its authority from
 * the step asking the question. Recheck the live gate after every await. */
export function guardDecider(run: Run, expected: Gate, agentId: string | null) {
  guardPlanning(run, expected.stepId);
  if (!run.planningOnly) return;
  const gate = run.gates.find(g => g.id === expected.id);
  requireProof(gate && gate.stepId === expected.stepId && gate.status === "pending" &&
    gate.escalated === null && !isDeferred(gate) && gate.deciderAgentId === agentId &&
    gate.decider.by === "role" && gate.decider.role === expected.decider.role &&
    gate.decider.role === "advisor" && run.playbook.roles[gate.decider.role]?.readonly &&
    (gate.kind === "ask" || gate.kind === "loop_limit") && run.steps[gate.stepId]?.status === "waiting",
    "unverified or stale planning decider");
}

export function holdPlan(run: Run, id: string, detail: string, now: string, notes: string[]) {
  const p = run.planningOnly!;
  if (p.held) return;
  p.held = `Planning only. Held at ${id} (${detail}). Inspect the plan and request separate authority for delivery. Resume cannot lift this restriction.`;
  note(run, now, HELD, id, p.held);
  notes.push(p.held);
}
