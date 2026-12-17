import { autoStarts, readySteps } from "../../server/engine";
import { gateWaiting } from "../../server/rate-limit";
import type { Run } from "../../shared/types";
import { digest, type Subject } from "./eligibility";

/** Read-only projection of an already schema-validated engine snapshot. */
export function workflow(run: Run): Subject {
  const veto: string[] = [];
  const holds: string[] = [];
  if (!["running", "waiting_gate"].includes(run.status)) veto.push("run:" + run.status);
  if (run.archivedAt !== null || run.workspaceArchive === "done") veto.push("archived");
  if (run.providerSafetyStop !== null) veto.push("provider safety stop");
  if (run.playbook.managerMode !== "caller" ||
      (run.callerManagerId !== undefined && run.callerManagerId !== run.managerAgentId) ||
      run.managerRecoveryPrompt !== null || run.managerQuotaBlockedId !== null) veto.push("manager unavailable");
  if (run.managerWatch.question || run.inbox.length) veto.push("manager attention pending");
  if (run.worktree?.state !== "active") veto.push("no active worktree");
  if (Object.values(run.after).some(task => task.status === "running")) veto.push("after-task running");
  const open = run.gates.filter(g => g.status === "pending");
  if ((open.length > 0) !== (run.status === "waiting_gate")) veto.push("inconsistent gates");
  for (const gate of open) {
    if (!["gate", "ask", "loop_limit"].includes(gate.kind)) veto.push("live " + gate.kind);
    if (gate.decider.by !== "human" && !gate.escalated) veto.push("non-human decider");
  }
  if (run.jobs.length || run.batch || run.playbook.singleton) veto.push("pipeline or batch");
  if (run.playbook.steps.some(step => !run.steps[step.id])) veto.push("missing step");
  const ready: string[] = [];
  for (const [id, step] of Object.entries(run.steps)) {
    if (step.status === "ready") ready.push(id);
    else if (step.status === "waiting") {
      if (!open.some(g => g.stepId === id)) veto.push("unexplained wait");
    } else if (!["pending", "completed", "skipped"].includes(step.status)) veto.push("step:" + step.status);
  }
  if (open.length) holds.push("pending gate");
  if (run.pausedAt !== null) holds.push("manual pause");
  if (run.rateHold !== null) holds.push("rate hold");
  if (run.held.length) holds.push("held steps");
  const wait = gateWaiting(run);
  const delayed = Object.values(run.steps).filter(step => step.status === "pending" && step.waitUntil !== null);
  const due = Math.min(...delayed.map(step => Date.parse(step.waitUntil!)));
  const gates = run.gates.map(g => ({
    id: digest([g.id, g.kind, g.stepId, g.requestedAt, g.message, g.decider, g.escalated, g.escalatedAt,
      g.gotoTarget, g.outcome, g.choiceLabels, g.jobId, g.summary, g.details, g.deciderAgentId,
      g.permission, g.question, g.chatAgentId]),
    decision: g.status === "pending" ? null : digest([g.status, g.decidedAt, g.decidedBy, g.decidedVia, g.comment]),
  }));
  if (run.gates.some(g => g.status !== "pending" && (!g.decidedAt || !g.decidedVia))) veto.push("incomplete decision");
  if (run.gates.some(g => (g.decidedVia === "role" || g.decidedVia === "manager") &&
      (g.decidedVia !== g.decider.by || g.escalated !== null))) veto.push("invalid decider");
  if (new Set(gates.map(g => g.id)).size !== gates.length) veto.push("duplicate gate");
  const [id] = ready;
  const runnable = ready.length === 1 && readySteps(run).includes(id) && autoStarts(run, id) &&
    run.steps[id].waitUntil === null && !run.steps[id].attempts.at(-1)?.waiting;
  const waiting = ready.length === 0
    ? run.pausedAt !== null || wait !== null || Number.isFinite(due)
    : run.pausedAt !== null && !open.length && runnable;
  if (!runnable) holds.push("no single automatic agent step");
  return {
    kind: "run", id: run.id, projectId: run.projectId, workspaceId: run.workspaceId, owner: run.managerAgentId,
    sequence: run.seq, veto, holds, gates, waiting, due,
    binding: digest([run.playbook, run.definition, run.worktree, run.workspaceDir, run.branch, run.inputs]),
    since: Math.max(Date.parse(run.updatedAt), wait?.since ?? 0),
    action: runnable ? digest([id, run.steps[id].loop, run.steps[id].attempts.length]) : null,
  };
}
