import { isPipeline, type Run } from "../shared/types";
import { waitsForHuman } from "../shared/gates";

/** Follow persisted links, including nested pools and the batches of a pipeline. */
export function runTreeIds(id: string, get: (id: string) => Run | undefined): string[] {
  const seen = new Set<string>();
  let run = get(id);
  if (!run) return [id]; // A durable launch can emit before the workspace exists.
  const project = run.projectId;
  while (run && run.projectId === project && !seen.has(run.id)) {
    seen.add(run.id);
    const parent: string | undefined = run.parent?.runId ?? run.batch?.pipelineId;
    run = parent ? get(parent) : undefined;
  }
  return [...seen];
}

export const TREE_EVENTS = [
  "run.completed", "run.failed", "run.canceled", "run.manager_lost", "run.held", "run.released",
  "launch.changed", "batch.changed", "gate.deferred", "gate.returned", "gate.opened", "gate.decided", "gate.escalated", "manager.question_pending", "step.waiting_manager_stuck",
  "warden.finding", "fanout.*", "job.*",
];

export function completedOutcome(run: Run) {
  // An after-task can record its own exit after the main run ended.
  const end = run.history.findLast(e => e.type === "run_completed")?.seq ?? run.seq;
  const event = run.history.findLast(e => e.seq <= end && (e.type === "run_outcome" || e.type === "run_restarted"));
  return event?.type === "run_outcome" ? event.detail : run.playbook.outcomes[0];
}

export function batchSnapshot(root: Run, runs: Run[], pending: (pipeline: Run, job: Run["jobs"][number]) => boolean, offset = 0) {
  const byId = new Map(runs.map(r => [r.id, r]));
  const members = [root, ...runs.filter(r => r.id !== root.id && runTreeIds(r.id, id => byId.get(id)).includes(root.id))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))];
  const rows = members.map(run => ({
    runId: run.id, playbook: run.playbook.id, status: run.status, seq: run.seq, owner: run.managerAgentId || null,
    ...(run.parent && { parent: run.parent }), ...(run.batch && { batch: run.batch }),
    ...(run.failure && { failure: run.failure.slice(0, 300) }), ...(run.pausedAt && { paused: true }),
    ...(run.rateHold && { hold: run.rateHold.reason }),
    ...(run.status === "completed" && { outcome: completedOutcome(run) }),
    gates: run.gates.filter(g => g.status === "pending").map(g => ({ id: g.id, stepId: g.stepId, human: waitsForHuman(g) })),
    active: Object.keys(run.steps).filter(id => ["running", "ready", "queued", "reported"].includes(run.steps[id]!.status)),
    receipts: Object.values(run.steps).flatMap(s => s.attempts.flatMap(a => a.job ? [a.job] : [])),
  }));
  const pools = members.flatMap(r => Object.entries(r.steps).flatMap(([stepId, state]) => {
    const fan = state.fanout;
    if (!fan) return [];
    return [{ runId: r.id, stepId, limit: fan.admissionLimit ?? r.playbook.steps.find(s => s.id === stepId)?.fanout?.maxActive,
      status: fan.pool?.status, reason: fan.pool?.stopReason, children: fan.children.map(c => ({ key: c.key, runId: c.runId, status: c.status, error: c.error?.slice(0, 200) })) }];
  }));
  const jobs = members.filter(isPipeline).flatMap(r => r.jobs.map(j => ({
    pipelineId: r.id, jobId: j.id, source: j.fromRunId, status: j.status, outcome: j.outcome, passed: j.passed,
    waiting: j.waiting.map(w => ({ stage: w.stage, held: w.held?.reason })), followUpPending: pending(r, j),
  })));
  const size = 40;
  const items = [...rows.map(row => ({ kind: "run", ...row })),
    ...pools.flatMap(({ children, ...pool }) => [{ kind: "pool", ...pool }, ...children.map(c => ({ kind: "item", parentId: pool.runId, stepId: pool.stepId, ...c }))]),
    ...jobs.map(job => ({ kind: "job", ...job }))];
  return { runId: root.id, runs: rows.length, jobs: jobs.length, pendingGates: rows.reduce((n, r) => n + r.gates.length, 0),
    pendingFollowUps: jobs.filter(j => j.followUpPending).length, items: items.slice(offset, offset + size),
    nextOffset: offset + size < items.length ? offset + size : null };
}
