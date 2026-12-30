/**
 * Pure run-state transitions. Nothing here talks to Paseo or the filesystem: the runtime
 * applies the returned effects (cancel agents, wake the manager).
 */
import { descendantsOf } from "../shared/graph";
import { bindReview, isPlanReview, rememberRejection, reviewAccess, reviewTrial } from "./review-authority";
import { guardDecider, guardPlanning, holdPlan, mayPlan, reviewable } from "./planning-only";
import { record } from "./event-core";
import { blockEntrySteps, blockStepIds, holdsBlock, innermostBlock } from "../shared/slots";
import { ADMISSION_CHOICES, PERMISSION_CHOICES, askChoices, askReportSummary, askHumanText, askTransitionOf, choicesOfGate, GATE_SUMMARY_MAX, isPartialRequest, outcomeTransition, isDeferred, waitsForHuman } from "../shared/gates";
import { parse as parseYaml, stringify as toYaml } from "yaml";
import type { DismissedFinding, GateWaitCondition, PoolPass, AfterTask, AskChoice, Attempt, AttemptAgent, FanoutChild, FanoutState, Gate, GateDecider, Job, Playbook, RateHold, Run, RunDefinition, RunStep, RunWorktree, Step, StepHost, Transition, VarValue, When } from "../shared/types";
import { HOSTED_RUN_VERSION, isActive, isUnavailableHold, isAgentlessAttempt, isFanoutAttempt, isManagerless, MAX_FANOUT_PAST, MAX_POOL_PASSES, isPaused, isPipeline, isStepDone, isStepLive, isTerminal, restartBlocker, runningAfterTasks } from "../shared/types";
import { coerceValue, formatValue, type ListItem, lookup, parseDuration, parseList, renderTemplate, replaceRefs, resolveValue, singleRef, templateRefs } from "../shared/vars";
import { type AgentKey, attemptAgent, deciderAgent } from "./agent-key";
import { hostText } from "./host-text";
import { canSkipAutomaticRetro } from "../shared/cancellation";
import { stepPromptBindings, type StepPromptMaterial } from "./step-prompt-delta";

/** What is shown of one value that a step on another host may have given. */
const HOST_VALUE_MAX = 4_000;

export class EngineError extends Error {}

export interface Effects {
  /** Step agents whose running turn must be interrupted. */
  cancelAgents: AgentKey[];
  /** Agents of completed steps, no longer needed: archived to free their sessions. */
  archiveAgents: AgentKey[];
  /** Human-readable lines for the manager. */
  notes: string[];
}

function effects(): Effects {
  return { cancelAgents: [], archiveAgents: [], notes: [] };
}

export function stepDef(run: Run, stepId: string): Step {
  const step = run.playbook.steps.find((candidate) => candidate.id === stepId);
  if (!step) throw new EngineError(`unknown step "${stepId}" in playbook "${run.playbook.id}"`);
  return step;
}

function runStep(run: Run, stepId: string): RunStep {
  stepDef(run, stepId);
  return run.steps[stepId]!;
}

function log(run: Run, now: string, type: string, stepId: string | null, detail: string): void {
  run.seq += 1;
  run.history.push({ seq: run.seq, at: now, type, stepId, detail });
  run.updatedAt = now;
}

/** Adds an entry to the run's history. */
export function noteEvent(run: Run, type: string, stepId: string | null, detail: string, now: string): void {
  log(run, now, type, stepId, detail);
}

/** A main step moves while the run is not finished; an after-step while its task runs. */
function assertLive(run: Run, stepId: string): void {
  guardPlanning(run, stepId);
  if (isStepLive(run, stepId)) return;
  const task = stepDef(run, stepId).afterTask;
  if (task) {
    const status = run.after[task]?.status ?? "pending";
    throw new EngineError(`after-task "${task}" is ${status === "pending" ? "not started" : status}`);
  }
  throw new EngineError(`run ${run.id} is ${run.status}`);
}

function afterTaskDef(run: Run, taskId: string): AfterTask {
  const task = run.playbook.after.find((candidate) => candidate.id === taskId);
  if (!task) throw new EngineError(`no after-task "${taskId}" in playbook "${run.playbook.id}"`);
  return task;
}

export interface NewRunInput {
  id: string;
  playbook: Playbook;
  workspaceId: string;
  workspaceDir: string;
  projectId: string;
  branch: string | null;
  managerAgentId: string;
  name?: string | null;
  /** The plugin created the workspace for this run. */
  workspaceCreated?: boolean;
  /** The run's private git worktree (`isolation: worktree`), already created. */
  worktree?: RunWorktree;
  definition?: RunDefinition;
  /** Set when a fan-out step started the run. */
  parent?: Run["parent"];
  /** `start_playbook`'s priority, overriding the playbook's `quota_limit.priority`. */
  priority?: number | null;
  /** A parent's manual priority a new child inherits. */
  priorityOverride?: number | null;
  inheritChildPriority?: boolean;
  /** Not subject to burn rate limiting (`start_playbook` `quota.exempt`, or inherited from the parent run). */
  quotaExempt?: boolean;
  inheritChildExempt?: boolean;
  inputs: Record<string, unknown>;
  now: string;
}

/** Validates inputs against the playbook (applying defaults) and returns them, or errors. */
export function resolveRunInputs(
  playbook: Playbook,
  given: Record<string, unknown>,
): { ok: true; inputs: Record<string, VarValue> } | { ok: false; errors: string[] } {
  const inputs: Record<string, VarValue> = {};
  const errors: string[] = [];
  for (const name of Object.keys(given)) {
    if (!playbook.inputs[name]) errors.push(`unknown input "${name}"`);
  }
  for (const [name, def] of Object.entries(playbook.inputs)) {
    // An empty or whitespace-only value (the panel's empty field) counts as not given, so the declared default applies.
    const g = given[name];
    const blank = g === undefined || g === null || (typeof g === "string" && g.trim() === "");
    const raw = blank ? def.default ?? (typeof g === "string" ? g : undefined) : g;
    if (raw === undefined || raw === "") {
      if (def.required) errors.push(`input "${name}" is required`);
      continue;
    }
    const coerced = coerceValue(def, raw);
    if (coerced.ok) inputs[name] = coerced.value;
    else errors.push(`input "${name}": ${coerced.error}`);
  }
  if (errors.length === 0) errors.push(...unsetStrictInputs(playbook, inputs));
  return errors.length > 0 ? { ok: false, errors } : { ok: true, inputs };
}

/**
 * Fan-out templates (items, key, workspace name, child inputs, pool refill inputs) are strict: an unset `{{ inputs.<name> }}`
 * is an error, never empty. When such an input is wired straight from a playbook input the run did not get (optional, no
 * default), the run could only fail later, mid-run. Names each one now. Steps with a `when` are left alone (they may be skipped).
 */
export function unsetStrictInputs(playbook: Playbook, given: Record<string, VarValue>): string[] {
  const errors: string[] = [];
  for (const step of playbook.steps) {
    const fan = step.fanout;
    if (!fan || step.when?.length) continue;
    const templates: [string, string][] = [["fanout.items", fan.items], ...Object.entries(fan.inputs).map(([name, t]): [string, string] => [`fanout.inputs.${name}`, t])];
    if (fan.admission) {
      templates.push(["fanout.admission.limit_input", `{{ inputs.${fan.admission.limitInput} }}`]);
      if (fan.admission.keysInput) templates.push(["fanout.admission.keys_input", `{{ inputs.${fan.admission.keysInput} }}`]);
    }
    if (fan.key !== undefined) templates.push(["fanout.key", fan.key]);
    if (fan.workspaceName !== undefined) templates.push(["fanout.workspace_name", fan.workspaceName]);
    for (const [name, t] of Object.entries(fan.pool?.inputs ?? {})) templates.push([`fanout.pool.refill.inputs.${name}`, t]);
    for (const [at, template] of templates) {
      for (const ref of templateRefs(template)) {
        if (!ref.startsWith("inputs.")) continue;
        const name = ref.slice("inputs.".length);
        for (const source of templateRefs(step.inputs[name]?.source ?? "")) {
          if (!source.startsWith("playbook.inputs.")) continue;
          const input = source.slice("playbook.inputs.".length);
          if (input in given) continue;
          errors.push(`input "${input}" is not set, but step "${step.id}" ${at} reads {{ ${ref} }} (from {{ ${source} }}) and an unset reference is an error: provide "${input}" when starting, or declare a non-empty \`default\` for it in the playbook's inputs`);
        }
      }
    }
  }
  return [...new Set(errors)];
}

/** Validates one job's inputs against a singleton playbook (every input of a singleton is each job's). */
export function resolveJobInputs(playbook: Playbook, given: Record<string, unknown>) {
  return resolveRunInputs(playbook, given);
}

export function newRun(input: NewRunInput): Run {
  const resolved = resolveRunInputs(input.playbook, input.inputs);
  if (!resolved.ok) throw new EngineError(resolved.errors.join("; "));
  return createRun(input, resolved.inputs, "run");
}

/**
 * A singleton's pipeline: one long-lived run that keeps the stages' waiting lists and the
 * jobs. It has no manager and starts no step: each batch is a run of its own (newBatchRun).
 */
export function newPipelineRun(input: Omit<NewRunInput, "managerAgentId" | "inputs">): Run {
  return createRun({ ...input, managerAgentId: "", inputs: {} }, {}, "pipeline");
}

/**
 * The playbook a stage's batches run: the stage's steps alone (a sub-playbook's expanded
 * steps, or one step), with their needs kept inside the stage.
 */
export function stagePlaybook(pipeline: Playbook, stageId: string): Playbook {
  const stage = pipeline.singleton?.stages.find((candidate) => candidate.id === stageId);
  if (!stage) throw new EngineError(`no stage "${stageId}" in "${pipeline.id}"`);
  const own = new Set(stage.steps);
  const blocks = Object.fromEntries(Object.entries(pipeline.blocks).filter(([prefix]) => prefix === stage.id || prefix.startsWith(`${stage.id}.`)));
  // A batch's manager gets the repository's, the pipeline's and its stage's sub-playbooks' instructions.
  const used = new Set([pipeline.id, ...Object.values(blocks).map((block) => block.playbook)]);
  return {
    ...pipeline,
    id: `${pipeline.id}.${stage.id}`,
    title: `${pipeline.title} · ${stage.title}`,
    inputs: {},
    outputs: {},
    outcomes: ["success"],
    steps: pipeline.steps.filter((step) => own.has(step.id)).map((step) => ({ ...step, needs: step.needs.filter((need) => own.has(need)) })),
    // The stage's own block is the whole batch: an `end` in it ends the batch.
    blocks: Object.fromEntries(Object.entries(blocks).filter(([prefix]) => prefix.startsWith(`${stage.id}.`))),
    managerInstructions: (pipeline.managerInstructions ?? []).filter((entry) => entry.playbook === null || used.has(entry.playbook)),
    after: [],
    singleton: undefined,
  };
}

function createRun(input: NewRunInput, inputs: Record<string, VarValue>, kind: "run" | "pipeline"): Run {
  const run: Run = {
    version: 1,
    id: input.id,
    playbook: input.playbook,
    workspaceId: input.workspaceId,
    workspaceDir: input.workspaceDir,
    projectId: input.projectId,
    branch: input.branch,
    managerAgentId: input.managerAgentId,
    managerRecoveries: [],
    managerQuotaBlockedId: null,
    managerTier: input.playbook.manager?.tier ?? null,
    managerRecoveryPrompt: null,
    usageDeltas: true,
    name: input.name ?? null,
    inputs,
    outputs: null,
    status: "running",
    failure: null,
    createdAt: input.now,
    updatedAt: input.now,
    workspaceCreated: input.workspaceCreated ?? false,
    workspaceArchive: null,
    exhausted: [],
    worktree: input.worktree ?? null,
    scripts: null,
    definition: input.definition ?? null,
    archivedAt: null,
    seenAt: null,
    pausedAt: null,
    providerSafetyStop: null,
    rateHold: null,
    waitedMs: 0,
    waitingSince: null,
    rateNote: null,
    priority: input.priority ?? null,
    priorityOverride: input.priorityOverride ?? null,
    inheritChildPriority: input.inheritChildPriority ?? false,
    quotaExempt: input.quotaExempt ?? false,
    inheritChildExempt: input.inheritChildExempt ?? false,
    dismissedFindings: [],
    managerWatch: { steps: {}, question: null, sessionReloadAt: null },
    warden: { findings: {} },
    steps: Object.fromEntries(
      input.playbook.steps.map((step) => [
        step.id,
        { status: "pending", attempts: [], outputs: {}, summary: null, feedback: null, loop: 0, completedSeq: null, branch: null, fanout: null, fanoutPast: [], queuedAt: null, nextModel: null, waitUntil: null, nextRetry: null },
      ]),
    ),
    loops: {},
    loopAllowance: {},
    loopTotals: {},
    gates: [],
    after: Object.fromEntries(
      input.playbook.after.map((task) => [task.id, { status: "pending", startedAt: null, endedAt: null, detail: null }]),
    ),
    inbox: [],
    held: [],
    jobs: [],
    batch: null,
    parent: input.parent ?? null,
    history: [],
    seq: 0,
    eventSeq: 0,
  };
  if (kind === "pipeline") {
    log(run, input.now, "pipeline_started", null, `playbook ${input.playbook.id}`);
    return run;
  }
  // A templated timeout that only depends on the run's inputs is checked now, not at its step.
  for (const step of input.playbook.steps) {
    if (step.timeout === undefined) continue;
    const used = templateRefs(step.timeout).map((ref) => step.inputs[ref.slice("inputs.".length)]?.source ?? "");
    if (used.some((source) => templateRefs(source).some((ref) => !ref.startsWith("playbook.inputs.")))) continue;
    const resolved = resolveTimeout(step, stepInputs(run, step));
    if (!resolved.ok) throw new EngineError(resolved.error);
  }
  log(run, input.now, "run_started", null, `playbook ${input.playbook.id}${run.quotaExempt ? "; quota: exempt (not subject to burn rate limiting)" : ""}`);
  refreshReady(run, input.now);
  return run;
}

function holdForReview(run: Run, step: Step, now: string, fx?: Effects): boolean {
  const result = reviewAccess(run, step, stepInputs, now);
  if (!result || !("reason" in result)) return false;
  const state = run.steps[step.id]!;
  state.status = "pending";
  state.queuedAt = null;
  if (state.summary !== result.reason) {
    state.summary = result.reason;
    log(run, now, "review_blocked", step.id, result.reason);
    fx?.notes.push(`"${step.id}" blocked. ${result.reason}`);
  }
  return true;
}

/** Also cover persisted ready steps and evidence withdrawn while waiting for capacity. */
export function recheckReviews(run: Run, now: string): void {
  if (!run.playbook?.steps.some(isPlanReview)) return;
  for (const step of run.playbook.steps) {
    const status = run.steps[step.id]?.status;
    if (status === "ready" || status === "queued") holdForReview(run, step, now);
  }
}

export function requireReview(run: Run, stepId: string, now: string, continuing = false) {
  const result = reviewAccess(run, stepDef(run, stepId), stepInputs, now, continuing);
  if (result && "reason" in result) throw new EngineError(result.reason);
  return result?.receipt;
}

/**
 * Pending steps whose needs are all completed become ready, except the first steps of a
 * block with `concurrency` while it is not held: those are queued until the runtime admits
 * them (see planAdmissions). Returns the newly ready and the newly queued ids.
 */
export function refreshReady(run: Run, now: string, fx?: Effects): { ready: string[]; queued: string[] } {
  const ready: string[] = [];
  const queued: string[] = [];
  if (run.status === "boarding" || isPipeline(run)) return { ready, queued };
  // Restricted runs never evaluate general branches, skips, admissions or after-tasks.
  // For a new plan only, route directly to its reviewer. The adoption script stays
  // pending with no attempt, fabricated outputs or approval.
  const p = run.planningOnly;
  if (p) {
    if (p.held || isTerminal(run.status)) return { ready, queued };
    const investigating = run.steps[p.investigation]!.status !== "completed";
    const id = investigating ? p.investigation : p.review;
    const state = run.steps[id]!;
    if (!investigating && (!reviewable(run, p) || state.status === "completed")) {
      const stop = state.status === "completed" ? p.review : p.investigation;
      holdPlan(run, stop, run.steps[stop]!.attempts.at(-1)?.outcome ?? "unverified plan", now, fx?.notes ?? []);
    } else if (state.status === "pending" && mayPlan(run, id) &&
      (state.waitUntil === null || Date.parse(state.waitUntil) <= Date.parse(now))) {
      state.waitUntil = null;
      state.status = "ready";
      ready.push(id);
      if (!investigating) log(run, now, "planning_only_review", id, "Review the new plan without checking or adopting PRs");
    }
    return { ready, queued };
  }
  recheckReviews(run, now);
  const localFx = fx ?? effects();
  const limited = Object.entries(run.playbook.blocks).filter(([, block]) => block.concurrency !== undefined);
  // A skipped step (its `when` did not match) counts as done, so the steps after it may move too.
  // A branch step that is reached picks its case and completes at once; the steps of the other cases then skip.
  // A batch whose jobs have all left it (ejected, requeued, settled) has nothing left to work on: the steps not started never run.
  if (run.batch && run.jobs.length > 0 && !isTerminal(run.status) && openJobs(run).length === 0) {
    const left = run.playbook.steps.filter((step) => !step.afterTask && ["pending", "ready", "queued"].includes(run.steps[step.id]!.status));
    for (const step of left) {
      run.steps[step.id]!.status = "skipped";
      run.steps[step.id]!.completedSeq = null;
      log(run, now, "step_skipped", step.id, "no job left in this batch (all ejected, requeued or settled)");
    }
    if (left.length > 0) fx?.notes.push(`No job is left in this batch (all ejected, requeued or settled): skipped ${left.map((step) => step.id).join(", ")}.`);
  }
  let skipped = true;
  let ending: { stepId: string; outcome?: string } | null = null;
  while (skipped) {
    skipped = false;
    for (const step of run.playbook.steps) {
      const state = run.steps[step.id]!;
      if (state.status !== "pending" || (!step.when && !step.branch) || !isStepLive(run, step.id)) continue;
      if (state.waitUntil !== null) {
        if (Date.parse(state.waitUntil) > Date.parse(now)) continue;
        state.waitUntil = null;
      }
      if (!step.needs.every((need) => isStepDone(run.steps[need]?.status ?? "pending"))) continue;
      const missed = unmetWhen(run, step);
      if (missed !== null) {
        state.status = "skipped";
        state.completedSeq = null;
        log(run, now, "step_skipped", step.id, missed);
        skipped = true;
      } else if (step.branch) {
        const chosen = chooseCase(run, step);
        state.status = "completed";
        state.branch = chosen.name;
        state.summary = chosen.why;
        state.completedSeq = run.seq + 1;
        log(run, now, "step_completed", step.id, `branch ${chosen.name}: ${chosen.why}`);
        const closing = step.branch.cases.find((candidate) => candidate.name === chosen.name)?.end;
        if (closing && !ending) ending = { stepId: step.id, ...(closing.outcome !== undefined ? { outcome: closing.outcome } : {}) };
        skipped = true;
      }
    }
  }
  // A case that ends the flow (the run, or its block) does so now: the steps after it never run.
  if (ending) {
    log(run, now, "branch_end", ending.stepId, ending.outcome ?? "end");
    endFrom(run, ending.stepId, ending.outcome, now, localFx);
    return { ready, queued };
  }
  for (const step of run.playbook.steps) {
    const state = run.steps[step.id]!;
    if (state.status !== "pending" || !isStepLive(run, step.id)) continue;
    // A step a goto sent back with a `delay` stays pending until it is due.
    if (state.waitUntil !== null) {
      if (Date.parse(state.waitUntil) > Date.parse(now)) continue;
      state.waitUntil = null;
    }
    if (!step.needs.every((need) => { const status = run.steps[need]?.status; return status !== undefined && isStepDone(status); })) continue;
    if (holdForReview(run, step, now, localFx)) continue;
    const gating = limited.some(([prefix]) => blockEntrySteps(run.playbook, prefix).includes(step.id) && !holdsBlock(run, prefix));
    if (gating) {
      state.status = "queued";
      state.queuedAt = now;
      queued.push(step.id);
      log(run, now, "step_queued", step.id, "waiting for a free concurrency slot");
    } else {
      state.status = "ready";
      ready.push(step.id);
    }
  }
  return { ready, queued };
}

/** The steps of the run that wait for a goto's `delay`, with when each is due (ISO). */
export function delayedSteps(run: Run): Array<{ stepId: string; due: string }> {
  return run.playbook.steps.flatMap((step) => {
    const state = run.steps[step.id];
    return state?.status === "pending" && state.waitUntil !== null ? [{ stepId: step.id, due: state.waitUntil }] : [];
  });
}

/** Makes ready the steps whose delay is over (a no-op for the others). Returns the steps that became ready and the effects to apply. */
export function releaseDelayed(run: Run, now: string): { ready: string[]; effects: Effects } {
  const due = delayedSteps(run).filter((entry) => Date.parse(entry.due) <= Date.parse(now)).map((entry) => entry.stepId);
  const fx = effects();
  if (due.length === 0) return { ready: [], effects: fx };
  const { ready } = refreshReady(run, now, fx);
  for (const stepId of due) log(run, now, "delay_over", stepId, "the loop-back delay is over");
  return { ready: ready.filter((id) => due.includes(id)), effects: fx };
}

/** Why a step's `when` does not hold now (e.g. `when env is dev, not prd`), or null when it does. */
export function unmetWhen(run: Run, step: Step): string | null {
  const context = templateContext(run);
  for (const condition of step.when ?? []) {
    const missed = unmetCondition(run, step, condition, context);
    if (missed !== null) return `when: ${missed}`;
  }
  return null;
}

/** Why one condition does not hold (`env is dev, not prd`), or null when it does. */
function unmetCondition(run: Run, step: Step, condition: When, context: Record<string, unknown>): string | null {
  if (condition.loop) {
    const loop = run.steps[step.id]?.loop ?? 0;
    return condition.loop.some((test) => loopTest(test, loop)) ? null : `loop is ${loop}, not ${condition.loop.map((test) => `${test.op}${test.value}`).join(" or ")}`;
  }
  const raw = resolveValue(condition.source, context);
  const value = formatValue(raw);
  if (condition.empty !== undefined) {
    const isEmpty = raw === undefined || raw === "";
    return isEmpty === condition.empty ? null : `${condition.input} is ${isEmpty ? "empty" : value}, not ${condition.empty ? "empty" : "set"}`;
  }
  return condition.values.includes(value) ? null : `${condition.input} is ${value}, not ${condition.values.join(" or ")}`;
}

/** The first case of a branch step whose conditions all hold (the last one, the `else`, has none), and what made it win. */
function chooseCase(run: Run, step: Step): { name: string; why: string } {
  const context = templateContext(run);
  const cases = step.branch!.cases;
  for (const [index, candidate] of cases.entries()) {
    if (!candidate.when) return { name: candidate.name, why: index === 0 ? "else" : "no earlier case held" };
    const missed = candidate.when.map((condition) => unmetCondition(run, step, condition, context)).find((miss) => miss !== null);
    if (missed === undefined) return { name: candidate.name, why: candidate.when.map((condition) => describe(condition, context)).join(" and ") };
  }
  const last = cases.at(-1)!;
  return { name: last.name, why: "no case held" };
}

function describe(condition: When, context: Record<string, unknown>): string {
  if (condition.empty !== undefined) return `${condition.input} is ${condition.empty ? "empty" : "set"}`;
  return `${condition.input} is ${formatValue(resolveValue(condition.source, context))}`;
}

function loopTest(test: { op: "==" | ">=" | "<=" | ">" | "<"; value: number }, loop: number): boolean {
  switch (test.op) {
    case "==": return loop === test.value;
    case ">=": return loop >= test.value;
    case "<=": return loop <= test.value;
    case ">": return loop > test.value;
    case "<": return loop < test.value;
  }
}

/**
 * Gives every playbook step and after-task of the run the state record it lacks (a run file written
 * before a step existed in its playbook, or by a pipeline): pending, like a step not reached yet.
 * Returns the ids it added.
 */
export function repairRun(run: Run): string[] {
  const added: string[] = [];
  for (const step of run.playbook.steps) {
    if (run.steps[step.id]) continue;
    run.steps[step.id] = { status: "pending", attempts: [], outputs: {}, summary: null, feedback: null, loop: 0, completedSeq: null, branch: null, fanout: null, fanoutPast: [], queuedAt: null, nextModel: null, waitUntil: null, nextRetry: null };
    added.push(step.id);
  }
  for (const task of run.playbook.after) {
    if (run.after[task.id]) continue;
    run.after[task.id] = { status: "pending", startedAt: null, endedAt: null, detail: null };
    added.push(`after:${task.id}`);
  }
  return added;
}

/** Steps waiting for a free `concurrency` slot of their block. */
export function queuedSteps(run: Run): string[] {
  return run.playbook.steps.filter((step) => run.steps[step.id]?.status === "queued").map((step) => step.id);
}

/** Lets a queued block start: its queued steps become ready. Returns them. */
export function admitBlock(run: Run, prefix: string, now: string): string[] {
  if (run.planningOnly || isTerminal(run.status)) return [];
  recheckReviews(run, now);
  const admitted = blockStepIds(run.playbook, prefix).filter((id) => run.steps[id]!.status === "queued");
  for (const id of admitted) {
    run.steps[id]!.status = "ready";
    run.steps[id]!.queuedAt = null;
    log(run, now, "step_admitted", id, "got a concurrency slot");
  }
  return admitted;
}

function queueNote(run: Run, queued: string[]): string {
  const playbooks = [...new Set(Object.entries(run.playbook.blocks).filter(([prefix]) => queued.some((id) => id.startsWith(`${prefix}.`))).map(([, block]) => block.playbook))];
  return `Queued: ${queued.join(", ")}, waiting for a free "${playbooks.join('", "')}" slot held by other runs. You are woken when they are ready; do not start them before.`;
}

/**
 * Ready steps the manager starts (a finished run's leftover ready steps are not listed).
 * Script steps are left out: the plugin runs them itself (see readyScripts).
 */
export function readySteps(run: Run): string[] {
  return run.playbook.steps
    .filter((step) => step.kind !== "script" && step.kind !== "handoff" && step.kind !== "fanout" && run.steps[step.id]?.status === "ready" && isStepLive(run, step.id) && mayPlan(run, step.id))
    .filter((step) => {
      const result = reviewAccess(run, step, stepInputs, new Date().toISOString());
      return !result || !("reason" in result);
    })
    .map((step) => step.id);
}

/** Whether the plugin starts this step (an agent step) by itself when it is ready: not opted out with `manage.auto_start: false`, not held. */
export function autoStarts(run: Run, stepId: string): boolean {
  const step = stepDef(run, stepId);
  if (step.kind !== "agent" || !mayPlan(run, stepId)) return false;
  const result = reviewAccess(run, step, stepInputs, new Date().toISOString());
  if (result && "reason" in result) return false;
  if (isManagerless(run)) return true;
  return step.autoStart !== false && !(run.held ?? []).includes(stepId);
}

/** Ready steps only the manager can move: agent steps that wait for a brief, and gates to open. */
export function readyForManager(run: Run): string[] {
  return readySteps(run).filter((id) => {
    const step = stepDef(run, id);
    return step.kind === "gate" || (step.kind === "agent" && !autoStarts(run, id));
  });
}

/** `ready` ids for a note to the manager, saying which ones the plugin starts by itself. */
export function readyList(run: Run, ids: string[]): string {
  return ids.map((id) => (autoStarts(run, id) ? `${id} (starts by itself)` : id)).join(", ");
}

/** Ready hand-off steps, which the plugin starts on its own. */
export function readyHandoffs(run: Run): string[] {
  return run.playbook.steps
    .filter((step) => step.kind === "handoff" && run.steps[step.id]?.status === "ready" && isStepLive(run, step.id) && mayPlan(run, step.id))
    .map((step) => step.id);
}

/** Ready fan-out steps, which the plugin starts on its own. */
export function readyFanouts(run: Run): string[] {
  return run.playbook.steps
    .filter((step) => step.kind === "fanout" && run.steps[step.id]?.status === "ready" && isStepLive(run, step.id) && mayPlan(run, step.id))
    .map((step) => step.id);
}

/** Ready script steps, which the plugin starts on its own. */
export function readyScripts(run: Run): string[] {
  return run.playbook.steps
    .filter((step) => step.kind === "script" && run.steps[step.id]?.status === "ready" && isStepLive(run, step.id) && mayPlan(run, step.id))
    .map((step) => step.id);
}

function updateStatus(run: Run): void {
  if (isTerminal(run.status)) return;
  run.status = run.gates.some((gate) => gate.status === "pending") ? "waiting_gate" : "running";
}

function baseContext(run: Run): Record<string, unknown> & { run: Record<string, unknown> } {
  const gateStepIds = new Set(run.playbook.steps.filter((step) => step.kind === "gate").map((step) => step.id));
  return {
    playbook: { inputs: run.inputs },
    // Keep virtual block results separate so "build" cannot shadow "build.compile".
    blockOutcomes: Object.fromEntries(Object.entries(run.playbook.blocks).flatMap(([prefix, block]) => {
      const ids = blockStepIds(run.playbook, prefix);
      if (!ids.some(id => run.steps[id]?.status === "completed") || !ids.every(id => isStepDone(run.steps[id]!.status))) return [];
      return [[prefix, run.blockOutcomes?.[prefix] ?? block.outcomes?.[0] ?? "success"]];
    })),
    steps: Object.fromEntries(
      Object.entries(run.steps).map(([id, state]) => {
        const latest = state.attempts.at(-1);
        const settled = state.status === "completed" || state.status === "failed";
        const attempt = settled && latest?.outcome != null && latest.loop === state.loop
          ? { number: latest.n, outcome: latest.outcome }
          : undefined;
        const gate = gateStepIds.has(id) ? run.gates.findLast((candidate) => candidate.stepId === id && candidate.kind === "gate" && candidate.decidedVia !== null) : undefined;
        const gateOutcome = gate && gate.status !== "pending" ? gate.status : undefined;
        return [id, { outputs: state.outputs, summary: state.summary, outcome: state.status === "skipped" ? "" : state.branch ?? gateOutcome ?? attempt?.outcome ?? "", attempt }];
      }),
    ),
    run: { id: run.id, status: run.status, failure: run.failure },
  };
}

/**
 * What input sources render against. `run.outputs` are the run's outputs once it completed,
 * or what they would be now (possibly partial): after-tasks of a failed run read them too.
 */
export function templateContext(run: Run): Record<string, unknown> {
  const context = baseContext(run);
  context.run.outputs = run.outputs ?? outputsFrom(run, context);
  return context;
}

/** Values and sources a step would receive now. */
export function stepInputs(run: Run, step: Step): Record<string, { value: VarValue | undefined; source: string }> {
  const context = templateContext(run);
  return Object.fromEntries(
    Object.entries(step.inputs).map(([name, wiring]) => [
      name,
      { value: resolveValue(wiring.source, context), source: `${wiring.label}${wiring.auto ? " (auto)" : ""}` },
    ]),
  );
}

/**
 * A step's timeout for an attempt starting now. A templated `timeout` renders with the step's
 * input values; an empty value falls back to the step's `timeoutMs` (the defaults' timeout).
 */
export function resolveTimeout(
  step: Step,
  values: Record<string, { value: VarValue | undefined }>,
): { ok: true; timeoutMs: number | undefined } | { ok: false; error: string } {
  if (step.timeout === undefined) return { ok: true, timeoutMs: step.timeoutMs };
  let empty = false;
  const text = replaceRefs(step.timeout, (ref) => {
    const value = values[ref.slice("inputs.".length)]?.value;
    if (value === undefined || value === "") empty = true;
    return value === undefined ? "" : String(value);
  });
  if (empty) return { ok: true, timeoutMs: step.timeoutMs };
  const timeoutMs = parseDuration(text);
  if (timeoutMs === null) return { ok: false, error: `step "${step.id}": timeout "${step.timeout}" gave "${text}", expected a duration such as 30m or 2h` };
  return { ok: true, timeoutMs };
}

export interface StartedStep {
  attempt: Attempt;
  /** First prompt for the step agent: rendered step prompt, inputs, feedback and brief. */
  prompt: string;
  material?: StepPromptMaterial;
}

/** Records a new attempt for a ready agent step. `guardUnarmed`: the readonly guard's starting snapshot could not be read. */
export function startAttempt(
  run: Run,
  stepId: string,
  input: { agentId: string; brief: string; now: string; readonlySnapshot: string | null; guardUnarmed?: boolean; reportToken?: string; host?: StepHost },
): StartedStep {
  assertLive(run, stepId);
  const step = stepDef(run, stepId);
  const state = runStep(run, stepId);
  if (step.kind === "gate") throw new EngineError(`step "${stepId}" is a gate; call request_gate`);
  if (isPaused(run)) {
    throw new EngineError(`run ${run.id} is paused by a human: no step starts until it is resumed. End your turn; you are woken on resume.`);
  }
  if (state.status !== "ready") {
    throw new EngineError(`step "${stepId}" is ${state.status}, not ready (ready now: ${readySteps(run).join(", ") || "none"})`);
  }
  if (run.planningOnly && (input.guardUnarmed || input.readonlySnapshot === null || isAgentlessAttempt(input.agentId))) {
    throw new EngineError("Planning only. A guarded agent attempt is required.");
  }
  const receipt = requireReview(run, stepId, input.now);
  if (receipt && (input.brief.trim() || state.feedback?.trim())) {
    throw new EngineError("Unreviewed implementation instructions. Include them in a fresh plan review.");
  }
  const values = stepInputs(run, step);
  const timeout = resolveTimeout(step, values);
  if (!timeout.ok) throw new EngineError(timeout.error);
  const n = state.attempts.length + 1;
  const attempt: Attempt = {
    n,
    loop: state.loop,
    agentId: input.agentId,
    startedAt: input.now,
    endedAt: null,
    brief: input.brief,
    inputs: Object.fromEntries(Object.entries(values).map(([name, entry]) => [name, { value: formatValue(entry.value), source: entry.source }])),
    report: null,
    ...(input.reportToken ? { reportToken: input.reportToken } : {}),
    ...(input.host ? { host: input.host } : {}),
    lastMessage: null,
    outcome: null,
    turnEnd: null,
    readonlySnapshot: input.readonlySnapshot,
    infraFailure: null,
    guardUnarmed: input.guardUnarmed ?? false,
    reminded: false,
    silenceReminded: false,
    reopenedAt: null,
    timeoutMs: timeout.timeoutMs ?? null,
    checks: 0,
    nextCheckAt: null,
    progress: null,
    dependencyWait: null,
    waitedMs: 0,
    job: null,
    noRetry: false,
    tier: step.agent?.tier ?? null,
    retry: state.nextRetry ?? (n > 1 ? "interrupted" : null),
    target: "",
    prompt: "",
    waiting: null,
    agents: [],
  };
  const context = {
    inputs: Object.fromEntries(Object.entries(values).map(([name, entry]) => [name, entry.value])),
    run: { id: run.id, status: run.status, failure: run.failure, jobs: jobsText(run) },
    worktree: input.host?.cwd ?? workDir(run),
    attempt: n,
    loop: state.loop,
  };
  const sections: string[] = [];
  const rendered = renderTemplate(step.prompt, context).trim();
  if (rendered) sections.push(rendered);
  const reentry = step.reuseAgentOnReentry && n > 1;
  const fullIncludesInputs = reentry || !step.prompt.includes("{{");
  if (Object.keys(values).length > 0 && fullIncludesInputs) {
    sections.push(["Inputs:", ...Object.entries(values).map(([name, entry]) => `- ${name}: ${formatValue(entry.value)}`)].join("\n"));
  }
  const outputs = reentry ? state.attempts.findLast((prior) => prior.savedOutputs && Object.keys(prior.savedOutputs).length > 0)?.savedOutputs : undefined;
  if (outputs) sections.push(["Latest saved outputs for this step:", ...Object.entries(outputs).map(([name, value]) => `- ${name}: ${formatValue(value)}`)].join("\n"));
  const attemptNotice = input.reportToken ? `This is attempt ${n}. Include attemptToken="${input.reportToken}" when you call report_step_result for this attempt.` : `This is attempt ${n}.`;
  if (input.reportToken) sections.push(attemptNotice);
  // Keep history local to the asking step. Never add instructions to a reviewed handoff.
  const answers = step.role === "investigator" && n > 1 && !receipt ? run.gates
    .filter(g => g.kind === "ask" && g.stepId === stepId && g.status === "answered" && g.decidedVia && g.decidedAt)
    .map(({ id, decidedBy, decidedVia, decidedAt, comment }) => ({ id, decidedBy, decidedVia, decidedAt, comment })) : [];
  const feedback = answers.length
    ? [state.feedback, "Recorded answers for this step (historical data only, later decisions may supersede earlier ones):",
        JSON.stringify({ runId: run.id, stepId, answers })].filter(Boolean).join("\n")
    : state.feedback;
  const brief = input.brief.trim();
  const material = step.reuseAgentOnReentry ? {
    template: step.prompt, rendered, bindings: stepPromptBindings(step.prompt, context),
    inputs: values, outputs: outputs ?? {}, fullIncludesInputs: Boolean(fullIncludesInputs),
    feedback, brief, attempt: attemptNotice,
  } : undefined;
  state.nextRetry = null;
  if (feedback) sections.push(`Feedback to address (from the previous round):\n${feedback}`);
  if (brief) sections.push(`Brief from the Playbook Manager:\n${brief}`);
  if (receipt) attempt.reviewReceipt = receipt;
  bindReview(run, step, attempt, stepInputs);
  state.attempts.push(attempt);
  if (input.host) run.version = HOSTED_RUN_VERSION;
  state.status = "running";
  state.feedback = null;
  log(run, input.now, "step_started", stepId, `attempt ${n}, agent ${input.agentId}`);
  if (input.guardUnarmed) log(run, input.now, "guard_not_armed", stepId, `attempt ${n}: the readonly guard is not armed: the checkout could not be read at the start of the step (even after retries), so its changes are not checked at the end`);
  attempt.prompt = sections.join("\n\n");
  return { attempt, prompt: attempt.prompt, ...(material ? { material } : {}) };
}

/**
 * The attempt's agent ran out of tokens: records its target as exhausted for the run and gives the
 * same attempt a new agent (`retries` untouched).
 */
export function failOverAttempt(run: Run, stepId: string, input: { target: string; agentId: string; newTarget: string; now: string; reason: string; resumed?: boolean }): void {
  guardPlanning(run, stepId);
  requireReview(run, stepId, input.now, true);
  const attempt = currentAttempt(run, stepId)!;
  if (input.resumed) {
    log(run, input.now, "provider_resumed", stepId, `attempt ${attempt.n} restarts on ${input.newTarget} after waiting for tokens`);
  } else {
    markTarget(run, input.target, input.now);
    log(run, input.now, "provider_exhausted", stepId, `${input.target} is out of tokens (${input.reason.slice(0, 200)}); attempt ${attempt.n} moves to ${input.newTarget}`);
  }
  attempt.waiting = null;
  setAttemptAgent(attempt, { agentId: input.agentId, target: input.newTarget, at: input.now, why: input.resumed ? "resumed" : "failover" });
  attempt.reminded = false;
  attempt.silenceReminded = false;
  // The new agent gets the whole timeout and silence window.
  attempt.reopenedAt = input.now;
}

/** Records the agent an attempt now runs on (its first one, or one replacing the previous agent). */
export function setAttemptAgent(attempt: Attempt, agent: AttemptAgent): void {
  if (attempt.agentId !== agent.agentId) delete attempt.reentryContext;
  attempt.agentId = agent.agentId;
  attempt.target = agent.target;
  attempt.agents.push(agent);
}

/**
 * The manager moves a running (or reported) attempt to another model: its new agent replaces the
 * old one in the same attempt (`retries` untouched), with the whole timeout and silence window.
 */
export function moveAttempt(run: Run, stepId: string, input: { agentId: string; target: string; now: string }): Attempt {
  requireReview(run, stepId, input.now, true);
  assertLive(run, stepId);
  const state = runStep(run, stepId);
  const attempt = state.attempts.at(-1);
  if (!attempt || (state.status !== "running" && state.status !== "reported")) {
    throw new EngineError(`step "${stepId}" is ${state.status}; only a running or reported step can move to another model`);
  }
  if (attempt.report) throw new EngineError(`step "${stepId}" attempt ${attempt.n} already reported ${attempt.report.outcome}: call complete_step (or nudge_step without model)`);
  const from = attempt.target || "its previous model";
  state.status = "running";
  attempt.lastMessage = null;
  attempt.endedAt = null;
  attempt.turnEnd = null;
  attempt.waiting = null;
  attempt.reminded = false;
  attempt.silenceReminded = false;
  attempt.reopenedAt = input.now;
  setAttemptAgent(attempt, { agentId: input.agentId, target: input.target, at: input.now, why: "model" });
  log(run, input.now, "step_model_changed", stepId, `attempt ${attempt.n} moves from ${from} to ${input.target} (the manager's model)`);
  return attempt;
}

/** Marks a target exhausted as of `now`, replacing an older (possibly expired) entry. */
export function markTarget(run: Run, target: string, now: string): void {
  run.exhausted = [...run.exhausted.filter((entry) => entry.target !== target), { target, at: now }];
}

/** `markTarget` for a target used on another host. */
export function markHostTarget(run: Run, serverId: string, target: string, now: string): void {
  run.hostExhausted = [...(run.hostExhausted ?? []).filter((entry) => entry.serverId !== serverId || entry.target !== target), { serverId, target, at: now }];
}

/** The marks of one host, in the shape `activeExhausted` and `exhaustedUntil` read. */
export function hostMarks(run: Run, serverId: string): Pick<Run, "exhausted" | "playbook"> {
  return { playbook: run.playbook, exhausted: (run.hostExhausted ?? []).filter((entry) => entry.serverId === serverId) };
}

/** `failOverAttempt` for an attempt on another host, where the new agent runs too. */
export function failOverHostedAttempt(run: Run, stepId: string, input: { serverId: string; target: string; agentId: string; newTarget: string; now: string; reason: string; resumed: boolean }): void {
  guardPlanning(run, stepId);
  requireReview(run, stepId, input.now, true);
  const attempt = currentAttempt(run, stepId)!;
  if (input.resumed) {
    log(run, input.now, "provider_resumed", stepId, `attempt ${attempt.n} restarts on ${input.newTarget} on host "${input.serverId}" after waiting for tokens`);
  } else {
    markHostTarget(run, input.serverId, input.target, input.now);
    log(run, input.now, "provider_exhausted", stepId, `${input.target} is out of tokens on host "${input.serverId}" (${input.reason}); attempt ${attempt.n} moves to ${input.newTarget} there`);
  }
  attempt.waiting = null;
  setAttemptAgent(attempt, { agentId: input.agentId, target: input.newTarget, at: input.now, why: input.resumed ? "resumed" : "failover" });
  attempt.reminded = false;
  attempt.silenceReminded = false;
  attempt.reopenedAt = input.now;
}

/** The targets still skipped at `nowMs`: marked less than the playbook's `exhaustedForMs` ago. */
export function activeExhausted(run: Pick<Run, "exhausted"> & { playbook: Pick<Run["playbook"], "exhaustedForMs"> }, nowMs: number = Date.now()): string[] {
  return run.exhausted.filter((entry) => nowMs - Date.parse(entry.at) < run.playbook.exhaustedForMs).map((entry) => entry.target);
}

/** When the first of `targets` is tried again: the earliest end of their `exhausted_for` (null if none is marked). */
export function exhaustedUntil(run: Pick<Run, "exhausted"> & { playbook: Pick<Run["playbook"], "exhaustedForMs"> }, targets: string[]): number | null {
  const ends = run.exhausted.filter((entry) => targets.includes(entry.target)).map((entry) => Date.parse(entry.at) + run.playbook.exhaustedForMs);
  return ends.length > 0 ? Math.min(...ends) : null;
}

/**
 * Every provider of the attempt's role is out of tokens and the playbook says wait: the attempt
 * keeps its place (the step stays running) until `until`. Returns false once `max_wait` is spent.
 */
export function startWaiting(run: Run, stepId: string, input: { target: string; reason: string; now: string; resetAt: number | null }): boolean {
  const attempt = currentAttempt(run, stepId)!;
  const since = attempt.waiting?.since ?? input.now;
  const limit = run.playbook.maxWaitMs === null ? null : Date.parse(since) + run.playbook.maxWaitMs;
  if (limit !== null && Date.parse(input.now) >= limit) return false;
  const reset = input.resetAt ?? Date.parse(input.now) + run.playbook.exhaustedForMs;
  const until = new Date(Math.max(Date.parse(input.now), limit === null ? reset : Math.min(reset, limit))).toISOString();
  if (!attempt.waiting) log(run, input.now, "provider_waiting", stepId, `${input.target} is out of tokens (${input.reason.slice(0, 200)}) and no other provider is left; attempt ${attempt.n} waits until ${until}`);
  attempt.waiting = { since, until };
  return true;
}

/** Records a target as out of tokens although no agent could be moved to another one. */
export function markExhausted(run: Run, stepId: string, target: string, now: string, reason: string): void {
  markTarget(run, target, now);
  log(run, now, "provider_exhausted", stepId, `${target} is out of tokens (${reason.slice(0, 200)}); no other provider is left for this role`);
}

export function currentAttempt(run: Run, stepId: string): Attempt | null {
  return runStep(run, stepId).attempts.at(-1) ?? null;
}

/** Finds the run step whose latest attempt belongs to this agent. */
export function findAttemptByAgent(run: Run, agent: AgentKey): { stepId: string; attempt: Attempt } | null {
  for (const [stepId, state] of Object.entries(run.steps)) {
    const attempt = state.attempts.at(-1);
    if (attempt && attemptAgent(attempt) === agent) return { stepId, attempt };
  }
  return null;
}

/** Checks a report's outputs against the step's declared types. All declared outputs are required. */
export function validateOutputs(
  step: Step,
  outputs: Record<string, unknown>,
): { ok: true; outputs: Record<string, VarValue> } | { ok: false; errors: string[] } {
  const result: Record<string, VarValue> = {};
  const errors: string[] = [];
  for (const [name, def] of Object.entries(step.outputs)) {
    const raw = outputs[name];
    if (raw === undefined || raw === null || raw === "") {
      errors.push(`missing output "${name}" (${def.type})`);
      continue;
    }
    const coerced = coerceValue(def, raw);
    if (coerced.ok) result[name] = coerced.value;
    else errors.push(`output "${name}": ${coerced.error}`);
  }
  for (const name of Object.keys(outputs)) {
    if (!step.outputs[name]) errors.push(`unknown output "${name}" (declared: ${Object.keys(step.outputs).join(", ") || "none"}). Loop feedback is not an output: put it in complete_step's "summary".`);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, outputs: result };
}

/**
 * A hand-off's outputs are the singleton's, all set only when its job leaves with the first
 * outcome; a job ended early (no_deploy, stopped, ejected) brings what it has.
 */
function outputsRequired(step: Step, outcome: string): boolean {
  // The implicit `failure` is not a result: declared outputs are optional (those given are still typed).
  if (outcome === "failure") return false;
  return !(step.kind === "handoff" && outcome !== step.outcomes[0]);
}

/** The declared outputs a report gives with the right type; missing or wrong ones are left out. */
function partialOutputs(step: Step, outputs: Record<string, unknown>): Record<string, VarValue> {
  const result: Record<string, VarValue> = {};
  for (const [name, def] of Object.entries(step.outputs)) {
    const raw = outputs[name];
    if (raw === undefined || raw === null || raw === "") continue;
    const coerced = coerceValue(def, raw);
    if (coerced.ok) result[name] = coerced.value;
  }
  return result;
}

/** Stores a step agent's report on its running attempt. */
export function recordReport(
  run: Run,
  agent: AgentKey,
  report: { outcome: string; summary: string; outputs: Record<string, unknown> },
  now: string,
  attemptToken?: string,
): { stepId: string } {
  const found = findAttemptByAgent(run, agent);
  if (!found) throw new EngineError("this agent is not the current attempt of any step");
  const { stepId, attempt } = found;
  if (run.planningOnly && (attempt.report || run.steps[stepId]?.status !== "running")) {
    throw new EngineError("Planning only. A stale or duplicate report cannot replace evidence.");
  }
  if (attempt.reportToken) {
    if (attempt.reportToken !== attemptToken) {
      throw new EngineError("report refused: use the attemptToken from your current attempt's instructions");
    }
    const status = runStep(run, stepId).status;
    if (status !== "running" && status !== "reported") throw new EngineError("this attempt is no longer accepting reports");
  }
  assertLive(run, stepId);
  const step = stepDef(run, stepId);
  if (attempt.endedAt !== null && attempt.report !== null) throw new EngineError("this attempt already reported");
  if (!step.outcomes.includes(report.outcome)) {
    throw new EngineError(`outcome "${report.outcome}" is not allowed; use one of: ${step.outcomes.join(", ")}`);
  }
  let outputs: Record<string, VarValue> = {};
  const kind = defaultTransition(step, report.outcome).kind;
  // A failure, or a question for a human (`ask`), is not a result: no outputs expected.
  if (report.outcome === "failure") {
    outputs = partialOutputs(step, report.outputs);
  } else if (kind !== "ask" && !outputsRequired(step, report.outcome)) {
    outputs = partialOutputs(step, report.outputs);
  } else if (kind !== "ask") {
    const checked = validateOutputs(step, report.outputs);
    if (!checked.ok) throw new EngineError(`report refused: ${checked.errors.join("; ")}. Fix these and call report_step_result again.`);
    outputs = checked.outputs;
  } else if (kind === "ask") {
    // Kept as given, for an ask choice that ends the step with `outputs` reading `report.outputs`.
    outputs = partialOutputs(step, report.outputs);
  }
  if (report.outcome === "revise") rememberRejection(run, step, attempt, report.summary, now);
  attempt.report = { outcome: report.outcome, summary: report.summary, outputs };
  log(run, now, "step_reported", stepId, `${report.outcome}: ${report.summary}`);
  return { stepId };
}

/**
 * Records an automatic (script or hand-off) result. A result the step refuses (an outcome it does not
 * declare, bad outputs) becomes a failure report instead of an error: nobody is there to read one.
 * That failure is written directly, since a step need not declare "failure" among its outcomes.
 */
export function recordAutomaticReport(
  run: Run,
  attemptId: string,
  result: { outcome: string; summary: string; outputs: Record<string, unknown> },
  now: string,
): void {
  try {
    recordReport(run, attemptId, result, now);
  } catch (error) {
    const found = findAttemptByAgent(run, attemptId);
    if (!found) throw error;
    const summary = `${result.summary} (result refused: ${error instanceof Error ? error.message : String(error)})`;
    found.attempt.report = { outcome: "failure", summary, outputs: {} };
    log(run, now, "step_reported", found.stepId, `failure: ${summary}`);
  }
}

/** The step agent's turn ended. Moves a running step to reported. */
export function endTurn(
  run: Run,
  agent: AgentKey,
  input: { turnEnd: NonNullable<Attempt["turnEnd"]>; lastMessage: string | null; now: string },
): { stepId: string; attempt: Attempt } | null {
  const found = findAttemptByAgent(run, agent);
  if (!found) return null;
  const state = run.steps[found.stepId]!;
  if (state.status !== "running") return null;
  found.attempt.endedAt = input.now;
  found.attempt.turnEnd = input.turnEnd;
  if (!found.attempt.report) found.attempt.lastMessage = input.lastMessage;
  state.status = "reported";
  log(run, input.now, "step_turn_ended", found.stepId, input.turnEnd);
  return found;
}

/**
 * nudge_step on a reported step: the agent works again and its next turn end reports again.
 * A timed-out attempt drops the plugin's timeout failure, so the agent's next report_step_result
 * replaces it; its timeout counts again from now.
 */
export function reopenAttempt(run: Run, stepId: string, now: string): Attempt {
  requireReview(run, stepId, now, true);
  assertLive(run, stepId);
  const state = runStep(run, stepId);
  const attempt = state.attempts.at(-1);
  if (state.status !== "reported" || !attempt) throw new EngineError(`step "${stepId}" is ${state.status}; only a reported step can be reopened`);
  const timedOut = attempt.turnEnd === "timeout";
  if (timedOut) {
    attempt.report = null;
    attempt.lastMessage = null;
  }
  state.status = "running";
  attempt.endedAt = null;
  attempt.turnEnd = null;
  attempt.reopenedAt = now;
  attempt.silenceReminded = false;
  log(run, now, "step_reopened", stepId, timedOut ? `attempt ${attempt.n}, after its timeout` : `attempt ${attempt.n}`);
  return attempt;
}

/** Undoes `reopenAttempt` when the message that was to start the new turn never left: the attempt is again as `before`. */
export function closeAttemptAgain(run: Run, stepId: string, before: Attempt, why: string, now: string): void {
  const state = runStep(run, stepId);
  const attempt = state.attempts.at(-1);
  if (state.status !== "running" || attempt?.n !== before.n || attempt.agentId !== before.agentId) return;
  state.attempts[state.attempts.length - 1] = structuredClone(before);
  state.status = "reported";
  log(run, now, "step_reopen_undone", stepId, `attempt ${before.n}: ${why}`);
}

export function defaultTransition(step: Step, outcome: string) {
  if (step.on[outcome]) return step.on[outcome]!;
  if (step.kind === "gate") return outcomeTransition(step, outcome);
  if (outcome === "failure") return { kind: "retry" } as const;
  if (outcome === step.outcomes[0] || outcome === "success") return { kind: "complete" } as const;
  return { kind: "fail" } as const;
}

function finish(run: Run, status: "completed" | "failed" | "canceled", detail: string, now: string, fx: Effects): void {
  for (const [stepId, state] of Object.entries(run.steps)) {
    if (state.status !== "running") continue;
    const attempt = state.attempts.at(-1);
    if (attempt) {
      fx.cancelAgents.push(attemptAgent(attempt));
      attempt.turnEnd = "canceled";
      attempt.endedAt = now;
    }
    state.status = "failed";
    log(run, now, "step_canceled", stepId, detail);
  }
  archiveEnded(run, run.playbook.steps.map((step) => step.id), fx);
  for (const gate of run.gates) {
    if (gate.status === "pending") {
      gate.status = "rejected";
      gate.comment = `run ${status}`;
      gate.decidedAt = now;
    }
  }
  run.status = status;
  if (status !== "completed") run.failure = detail;
  log(run, now, `run_${status}`, null, detail);
  fx.notes.push(`Run ${run.id} ${status}${status === "completed" ? "" : `: ${detail}`}.`);
}

function outputsFrom(run: Run, context: Record<string, unknown>): Record<string, VarValue> {
  const outputs: Record<string, VarValue> = {};
  for (const [name, def] of Object.entries(run.playbook.outputs)) {
    if (def.source === "") continue;
    const value = resolveValue(def.source, context);
    if (value === undefined) continue;
    const coerced = coerceValue(def, value);
    if (coerced.ok) outputs[name] = coerced.value;
  }
  return outputs;
}

function completeRun(run: Run, now: string, fx: Effects): void {
  if (run.planningOnly) return holdPlan(run, run.planningOnly.review, "end of planning", now, fx.notes);
  run.outputs = outputsFrom(run, baseContext(run));
  finish(run, "completed", "", now, fx);
  // A step on another host may have given them: on one line there, for the manager's message.
  const text = run.version === HOSTED_RUN_VERSION ? (value: VarValue) => hostText(String(value), HOST_VALUE_MAX) : String;
  const shown = Object.entries(run.outputs).map(([name, value]) => `${name}=${text(value)}`).join(", ");
  if (shown) fx.notes.push(`Outputs: ${shown}.`);
  startAutoTasks(run, now, fx);
}

/** The main graph failed: the run is failed, then its auto after-tasks start. */
function failMain(run: Run, detail: string, now: string, fx: Effects): void {
  finish(run, "failed", detail, now, fx);
  startAutoTasks(run, now, fx);
}

/** Where `end` / `fail` lead: the run for a main step, only its task for an after-step. */
function endFlow(run: Run, step: Step, status: "completed" | "failed", detail: string, now: string, fx: Effects): void {
  if (run.planningOnly) return holdPlan(run, step.id, status, now, fx.notes);
  if (step.afterTask) finishTask(run, step.afterTask, status, detail, now, fx);
  else if (status === "completed") completeRun(run, now, fx);
  else failMain(run, detail, now, fx);
}

// ---------------------------------------------------------------- after-tasks

function resetBlockResults(run: Run, steps: Iterable<string>): void {
  if (!run.blockOutcomes) return;
  for (const id of steps) {
    for (const prefix of Object.keys(run.blockOutcomes)) {
      if (id.startsWith(`${prefix}.`)) delete run.blockOutcomes[prefix];
    }
  }
}

function launchTask(run: Run, taskId: string, now: string, fx: Effects): string[] {
  if (run.planningOnly) throw new EngineError("Planning only. After-tasks are disabled.");
  const task = afterTaskDef(run, taskId);
  run.after[taskId] = { status: "running", startedAt: now, endedAt: null, detail: null };
  log(run, now, "after_started", null, taskId);
  for (const stepId of task.steps) {
    const state = run.steps[stepId]!;
    state.status = "pending";
    state.outputs = {};
    state.branch = null;
    state.completedSeq = null;
  }
  const { ready } = refreshReady(run, now, fx);
  return ready.filter((id) => task.steps.includes(id));
}

function afterNote(run: Run, started: string[], ready: string[]): string {
  return `After-task${started.length === 1 ? "" : "s"} started: ${started.join(", ")}. ${started.length === 1 ? "It does" : "They do"} not change the run's result (${run.status}). Ready: ${readyList(run, ready) || "none"}; start ${ready.length === 1 ? "it" : "them"} like any step.`;
}

/** Starts the `auto` after-tasks of a run that just completed or failed. */
function startAutoTasks(run: Run, now: string, fx: Effects): void {
  if (run.planningOnly) return;
  const auto = run.playbook.after.filter((task) => task.trigger === "auto" && run.after[task.id]?.status === "pending");
  if (auto.length === 0) return;
  const ready = auto.flatMap((task) => launchTask(run, task.id, now, fx));
  fx.notes.push(afterNote(run, auto.map((task) => task.id), ready));
}

/** A run that ends without its after-tasks (canceled, manager lost): auto ones will never start, except those with `auto.on_canceled` when `canceled`. */
function skipAutoTasks(run: Run, reason: string, now: string, canceled = false): void {
  for (const task of run.playbook.after) {
    const state = run.after[task.id];
    if (task.trigger !== "auto" || !state || state.status !== "pending") continue;
    if (canceled && task.onCanceled) continue;
    run.after[task.id] = { ...state, status: "canceled", endedAt: now, detail: reason };
  }
}

/** Ends an after-task. The run's status does not change. */
function finishTask(run: Run, taskId: string, status: "completed" | "failed" | "canceled", detail: string, now: string, fx: Effects): void {
  const task = afterTaskDef(run, taskId);
  for (const stepId of task.steps) {
    const state = run.steps[stepId]!;
    if (state.status === "ready" || state.status === "queued") state.status = "pending";
    if (state.status !== "running") continue;
    const attempt = state.attempts.at(-1);
    if (attempt) {
      fx.cancelAgents.push(attemptAgent(attempt));
      attempt.turnEnd = "canceled";
      attempt.endedAt = now;
    }
    state.status = "failed";
    log(run, now, "step_canceled", stepId, detail || `after-task ${status}`);
  }
  archiveEnded(run, task.steps, fx);
  for (const gate of run.gates) {
    if (gate.status === "pending" && task.steps.includes(gate.stepId)) {
      gate.status = "rejected";
      gate.comment = `after-task ${status}`;
      gate.decidedAt = now;
    }
  }
  const state = run.after[taskId]!;
  run.after[taskId] = { ...state, status, endedAt: now, detail: detail || null };
  log(run, now, `after_${status}`, null, `${taskId}${detail ? `: ${detail}` : ""}`);
  fx.notes.push(`After-task "${taskId}" ${status}${detail ? `: ${detail}` : ""}. The run stays ${run.status}.`);
  const still = runningAfterTasks(run);
  fx.notes.push(still.length > 0 ? `After-tasks still running: ${still.join(", ")}.` : "No after-task is running any more.");
}

/** A human starts a `manual` after-task of a finished run. */
export function startAfterTask(run: Run, taskId: string, now: string): Effects {
  const task = afterTaskDef(run, taskId);
  if (!isTerminal(run.status)) throw new EngineError(`run ${run.id} is ${run.status}; after-tasks start once it has ended`);
  if (task.trigger !== "manual") throw new EngineError(`after-task "${taskId}" starts on its own (trigger: auto)`);
  const status = run.after[taskId]?.status ?? "pending";
  if (status !== "pending") throw new EngineError(`after-task "${taskId}" is ${status}; it runs once`);
  // A pause left on the ended run must not hold the task a human starts now.
  run.pausedAt = null;
  run.providerSafetyStop = null;
  const fx = effects();
  const ready = launchTask(run, taskId, now, fx);
  fx.notes.push(afterNote(run, [taskId], ready));
  return fx;
}

function markCompleted(run: Run, stepId: string, now: string, fx: Effects): void {
  setCompleted(run, stepId, now, fx);
  advance(run, stepId, now, fx);
}

function setCompleted(run: Run, stepId: string, now: string, fx: Effects): void {
  const state = run.steps[stepId]!;
  state.status = "completed";
  state.completedSeq = run.seq + 1;
  log(run, now, "step_completed", stepId, state.attempts.at(-1)?.outcome ?? "approved");
  if (!stepDef(run, stepId).reuseAgentOnReentry) archiveDone(run, stepId, fx);
}

/** A completed step's agents are no longer needed. */
function archiveDone(run: Run, stepId: string, fx: Effects): void {
  if (stepDef(run, stepId).archiveAgents === false) return;
  fx.archiveAgents.push(...new Set(run.steps[stepId]!.attempts.filter(({ agentId }) => !isAgentlessAttempt(agentId)).map(attemptAgent)));
}

/**
 * The flow these steps belong to ended (completed, failed or canceled): the agents of the
 * ones that did not complete (failed, canceled, or left reported or pending) are no longer
 * needed either. Completed steps archived theirs when they completed.
 */
function archiveEnded(run: Run, stepIds: readonly string[], fx: Effects): void {
  for (const stepId of stepIds) {
    if (run.steps[stepId]!.status !== "completed" || stepDef(run, stepId).reuseAgentOnReentry) archiveDone(run, stepId, fx);
  }
}

/** After a step finished: ends its flow (the run, or its after-task) when all of it is done, else makes the next steps ready. */
function advance(run: Run, stepId: string, now: string, fx: Effects): void {
  const task = stepDef(run, stepId).afterTask;
  const flow = run.playbook.steps.filter((step) => step.afterTask === task);
  if (flow.every((step) => isStepDone(run.steps[step.id]!.status))) {
    if (task) finishTask(run, task, "completed", "", now, fx);
    else completeRun(run, now, fx);
    return;
  }
  const { ready, queued } = refreshReady(run, now, fx);
  // A branch can finish the flow inside refreshReady. After-tasks have their own status.
  if (task ? run.after[task]?.status !== "running" : isTerminal(run.status)) return;
  // Skipped steps (`when`) may leave the flow with nothing more to run.
  if (flow.every((step) => isStepDone(run.steps[step.id]!.status))) {
    if (task) finishTask(run, task, "completed", "", now, fx);
    else completeRun(run, now, fx);
    return;
  }
  if (ready.length > 0) fx.notes.push(`Ready: ${readyList(run, ready)}.`);
  if (queued.length > 0) fx.notes.push(queueNote(run, queued));
}

/**
 * An `end` transition. At top level it completes the run. Inside a sub-playbook block it
 * ends only the innermost block: the step completes, the block's other unfinished steps are
 * skipped (running agents canceled, pending gates closed), and the parent goes on with the
 * steps that need the block. The block's outputs are whatever its completed steps produced.
 * With an `outcome` other than the block's first, the parent step's `on` decides instead:
 * `end` ends the block around it (or the run) in turn, `fail` fails the run.
 */
function endFrom(run: Run, stepId: string, outcome: string | undefined, now: string, fx: Effects): void {
  const step = stepDef(run, stepId);
  if (run.planningOnly) {
    setCompleted(run, stepId, now, fx);
    return holdPlan(run, stepId, outcome ?? "end", now, fx.notes);
  }
  const prefix = scopeOf(run, step, stepId);
  if (prefix === null) {
    run.steps[stepId]!.status = "completed";
    if (!step.reuseAgentOnReentry) archiveDone(run, stepId, fx);
    if (outcome) log(run, now, "run_outcome", stepId, outcome);
    endFlow(run, step, "completed", "", now, fx);
    return;
  }
  setCompleted(run, stepId, now, fx);
  endBlock(run, step, prefix, outcome, `"${stepId}"`, now, fx);
}

/** The block an `end` from `id` (a step, or a block's prefix) ends; null = its whole flow (the run, or its after-task). */
function scopeOf(run: Run, step: Step, id: string): string | null {
  const block = innermostBlock(run.playbook, id);
  // An after-task that is a sub-playbook is a block too: an `end` at its top level ends the task.
  return block === step.afterTask ? null : block;
}

/** Skips the block's unfinished steps, then follows the block's outcome through its parent step's `on`. */
function endBlock(run: Run, step: Step, prefix: string, outcome: string | undefined, by: string, now: string, fx: Effects): void {
  const skipped: string[] = [];
  for (const id of blockStepIds(run.playbook, prefix)) {
    const state = run.steps[id]!;
    if (isStepDone(state.status)) continue;
    if (state.status === "running") {
      const attempt = state.attempts.at(-1);
      if (attempt) {
        fx.cancelAgents.push(attemptAgent(attempt));
        attempt.turnEnd = "canceled";
        attempt.endedAt = now;
      }
    }
    state.status = "skipped";
    state.queuedAt = null;
    state.completedSeq = null;
    skipped.push(id);
    log(run, now, "step_skipped", id, `block "${prefix}" ended by ${by}`);
  }
  for (const gate of run.gates) {
    if (gate.status === "pending" && skipped.includes(gate.stepId)) {
      gate.status = "rejected";
      gate.comment = `block "${prefix}" ended`;
      gate.decidedAt = now;
    }
  }
  const block = run.playbook.blocks[prefix];
  if (outcome) (run.blockOutcomes ??= {})[prefix] = outcome;
  const routed = outcome !== undefined && outcome !== block?.outcomes?.[0];
  fx.notes.push(`${by} ended block "${prefix}"${routed ? ` with "${outcome}"` : ""}${skipped.length ? `; skipped: ${skipped.join(", ")}` : ""}.`);
  const transition = routed ? block?.on?.[outcome!] : undefined;
  if (transition?.kind === "end") {
    log(run, now, "block_outcome", null, `${prefix}: ${outcome} → end`);
    const parent = scopeOf(run, step, prefix);
    if (parent !== null) {
      endBlock(run, step, parent, transition.outcome, `block "${prefix}" (${outcome})`, now, fx);
      return;
    }
    if (transition.outcome) log(run, now, "run_outcome", null, transition.outcome);
    endFlow(run, step, "completed", "", now, fx);
    return;
  }
  if (transition?.kind === "fail") {
    log(run, now, "block_outcome", null, `${prefix}: ${outcome} → fail`);
    endFlow(run, step, "failed", `block "${prefix}" ended with "${outcome}"`, now, fx);
    return;
  }
  advance(run, step.id, now, fx);
}

/**
 * A goto that crosses a block boundary starts the entered or exited block afresh: the loop
 * counters (and granted allowances) of the transitions inside it go back to 0, so a
 * `max_loops` inside a block holds per pass, not per run. A goto inside the same block never
 * resets it. `loopTotals` keeps the cumulative counts.
 */
function resetBlockLoops(run: Run, source: string, target: string): void {
  const prefixes = new Set<string>();
  // A block whose pass already finished starts afresh the next time the flow reaches it,
  // even when the goto lands on a step before the block instead of inside it.
  for (const prefix of Object.keys(run.playbook.blocks)) {
    if (blockStepIds(run.playbook, prefix).every((id) => isStepDone(run.steps[id]!.status))) prefixes.add(`${prefix}.`);
  }
  for (const [path, other] of [[target, source], [source, target]] as const) {
    const parts = path.split(".");
    for (let i = 1; i < parts.length; i++) {
      const prefix = `${parts.slice(0, i).join(".")}.`;
      if (!other.startsWith(prefix)) prefixes.add(prefix);
    }
  }
  for (const prefix of prefixes) {
    for (const counters of [run.loops, run.loopAllowance]) {
      for (const key of Object.keys(counters)) if (key.startsWith(prefix)) delete counters[key];
    }
  }
}

function performGoto(run: Run, source: string, target: string, feedback: string, now: string, fx: Effects, delayMs?: number): void {
  if (run.planningOnly && target !== run.planningOnly.investigation) {
    throw new EngineError("Planning only. A loop can only return to investigation.");
  }
  const key = `${source}->${target}`;
  resetBlockLoops(run, source, target);
  run.loops[key] = (run.loops[key] ?? 0) + 1;
  run.loopTotals[key] = (run.loopTotals[key] ?? 0) + 1;
  const reset = new Set([target, ...descendantsOf(run.playbook.steps, target)]);
  resetBlockResults(run, reset);
  for (const stepId of reset) {
    const state = run.steps[stepId]!;
    if (state.status === "running") {
      const attempt = state.attempts.at(-1);
      if (attempt) {
        fx.cancelAgents.push(attemptAgent(attempt));
        attempt.turnEnd = "canceled";
        attempt.endedAt = now;
      }
    }
    state.status = "pending";
    state.outputs = {};
    state.branch = null;
    state.completedSeq = null;
    state.loop += 1;
    if (stepDef(run, stepId).reuseAgentOnReentry) state.nextRetry = null;
    state.waitUntil = null;
  }
  // The target is held back until the delay is over (refreshReady); the plugin releases it then.
  if (delayMs !== undefined) run.steps[target]!.waitUntil = new Date(Date.parse(now) + delayMs).toISOString();
  for (const gate of run.gates) {
    if (gate.status === "pending" && reset.has(gate.stepId)) {
      gate.status = "rejected";
      gate.comment = `reset by loop ${key}`;
      gate.decidedAt = now;
    }
  }
  run.steps[target]!.feedback = feedback || null;
  run.steps[target]!.nextRetry = delayMs !== undefined ? "recheck" : "feedback";
  log(run, now, "goto", source, `${key} (loop ${run.loops[key]})`);
  const { ready, queued } = refreshReady(run, now, fx);
  fx.notes.push(`Looping back to "${target}" (loop ${run.loops[key]})${delayMs !== undefined ? `, which starts in ${Math.round(delayMs / 1000)}s (delay)` : ""}. Ready: ${readyList(run, ready) || "none"}.`);
  if (queued.length > 0) fx.notes.push(queueNote(run, queued));
}

function gotoOrLimit(run: Run, step: Step, target: string, maxLoops: number | undefined, feedback: string, now: string, fx: Effects, decider?: GateDecider, delayMs?: number): void {
  const key = `${step.id}->${target}`;
  const limit = maxLoops === undefined ? Infinity : maxLoops + (run.loopAllowance[key] ?? 0);
  if ((run.loops[key] ?? 0) < limit) {
    performGoto(run, step.id, target, feedback, now, fx, delayMs);
    return;
  }
  run.steps[step.id]!.status = "waiting";
  // The count alone repeats: restart_run and a block's counter reset bring the same count back. A later gate of the same
  // base gets a suffix, so an id names one gate for the life of the run (ADR 2026-11-20-unique-loop-gate-ids).
  const base = `loop-${step.id}-${target}-${run.loops[key] ?? 0}`;
  const earlier = run.gates.filter((candidate) => candidate.id === base || candidate.id.startsWith(`${base}~`)).length;
  const gate: Gate = {
    id: earlier === 0 ? base : `${base}~${earlier + 1}`,
    kind: "loop_limit",
    stepId: step.id,
    gotoTarget: target,
    jobId: null,
    outcome: null,
    status: "pending",
    message: `Loop limit reached: "${step.id}" → "${target}" ran ${run.loops[key] ?? 0} times (max ${maxLoops}). Approve one more loop, or reject to fail the ${step.afterTask ? "after-task" : "run"}.\n\nLatest feedback: ${feedback || "(none)"}`,
    summary: `Loop limit reached: "${step.id}" → "${target}" ran ${run.loops[key] ?? 0} times (max ${maxLoops}). Approve one more loop, or reject to fail the ${step.afterTask ? "after-task" : "run"}.`,
    details: `Latest feedback: ${feedback || "(none)"}`,
    requestedAt: now,
    comment: feedback || null,
    decidedBy: null,
    decidedVia: null,
    decidedAt: null,
    ...openDecider(decider),
  };
  run.gates.push(gate);
  log(run, now, "gate_opened", step.id, gate.id);
  fx.notes.push(`Loop limit reached for ${key}: a human gate (${gate.id}) is open in the panel. ${askHumanText(gate, choicesOfGate(gate, step))}`);
}

/** A new gate's decider fields: a human unless the playbook names a manager or role decider. */
function openDecider(decider: GateDecider | undefined): Pick<Gate, "decider" | "deciderAgentId" | "escalated" | "escalatedAt"> {
  return { decider: decider ?? { by: "human" }, deciderAgentId: null, escalated: null, escalatedAt: null };
}

/** An `ask` transition: the step waits while a human answers, then goes back to the target with the answer. */
function openAskGate(run: Run, step: Step, outcome: string, transition: Extract<Transition, { kind: "ask" }>, summary: string, now: string, fx: Effects): void {
  run.steps[step.id]!.status = "waiting";
  const asked = run.gates.filter((gate) => gate.kind === "ask" && gate.stepId === step.id).length;
  // `{{ report.summary }}` shows the step's own question (its report's first line, capped) in the gate.
  const question = renderTemplate(transition.ask, { ...templateContext(run), report: { summary: askReportSummary(summary) } });
  const gate: Gate = {
    id: `ask-${step.id}-${asked + 1}`,
    kind: "ask",
    stepId: step.id,
    gotoTarget: transition.target,
    jobId: null,
    outcome,
    status: "pending",
    message: [question, summary].filter(Boolean).join("\n\n"),
    summary: question,
    details: summary,
    requestedAt: now,
    comment: null,
    decidedBy: null,
    decidedVia: null,
    decidedAt: null,
    ...openDecider(transition.decider),
  };
  run.gates.push(gate);
  log(run, now, "gate_opened", step.id, gate.id);
  fx.notes.push(`"${step.id}" needs input: a human gate (${gate.id}) is open in the panel. ${askHumanText(gate, choicesOfGate(gate, step))}`);
}

/** The manager's verdict on a reported (or running) agent step. */
export function completeStep(
  run: Run,
  stepId: string,
  input: { outcome: string; summary?: string; outputs?: Record<string, unknown>; now: string },
): Effects {
  assertLive(run, stepId);
  const step = stepDef(run, stepId);
  const state = runStep(run, stepId);
  if (step.kind === "gate") throw new EngineError(`step "${stepId}" is a gate; its outcome comes from a gate decision`);
  if (state.status !== "reported" && state.status !== "running") {
    throw new EngineError(`step "${stepId}" is ${state.status}; only a running or reported step can be completed`);
  }
  if (!step.outcomes.includes(input.outcome)) {
    throw new EngineError(`outcome "${input.outcome}" is not allowed; use one of: ${step.outcomes.join(", ")}`);
  }
  const attempt = state.attempts.at(-1)!;
  if (run.planningOnly && (state.status !== "reported" ||
    (attempt.report?.outcome ?? "failure") !== input.outcome)) {
    throw new EngineError("Planning only. A matching finished report is required.");
  }
  const fx = effects();
  const transition = defaultTransition(step, input.outcome);
  const summary = input.summary ?? attempt.report?.summary ?? attempt.lastMessage ?? "";

  if (transition.kind === "complete" || transition.kind === "end" || transition.kind === "goto") {
    const merged = { ...(attempt.report?.outputs ?? {}), ...(input.outputs ?? {}) };
    if (!outputsRequired(step, input.outcome)) {
      state.outputs = partialOutputs(step, merged);
    } else {
      const checked = validateOutputs(step, merged);
      if (!checked.ok) throw new EngineError(`cannot complete "${stepId}": ${checked.errors.join("; ")}`);
      state.outputs = checked.outputs;
    }
  }
  if (step.reuseAgentOnReentry && (transition.kind === "complete" || transition.kind === "end" || transition.kind === "goto")) {
    attempt.savedOutputs = state.outputs;
  }
  if (state.status === "running") {
    fx.cancelAgents.push(attemptAgent(attempt));
    attempt.turnEnd = attempt.turnEnd ?? "canceled";
    attempt.endedAt = attempt.endedAt ?? input.now;
  }
  if (input.outcome === "revise") rememberRejection(run, step, attempt, summary, input.now);
  attempt.outcome = input.outcome;
  state.summary = summary || null;
  log(run, input.now, "step_outcome", stepId, input.outcome);
  followOutcome(run, step, input.outcome, summary, input.now, fx);
  updateStatus(run);
  return fx;
}

/**
 * Whether the plugin may apply a reported outcome itself (`role.completion.auto`) instead of waking the
 * manager: null when it may, else why not. Applying must succeed (the same checks as completeStep) and
 * everything it makes ready must be an agent or script step; it must not end the run, open a gate (a
 * gate step, a loop limit, an ask) or make a gate, hand-off or fan-out step ready: those need the manager.
 */
export function autoCompleteBlocker(run: Run, stepId: string, input: { outcome: string; summary?: string; outputs?: Record<string, unknown>; now: string }): string | null {
  const step = stepDef(run, stepId);
  if (step.kind !== "agent" || !step.autoComplete?.includes(input.outcome)) return "the outcome is not one the step lists in role.completion.auto";
  if (run.batch || isPipeline(run)) return "a batch's steps are applied by its manager";
  const trial = reviewTrial(run);
  try {
    completeStep(trial, stepId, input);
    const blocked = trial.history.find(e => e.seq > run.seq && e.type === "review_blocked");
    if (blocked) return blocked.detail;
  } catch (error) {
    return `it cannot be applied (${error instanceof Error ? error.message : String(error)})`;
  }
  if (isTerminal(trial.status)) return `it would end the run (${trial.status})`;
  if (trial.gates.filter((gate) => gate.status === "pending").length > run.gates.filter((gate) => gate.status === "pending").length || trial.status === "waiting_gate") {
    return "it would open a gate";
  }
  for (const next of trial.playbook.steps) {
    if (trial.steps[next.id]!.status !== "ready" || run.steps[next.id]!.status === "ready" || !isStepLive(trial, next.id)) continue;
    if (next.kind !== "agent" && next.kind !== "script") return `step "${next.id}" would become ready and is a ${next.kind === "gate" ? "gate" : next.kind === "handoff" ? "hand-off" : next.kind === "fanout" ? "fan-out" : next.kind} step`;
  }
  return null;
}

/** Takes the transition of an agent or script step's outcome (from completeStep, or an ask choice with `outcome`). */
function followOutcome(run: Run, step: Step, outcome: string, summary: string, now: string, fx: Effects): void {
  const state = run.steps[step.id]!;
  const transition = defaultTransition(step, outcome);
  switch (transition.kind) {
    case "complete":
      markCompleted(run, step.id, now, fx);
      break;
    case "end":
      endFrom(run, step.id, transition.outcome, now, fx);
      break;
    case "fail":
      state.status = "failed";
      endFlow(run, step, "failed", `step "${step.id}" ended with "${outcome}"`, now, fx);
      break;
    case "retry": {
      // An attempt that failed on an unreadable checkout is infrastructure, not the step's fault: it uses no retry (3 per step at most).
      const infra = state.attempts.filter((a) => a.infraFailure).length;
      const counted = state.attempts.filter((a) => a.turnEnd !== "lost" && !a.infraFailure).length + Math.max(0, infra - MAX_FREE_INFRA_RETRIES);
      if (counted <= step.retries && !state.attempts.at(-1)!.noRetry) {
        if (holdForReview(run, step, now, fx)) break;
        state.status = "ready";
        state.feedback = summary ? `Previous attempt failed: ${summary}` : null;
        fx.notes.push(`"${step.id}" failed; retry ${counted}/${step.retries} allowed. Ready: ${readyList(run, readySteps(run))}.`);
      } else {
        state.status = "failed";
        endFlow(run, step, "failed", `step "${step.id}" failed after ${counted} attempt(s)`, now, fx);
      }
      break;
    }
    case "goto":
      gotoOrLimit(run, step, transition.target, transition.maxLoops, summary, now, fx, transition.decider, transition.delayMs);
      break;
    case "ask":
      openAskGate(run, step, outcome, transition, summary, now, fx);
      break;
  }
}

/**
 * The outputs an ask choice with `outcome` sets: its `outputs` templates (over the gate's
 * comment and choice, the step's last report and its inputs) merged over the last report's.
 * Checked like a report when the outcome completes, ends or loops; null otherwise.
 */
function askChoiceOutputs(run: Run, step: Step, choice: AskChoice, comment: string): Record<string, VarValue> | null {
  const attempt = run.steps[step.id]!.attempts.at(-1);
  const report = attempt?.report;
  const context = {
    gate: { comment, choice: choice.id },
    report: { summary: report?.summary ?? run.steps[step.id]!.summary ?? "", outputs: report?.outputs ?? {} },
    inputs: Object.fromEntries(Object.entries(attempt?.inputs ?? {}).map(([name, entry]) => [name, entry.value])),
  };
  const merged: Record<string, unknown> = { ...(report?.outputs ?? {}) };
  for (const [name, template] of Object.entries(choice.outputs ?? {})) {
    const value = resolveValue(template, context);
    merged[name] = value === undefined || value === "" ? "(none)" : value;
  }
  const kind = defaultTransition(step, choice.outcome!).kind;
  if (kind !== "complete" && kind !== "end" && kind !== "goto") return null;
  if (!outputsRequired(step, choice.outcome!)) return partialOutputs(step, merged);
  const checked = validateOutputs(step, merged);
  if (!checked.ok) throw new EngineError(`"${choice.label}" cannot complete "${step.id}": ${checked.errors.join("; ")}`);
  return checked.outputs;
}

/**
 * The labels of a gate step's choices that contain a template, rendered like the gate text. A label whose
 * references are unset or empty, or that renders to nothing, keeps its declared text (the buttons never go blank).
 */
function renderChoiceLabels(step: Step, context: Record<string, unknown>, hosted: boolean): Record<string, string> | undefined {
  const labels: Array<[string, string]> = [];
  for (const choice of step.choices) {
    const refs = templateRefs(choice.label);
    if (refs.length === 0) continue;
    if (refs.some((ref) => {
      const value = lookup(context, ref);
      return value === undefined || value === null || value === "";
    })) continue;
    const label = renderTemplate(choice.label, context);
    const rendered = hosted ? hostText(label, HOST_VALUE_MAX) : label.trim();
    if (rendered) labels.push([choice.id, rendered]);
  }
  return labels.length > 0 ? Object.fromEntries(labels) : undefined;
}

/** Opens the human gate of a ready gate step. */
export function requestGate(run: Run, stepId: string, summary: string, now: string, details = ""): Gate {
  assertLive(run, stepId);
  const step = stepDef(run, stepId);
  const state = runStep(run, stepId);
  if (step.kind !== "gate") throw new EngineError(`step "${stepId}" is not a gate`);
  if (state.status !== "ready") throw new EngineError(`gate "${stepId}" is ${state.status}, not ready`);
  // The question may read the run's inputs and the outputs of earlier steps ({{ steps.<id>.outputs.<name> }}).
  const context = templateContext(run);
  const question = step.gate ? renderTemplate(step.gate, context) : step.gate;
  const choiceLabels = renderChoiceLabels(step, context, run.version === HOSTED_RUN_VERSION);
  const gate: Gate = {
    id: `${stepId}-${state.attempts.length + run.gates.filter((g) => g.stepId === stepId).length + 1}`,
    kind: "gate",
    stepId,
    gotoTarget: null,
    jobId: null,
    outcome: null,
    status: "pending",
    message: [summary, question, details].filter(Boolean).join("\n\n"),
    summary,
    details: [question, details].filter(Boolean).join("\n\n"),
    requestedAt: now,
    comment: null,
    decidedBy: null,
    decidedVia: null,
    decidedAt: null,
    ...(choiceLabels ? { choiceLabels } : {}),
    ...openDecider(step.decider),
  };
  run.gates.push(gate);
  state.status = "waiting";
  log(run, now, "gate_opened", stepId, gate.id);
  updateStatus(run);
  return gate;
}

/** "a human", "the manager" or `role "x"`. */
export function deciderText(decider: GateDecider): string {
  return decider.by === "role" ? `role "${decider.role}"` : decider.by === "manager" ? "the manager" : "a human";
}

/**
 * The manager or role decider of a pending gate leaves it to a human, with its reason: the
 * gate then works as a human gate. Returns false when the gate is no longer pending.
 */
export function escalateGate(run: Run, ref: string, reason: string, now: string): boolean {
  const gate = findGate(run, ref);
  if (!gate || gate.status !== "pending" || gate.escalated !== null) return false;
  gate.escalated = reason.trim() || "no reason given";
  gate.escalatedAt = now;
  const note = `Left to a human by ${deciderText(gate.decider)}: ${gate.escalated}`;
  gate.details = [gate.details, note].filter(Boolean).join("\n\n");
  gate.message = [gate.message, note].filter(Boolean).join("\n\n");
  log(run, now, "gate_escalated", gate.stepId, `${gate.id}: ${gate.escalated}`);
  return true;
}

export interface DeferInput {
  reason: string;
  condition: GateWaitCondition;
  remindAt?: string | null;
  by: string;
}

function validIso(value: string, what: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new EngineError(`${what} "${value}" is not a date (ISO 8601, e.g. 2026-12-01T09:00:00Z)`);
  return ms;
}

/**
 * Sets an open human gate aside in Waiting, with a reason and what it waits for (gate deferral, ADR 2026-11-20-deferred-gates).
 * The gate stays pending: its choices, its decider and every decision rule are untouched, and it can still be decided.
 * Only the "needs review" classification changes. Never infers anything: the caller states the condition.
 */
export function deferGate(run: Run, ref: string, input: DeferInput, now: string): Gate {
  const gate = findGate(run, ref);
  if (!gate) throw new EngineError(`no gate "${ref}" in run ${run.id}`);
  if (gate.status !== "pending") throw new EngineError(`gate "${gate.id}" is not open (${gate.status}): nothing to defer`);
  if (!waitsForHuman(gate)) throw new EngineError(`gate "${gate.id}" is held by a role decider, not waiting for a human: nothing to defer`);
  const reason = input.reason.trim();
  if (!reason) throw new EngineError("a reason is required: why is this not decided now?");
  const nowMs = Date.parse(now);
  const condition = input.condition;
  if (condition.kind === "date" && validIso(condition.at, "the date") <= nowMs) throw new EngineError("the date is not in the future");
  if (condition.kind === "run_ended" && condition.runId === run.id) throw new EngineError("a gate cannot wait for the end of its own run: it ends only once the gate is decided");
  if (condition.kind === "gate_decided" && condition.runId === run.id && (findGate(run, condition.gateId)?.id === gate.id)) throw new EngineError("a gate cannot wait for its own decision");
  const remindAt = input.remindAt ?? null;
  if (remindAt !== null && validIso(remindAt, "the reminder date") <= nowMs) throw new EngineError("the reminder date is not in the future");
  gate.deferral = { reason, condition, remindAt, deferredAt: now, deferredBy: input.by, returnedAt: null, returnedBy: null, returnNote: null };
  log(run, now, "gate_deferred", gate.stepId, `${gate.id}: ${reason}`);
  return gate;
}

/** Brings a deferred gate back to review (by hand, by an agent, or because what it waited for happened). False when it is not deferred. */
export function returnGate(run: Run, ref: string, by: string, note: string | null, now: string): boolean {
  const gate = findGate(run, ref);
  if (!gate || !isDeferred(gate) || !gate.deferral) return false;
  gate.deferral.returnedAt = now;
  gate.deferral.returnedBy = by;
  gate.deferral.returnNote = note;
  log(run, now, "gate_returned", gate.stepId, `${gate.id}: back to review (${by})${note ? `: ${note}` : ""}`);
  return true;
}

/** Records the agent a role decider runs as. */
export function startGateDecider(run: Run, gateId: string, agentId: string, now: string): void {
  const gate = run.gates.find((candidate) => candidate.id === gateId);
  if (!gate) return;
  guardDecider(run, gate, null);
  gate.deciderAgentId = agentId;
  log(run, now, "gate_decider_started", gate.stepId, `${gate.id}: ${deciderText(gate.decider)}, agent ${agentId}`);
}

/** Finds the pending gate for a step id or gate id. */
export function findGate(run: Run, ref: string): Gate | null {
  // Runs from before ids were unique may hold several gates with one id: the pending one, else the latest.
  const sameId = run.gates.filter((gate) => gate.id === ref);
  const byId = sameId.find((gate) => gate.status === "pending") ?? sameId.at(-1);
  if (byId) return byId;
  const forStep = run.gates.filter((gate) => gate.stepId === ref);
  return forStep.find((gate) => gate.status === "pending") ?? forStep.at(-1) ?? null;
}

export interface GateDecision {
  /** A choice id of the gate; "approved" / "rejected" for loop-limit gates. */
  decision: string;
  comment: string | null;
  by: string | null;
  via: "panel" | "chat" | "manager" | "role";
  now: string;
}

/** Who took a decision, as the target step reads it: "the human", "the manager" or `the role "x"`. */
function deciderLabel(decision: GateDecision): string {
  return decision.via === "manager" ? "the manager" : decision.via === "role" ? `the role "${decision.by ?? "?"}"` : "the human";
}

/**
 * The feedback a decision passes to the step its goto leads to: the comment, as a human gave it,
 * or told apart when the manager or a role decided. Empty without a comment.
 */
function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function decisionFeedback(decision: GateDecision): string {
  const comment = decision.comment?.trim() ?? "";
  if (!comment) return "";
  return decision.via === "manager" || decision.via === "role" ? `${deciderLabel(decision)} decided: ${comment}` : comment;
}

/** Records a gate decision. The first decision wins; a second one returns the first. */
export function decideGate(run: Run, ref: string, decision: GateDecision): { gate: Gate; alreadyDecided: boolean; effects: Effects } {
  const gate = findGate(run, ref);
  if (!gate) throw new EngineError(`no gate "${ref}" in run ${run.id}`);
  const fx = effects();
  if (gate.status !== "pending") return { gate, alreadyDecided: true, effects: fx };
  if (gate.kind === "admission") return { gate, alreadyDecided: false, effects: decideAdmission(run, gate, decision, fx) };
  if (gate.kind === "permission") return { gate, alreadyDecided: false, effects: decidePermission(run, gate, decision, fx) };
  if (gate.kind === "manager_question") return { gate, alreadyDecided: false, effects: decideManagerQuestion(run, gate, decision, fx) };
  assertLive(run, gate.stepId);
  const choices = choicesOfGate(gate, stepDef(run, gate.stepId));
  const choice = choices.find((candidate) => candidate.id === decision.decision);
  if (!choice) throw new EngineError(`"${decision.decision}" is not a choice of gate "${gate.stepId}" (${choices.map((c) => c.id).join(", ")})`);
  if (choice.comment === "required" && !decision.comment?.trim()) throw new EngineError(`"${choice.label}" needs a comment`);
  if (decision.via === "manager" || decision.via === "role") {
    if (gate.decider.by !== decision.via) throw new EngineError(`gate "${gate.id}" is decided by ${deciderText(gate.decider)}, not by ${decision.via === "manager" ? "you" : "a role"}; ask a human`);
    if (gate.escalated !== null) throw new EngineError(`gate "${gate.id}" was left to a human (${gate.escalated}); ask a human`);
    if (!decision.comment?.trim()) throw new EngineError(`deciding gate "${gate.id}" without a human needs a comment with the reason`);
  }
  // A role agent still deciding stops once someone else decides.
  if (gate.deciderAgentId && decision.via !== "role") fx.archiveAgents.push(deciderAgent(gate)!);
  const step = stepDef(run, gate.stepId);
  const ask = gate.kind === "ask" ? askTransitionOf(gate, step) : null;
  const picked = ask ? askChoices(ask).find((candidate) => candidate.id === choice.id) : undefined;
  // Checked before the gate closes: outputs the step lacks refuse the decision.
  const outputs = picked?.outcome !== undefined ? askChoiceOutputs(run, step, picked, decision.comment?.trim() ?? "") : null;
  gate.status = decision.decision;
  gate.comment = decision.comment;
  gate.decidedBy = decision.by;
  gate.decidedVia = decision.via;
  gate.decidedAt = decision.now;
  log(run, decision.now, "gate_decided", gate.stepId, `${gate.id}: ${decision.decision} via ${decision.via}`);
  if (gate.kind === "ask" && picked?.outcome !== undefined) {
    // The step ends with the choice's outcome, as if it had reported it: it does not run again.
    const state = run.steps[gate.stepId]!;
    if (outputs) state.outputs = outputs;
    const attempt = state.attempts.at(-1);
    if (attempt) {
      if (picked.outcome === "revise") {
        rememberRejection(run, step, attempt, decision.comment?.trim() || state.summary || choice.label, decision.now);
      }
      attempt.outcome = picked.outcome;
      if (step.reuseAgentOnReentry && outputs) attempt.savedOutputs = outputs;
    }
    log(run, decision.now, "step_outcome", gate.stepId, `${picked.outcome} (${gate.id}: ${choice.id})`);
    fx.notes.push(`Gate ${gate.id}: the human chose "${choice.id}", so "${gate.stepId}" ends with "${picked.outcome}" without running again.`);
    followOutcome(run, step, picked.outcome, state.summary ?? "", decision.now, fx);
    updateStatus(run);
    return { gate, alreadyDecided: false, effects: fx };
  }
  if (gate.kind === "ask") {
    // Each choice goes to its own target. With declared choices the target also learns which
    // one the human picked; the single default "answered" passes the answer alone.
    const comment = decision.comment?.trim() ?? "";
    const feedback = ask?.choices?.length ? `${capitalized(deciderLabel(decision))} answered "${choice.id}"${comment ? `: ${comment}` : "."}` : decisionFeedback(decision);
    gotoOrLimit(run, step, picked?.target ?? gate.gotoTarget!, picked?.maxLoops, feedback, decision.now, fx, ask?.decider);
    updateStatus(run);
    return { gate, alreadyDecided: false, effects: fx };
  }
  if (gate.kind === "loop_limit") {
    if (decision.decision === "approved") {
      const key = `${gate.stepId}->${gate.gotoTarget}`;
      run.loopAllowance[key] = (run.loopAllowance[key] ?? 0) + 1;
      // The step's last feedback, then the decision's comment: the target addresses both.
      const latest = run.steps[gate.stepId]!.summary ?? "";
      const comment = decision.comment?.trim();
      const said = comment ? `On the loop limit, ${deciderLabel(decision)} said: ${comment}` : "";
      performGoto(run, gate.stepId, gate.gotoTarget!, [latest, said].filter(Boolean).join("\n\n"), decision.now, fx);
    } else {
      run.steps[gate.stepId]!.status = "failed";
      endFlow(run, step, "failed", `loop limit for "${gate.stepId}" → "${gate.gotoTarget}" rejected`, decision.now, fx);
    }
    updateStatus(run);
    return { gate, alreadyDecided: false, effects: fx };
  }
  const state = run.steps[gate.stepId]!;
  state.summary = decision.comment;
  const transition = defaultTransition(step, decision.decision);
  switch (transition.kind) {
    case "complete":
      markCompleted(run, gate.stepId, decision.now, fx);
      break;
    case "end":
      endFrom(run, gate.stepId, transition.outcome, decision.now, fx);
      break;
    case "goto":
      gotoOrLimit(run, step, transition.target, transition.maxLoops, decisionFeedback(decision), decision.now, fx, transition.decider);
      break;
    default:
      state.status = "failed";
      endFlow(run, step, "failed", `gate "${gate.stepId}" ${decision.decision}${decision.comment ? `: ${decision.comment}` : ""}`, decision.now, fx);
  }
  updateStatus(run);
  return { gate, alreadyDecided: false, effects: fx };
}

export interface SkipAutomaticRetro {
  actor: string;
  expectedSeq: number;
}

/**
 * Cancels the run and returns the agents to interrupt. While after-tasks run (the run has
 * ended), cancels them instead: the run's status does not change.
 */
export function cancelRun(run: Run, reason: string, now: string, skip?: SkipAutomaticRetro): Effects {
  if (skip) {
    if (skip.expectedSeq !== run.seq) throw new EngineError("Run changed. Check get_run before canceling.");
    if (!skip.actor.trim() || !reason.trim()) throw new EngineError("Skipping the retrospective requires an actor and a reason.");
    const lastStart = run.history.findLast((event) => event.type === "run_restarted" || (event.type === "after_started" && event.detail === "retro"));
    if (lastStart?.type === "after_started" || !canSkipAutomaticRetro(run)) throw new EngineError("Expected one pending automatic retro playbook enabled on cancellation.");
  }
  const fx = effects();
  run.pausedAt = null;
  run.providerSafetyStop = null;
  if (!isTerminal(run.status)) {
    finish(run, "canceled", reason, now, fx);
    if (skip) {
      // Make retro ineligible before any other task can launch or refresh the graph.
      const detail = `Automatic retro skipped on cancellation by ${skip.actor}: ${reason}`;
      run.after.retro = { status: "canceled", startedAt: null, endedAt: now, detail };
      log(run, now, "after_skipped", null, detail);
    }
    skipAutoTasks(run, "the run was canceled", now, true);
    startAutoTasks(run, now, fx);
    return fx;
  }
  const running = runningAfterTasks(run);
  if (running.length === 0) throw new EngineError(`run ${run.id} is ${run.status}`);
  for (const taskId of running) finishTask(run, taskId, "canceled", reason, now, fx);
  return fx;
}

/**
 * A human reopens a finished run from a step (see `restartBlocker`). The step and everything
 * downstream of it go back to pending, and so does every other main step that had not
 * finished (a parallel branch cut short by the cancel); completed steps elsewhere keep their
 * outputs. The run is running again, with no result, and its after-tasks are pending again
 * (they run once more when it ends). Loop counts are kept, so loop limits still apply.
 * An archived run is unarchived.
 */
export function restartRun(run: Run, stepId: string, input: { comment: string | null; by: string | null; now: string; model?: RunStep["nextModel"] }): Effects {
  const blocker = restartBlocker(run, stepId);
  if (blocker) throw new EngineError(blocker);
  const fx = effects();
  const { now } = input;
  // An after-task launched but not started (held by a quota or pace hold, or not picked up yet) is canceled: the restart supersedes it.
  const unstarted = runningAfterTasks(run);
  for (const taskId of unstarted) finishTask(run, taskId, "canceled", "restart", now, fx);
  if (unstarted.length > 0) setRateHold(run, null, now);
  const reset = new Set([stepId, ...descendantsOf(run.playbook.steps.filter((step) => !step.afterTask), stepId)]);
  resetBlockResults(run, reset);
  for (const step of run.playbook.steps) {
    if (step.afterTask) continue;
    const state = run.steps[step.id]!;
    if (!reset.has(step.id) && isStepDone(state.status)) continue;
    state.status = "pending";
    state.outputs = {};
    state.branch = null;
    state.completedSeq = null;
    state.queuedAt = null;
    state.nextModel = null;
    state.waitUntil = null;
  }
  run.steps[stepId]!.nextModel = input.model ?? null;
  run.steps[stepId]!.feedback = input.comment?.trim() ? `Restarted from this step by a human: ${input.comment.trim()}` : null;
  for (const task of run.playbook.after) {
    run.after[task.id] = { status: "pending", startedAt: null, endedAt: null, detail: null };
  }
  const previous = run.status;
  run.status = "running";
  run.failure = null;
  run.outputs = null;
  run.pausedAt = null;
  run.providerSafetyStop = null;
  run.archivedAt = null;
  run.workspaceArchive = null;
  run.seenAt = null;
  if (run.planningOnly) run.planningOnly.held = null;
  log(run, now, "run_restarted", stepId, `was ${previous}${input.by ? `, by ${input.by}` : ""}${input.comment?.trim() ? `: ${input.comment.trim()}` : ""}`);
  const { ready, queued } = refreshReady(run, now, fx);
  fx.notes.push(`The run (was ${previous}) restarted from "${stepId}". Ready: ${readyList(run, ready) || "none"}.`);
  if (input.model) fx.notes.push(`"${stepId}" runs on ${input.model.target} on its next attempt (the restart's model), unless start_step passes another model.`);
  if (queued.length > 0) fx.notes.push(queueNote(run, queued));
  updateStatus(run);
  return fx;
}

/** Stops the run for good (e.g. the manager was lost): fails it, or cancels its running after-tasks. No after-task starts. */
export function failRun(run: Run, reason: string, now: string): Effects {
  const fx = effects();
  run.pausedAt = null;
  run.providerSafetyStop = null;
  if (!isTerminal(run.status)) {
    finish(run, "failed", reason, now, fx);
    skipAutoTasks(run, reason, now);
  }
  for (const taskId of runningAfterTasks(run)) finishTask(run, taskId, "canceled", reason, now, fx);
  return fx;
}

/**
 * A run that already completed turns out to have broken a guard (isolation): a run with no manager has nobody to tell,
 * so it becomes failed, with the reason in `failure`. Returns false when the run was not completed.
 */
export function failCompletedRun(run: Run, reason: string, now: string): boolean {
  if (run.status !== "completed") return false;
  run.status = "failed";
  run.failure = reason;
  log(run, now, "run_failed", null, reason);
  return true;
}

/**
 * Pauses the run (drain): no step starts and the manager is not woken until resume. Steps
 * already running finish their turn; their reports wait in the inbox. Returns false if it
 * was already paused.
 */
export function pauseRun(run: Run, now: string, safetyStop: Run["providerSafetyStop"] = null): boolean {
  if (!isActive(run)) throw new EngineError(`run ${run.id} is ${run.status}; only an active run can be paused`);
  if (isPaused(run) && (!safetyStop || run.providerSafetyStop)) return false;
  run.pausedAt ??= now;
  run.providerSafetyStop = safetyStop;
  log(run, now, "run_paused", safetyStop?.stepId ?? null,
    safetyStop ? `provider safety stop for agent ${safetyStop.agentId}; operator review required` : "paused by a human");
  return true;
}

/** The accepted range of a quota priority: the playbook's `quota_limit.priority`. */
export const PRIORITY_MIN = -1000;
export const PRIORITY_MAX = 1000;

/** Throws unless `priority` is null (clear) or a whole number in the playbook's range. */
export function checkPriority(priority: number | null): void {
  if (priority !== null && (!Number.isInteger(priority) || priority < PRIORITY_MIN || priority > PRIORITY_MAX)) throw new EngineError(`priority must be a whole number from ${PRIORITY_MIN} to ${PRIORITY_MAX}, or null to clear the override`);
}

/**
 * Sets or clears the manual quota priority of a run (and the sticky `inheritChildPriority` flag when `inherit` is given). Returns
 * what changed; the history records a change of the priority only when it moves (a flag change alone is recorded too).
 */
export function setRunPriority(run: Run, priority: number | null, inherit: boolean | undefined, now: string, note: string): { from: number | null; changed: boolean } {
  checkPriority(priority);
  const from = run.priorityOverride ?? null;
  const flagBefore = run.inheritChildPriority ?? false;
  run.priorityOverride = priority;
  if (inherit !== undefined) run.inheritChildPriority = inherit;
  const moved = from !== priority;
  const flagMoved = inherit !== undefined && inherit !== flagBefore;
  if (moved || flagMoved) log(run, now, "priority_changed", null, `${moved ? `quota priority override ${from === null ? "none" : from} → ${priority === null ? "none (the playbook's)" : priority}` : "children inherit the priority"}${flagMoved ? (inherit ? "; new children inherit it" : "; children no longer inherit it") : ""}${note ? ` (${note})` : ""}`);
  return { from, changed: moved || flagMoved };
}

/**
 * Sets or clears the run's exemption from burn rate limiting (and the sticky `inheritChildExempt` flag when `inherit` is given). Throws on a
 * finished run. The history records a change of the exemption or of the flag; setting what is already set changes nothing.
 */
export function setRunExempt(run: Run, exempt: boolean, inherit: boolean | undefined, now: string, note: string): { from: boolean; changed: boolean } {
  if (!isActive(run)) throw new EngineError(`run ${run.id} is finished: its quota exemption cannot change`);
  const from = run.quotaExempt ?? false;
  const flagBefore = run.inheritChildExempt ?? false;
  run.quotaExempt = exempt;
  if (inherit !== undefined) run.inheritChildExempt = inherit;
  const moved = from !== exempt;
  const flagMoved = inherit !== undefined && inherit !== flagBefore;
  if (moved || flagMoved) log(run, now, "quota_exempt_changed", null, `${moved ? `quota: ${from ? "exempt" : "limited"} → ${exempt ? "exempt (not subject to burn rate limiting)" : "limited (back under the burn rate limits from its next step)"}` : "children follow the exemption"}${flagMoved ? (inherit ? "; new children follow it" : "; children no longer follow it") : ""}${note ? ` (${note})` : ""}`);
  return { from, changed: moved || flagMoved };
}

/**
 * Records a review finding an agent dismissed (ADR 2026-11-23-dismiss-finding). The guardrails are checked by the caller. Idempotent per
 * (pr, signature): a second dismissal keeps the first record and changes nothing.
 */
export function dismissFinding(run: Run, entry: Omit<DismissedFinding, "at">, now: string): { changed: boolean; entry: DismissedFinding } {
  const known = run.dismissedFindings.find((candidate) => candidate.pr === entry.pr && candidate.signature === entry.signature);
  if (known) return { changed: false, entry: known };
  const added = { ...entry, at: now };
  run.dismissedFindings.push(added);
  log(run, now, "finding_dismissed", null, `${entry.pr} ${entry.signature} ${entry.file} [${entry.severity}/${entry.category}] by ${entry.by}: ${entry.rationale.slice(0, 200)}`);
  return { changed: true, entry: added };
}

/** Lifts a pause. Returns false if the run was not paused. */
export function resumeRun(run: Run, now: string): boolean {
  if (!isPaused(run)) {
    run.pausedAt = null;
    run.providerSafetyStop = null;
    return false;
  }
  run.pausedAt = null;
  run.providerSafetyStop = null;
  log(run, now, "run_resumed", null, "resumed by a human");
  return true;
}

/**
 * Records that rate limiting holds (or no longer holds) the run's new steps. A change of kind, provider or window is a new
 * hold (`run_held`); a changed reason or retry time alone only updates the state. Returns "held", "released" or null.
 */
export function setRateHold(run: Run, hold: (Omit<RateHold, "since" | "estimatedCost" | "headroom" | "position" | "priority"> & Partial<Pick<RateHold, "estimatedCost" | "headroom" | "position" | "priority">>) | null, now: string): "held" | "released" | null {
  const current = run.rateHold;
  if (!hold) {
    if (!current) return null;
    run.rateHold = null;
    log(run, now, "run_released", null, `rate limit hold lifted (was: ${current.reason})`);
    return "released";
  }
  const detail = { estimatedCost: hold.estimatedCost ?? null, headroom: hold.headroom ?? null, position: hold.position ?? null, priority: hold.priority ?? null };
  if (current && current.kind === hold.kind && current.provider === hold.provider && current.window === hold.window) {
    run.rateHold = { ...current, reason: hold.reason, retryAt: hold.retryAt, ...detail };
    return null;
  }
  // A switch between two quota holds where one only waits for the provider's reading (ADR 2026-11-23-provider-usage-unavailable)
  // is the same hold: no new `run_held`, so no run.held event churn; the hold keeps its start.
  const quotaKind = (kind: string) => kind === "quota" || kind === "headroom" || kind === "pace";
  if (current && quotaKind(current.kind) && quotaKind(hold.kind) && isUnavailableHold(current) !== isUnavailableHold(hold)) {
    run.rateHold = { ...hold, ...detail, since: current.since };
    return null;
  }
  run.rateHold = { ...hold, ...detail, since: now };
  log(run, now, "run_held", null, hold.reason);
  return "held";
}

/**
 * The hold episode of a run (ADR 2026-11-23-hold-notice-per-episode): it starts when the run is first held for quota and
 * ends only when a step (or after-task) starts again. Read from the run's history, so it survives a restart:
 * "armed" (no notice yet in this episode), "told" (the manager was told of the hold) or "released" (and of its end).
 */
export function holdEpisodeState(run: Run): "armed" | "told" | "released" {
  for (let index = run.history.length - 1; index >= 0; index -= 1) {
    const type = run.history[index]!.type;
    if (type === "step_started" || type === "after_started") return "armed";
    if (type === "hold_notice") return "told";
    if (type === "hold_release_notice") return "released";
  }
  return "armed";
}

/** Attempts of one step that failed on an unreadable checkout and still do not use one of its retries. */
const MAX_FREE_INFRA_RETRIES = 3;

/** Marks a failed or timed-out readonly check on the current attempt. */
export function markReadonlyViolation(run: Run, stepId: string, detail: string, now: string, kind: "readonly" | "isolation" | "gitlink" | "infra" = "readonly"): void {
  const attempt = currentAttempt(run, stepId);
  if (!attempt) return;
  if (kind === "infra") {
    // Not a change to the checkout: the guard could not read it (after retries). Retryable, never a violation.
    attempt.infraFailure = "infra_unreadable_checkout";
    attempt.report = { outcome: "failure", summary: `infrastructure error (infra_unreadable_checkout): ${detail}; the readonly/isolation guard could not tell whether the checkout changed (the host or disk is overloaded?). Not a violation: retry the step`, outputs: {} };
    log(run, now, "infra_unreadable_checkout", stepId, detail);
    return;
  }
  if (kind === "isolation") {
    attempt.report = { outcome: "failure", summary: `isolation guard: the step changed the workspace checkout instead of the run's worktree (${run.worktree?.path ?? "?"}): ${detail}`, outputs: {} };
    log(run, now, "isolation_violation", stepId, detail);
    return;
  }
  if (kind === "gitlink") {
    attempt.report = { outcome: "failure", summary: `gitlink guard: the step's branch deletes submodule entries (mode 160000): ${detail}. Restore them (git restore --staged --worktree --source=${run.worktree?.baseSha ?? "<base>"} -- <path>) or set isolation.allow_gitlink_removal: true`, outputs: {} };
    log(run, now, "gitlink_violation", stepId, detail);
    return;
  }
  attempt.report = { outcome: "failure", summary: `readonly role modified the checkout: ${detail}`, outputs: {} };
  log(run, now, "readonly_violation", stepId, detail);
}

/** Where the run's agents work: its private worktree, else the workspace checkout. */
export function workDir(run: Pick<Run, "worktree" | "workspaceDir">): string {
  return run.worktree?.path ?? run.workspaceDir;
}

/** Hands the run to another manager agent (its previous one was archived with its parent). */
/** A daemon restart cut the step's turn; the plugin asked the same agent to carry on. */
export function markResumed(run: Run, stepId: string, now: string): void {
  log(run, now, "step_resumed", stepId, "resumed in its conversation after a daemon restart");
}

export function replaceManager(run: Run, managerAgentId: string, reason: string, now: string): void {
  const previous = run.managerAgentId;
  run.managerAgentId = managerAgentId;
  run.managerWatch.sessionReloadAt = null;
  log(run, now, "manager_replaced", null, `${previous} → ${managerAgentId}: ${reason}`);
}

/** Moves a run to another workspace (its own is gone or busy); completed steps keep their outputs. */
export function moveRun(run: Run, to: { id: string; dir: string; branch: string | null }, now: string): void {
  log(run, now, "run_moved", null, `${run.workspaceId} (${run.workspaceDir}) → ${to.id} (${to.dir})${to.branch && to.branch !== run.branch ? `; branch ${run.branch ?? "(none)"} → ${to.branch}` : ""}`);
  run.workspaceId = to.id;
  run.workspaceDir = to.dir;
  run.branch = to.branch;
  // The target workspace is the caller's: the plugin never archives it.
  run.workspaceCreated = false;
}

// ---------------------------------------------------------------- singleton pipelines and jobs

/** A batch's open jobs, as its steps read them: `{{ run.jobs }}` (YAML), `PLAYBOOK_JOBS` (JSON). */
export function openJobs(run: Run): Array<{ id: string; from: string; detached?: true; inputs: Record<string, VarValue>; outputs: Record<string, VarValue> }> {
  return run.jobs
    .filter((job) => job.status === "open" && !job.requeued)
    .map((job) => ({ id: job.id, from: job.label, ...(job.detached ? { detached: true as const } : {}), inputs: job.inputs, outputs: job.outputs }));
}

export function jobsText(run: Run): string {
  const jobs = openJobs(run);
  return jobs.length === 0 ? "" : toYaml(jobs).trimEnd();
}

export function stagesOf(pipeline: Run) {
  return pipeline.playbook.singleton?.stages ?? [];
}

/** Puts a job on the waiting lists of the stages it may enter now (all needs passed, not there yet). */
function queueNext(pipeline: Run, job: Job, now: string): void {
  for (const stage of stagesOf(pipeline)) {
    if (job.passed.includes(stage.id) || job.waiting.some((entry) => entry.stage === stage.id) || job.batches.some((entry) => entry.stage === stage.id)) continue;
    if (stage.needs.every((need) => job.passed.includes(need))) job.waiting.push({ stage: stage.id, since: now, held: stage.admit ? { reason: ADMISSION_PENDING, checkedAt: null } : null, forced: false });
  }
}

/** A hand-off's job joins the pipeline: it waits at the stages with no needs. */
export function addJob(pipeline: Run, job: Job, now: string): void {
  if (!isPipeline(pipeline) || isTerminal(pipeline.status)) throw new EngineError(`run ${pipeline.id} is not an active pipeline`);
  pipeline.jobs.push(job);
  queueNext(pipeline, job, now);
  record(pipeline, "job.queued", { job }, now);
  log(pipeline, now, "job_queued", null, `${job.id} from ${job.fromRunId}/${job.fromStepId} at ${job.waiting.map((entry) => entry.stage).join(", ")}`);
}

/** The jobs a stage's next batch takes: the oldest alone (fifo), or every waiting one (merge). */
export function nextBatchJobs(pipeline: Run, stageId: string): Job[] {
  const stage = stagesOf(pipeline).find((candidate) => candidate.id === stageId);
  if (!stage) return [];
  const since = (job: Job) => job.waiting.find((entry) => entry.stage === stageId)!.since;
  // A held job is skipped before the mode applies: a held head job does not block fifo, merge does not take it.
  // Only a stage with `admit` honours a hold (one whose block was removed from the playbook lets its held jobs join).
  const waiting = pipeline.jobs
    .filter((job) => job.status === "open" && job.waiting.some((entry) => entry.stage === stageId && !(stage.admit && entry.held)))
    .sort((a, b) => since(a).localeCompare(since(b)) || a.createdAt.localeCompare(b.createdAt));
  return stage.mode === "merge" ? waiting : waiting.slice(0, 1);
}

/** The jobs join a batch: they leave the stage's waiting list and ride the batch run. */
export function joinBatch(pipeline: Run, stageId: string, batchRunId: string, jobIds: string[], now: string): void {
  const since: Record<string, string> = {};
  for (const job of pipeline.jobs.filter((candidate) => jobIds.includes(candidate.id))) {
    const entry = job.waiting.find((candidate) => candidate.stage === stageId);
    job.waiting = job.waiting.filter((candidate) => candidate.stage !== stageId);
    job.batches.push({ stage: stageId, runId: batchRunId, since: entry?.since ?? now });
    job.requeued = null;
    since[job.id] = entry?.since ?? now;
  }
  record(pipeline, "job.joined", { stage: stageId, batchRunId, jobIds, since }, now);
  log(pipeline, now, "batch_started", stageId, `${batchRunId} with ${jobIds.join(", ")}`);
}

/** A stage's batch: an ordinary run of the stage's steps, carrying copies of its jobs. */
export function newBatchRun(input: {
  id: string;
  pipeline: Run;
  stage: string;
  jobs: Job[];
  managerAgentId: string;
  now: string;
}): Run {
  const playbook = stagePlaybook(input.pipeline.playbook, input.stage);
  const run = createRun(
    {
      id: input.id,
      playbook,
      workspaceId: input.pipeline.workspaceId,
      workspaceDir: input.pipeline.workspaceDir,
      projectId: input.pipeline.projectId,
      branch: input.pipeline.branch,
      managerAgentId: input.managerAgentId,
      inputs: {},
      now: input.now,
    },
    {},
    "run",
  );
  run.batch = { pipelineId: input.pipeline.id, playbook: input.pipeline.playbook.id, stage: input.stage };
  run.jobs = input.jobs.map((job) => ({ ...structuredClone(job), waiting: [], batches: [] }));
  return run;
}

/** `ctx` says what else the event carries: a batch whose ride ends with the job (`releases`), every ride (`clearBatches`), and context for the bus. */
function endJob(run: Run, job: Job, status: Job["status"], outcome: string | null, summary: string, outputs: Record<string, VarValue>, now: string, ctx: Record<string, unknown> = {}): void {
  job.status = status;
  job.outcome = outcome;
  job.summary = summary || null;
  job.outputs = { ...job.outputs, ...outputs };
  job.endedAt = now;
  job.waiting = [];
  job.requeued = null;
  record(run, `job.${status}`, { jobId: job.id, outcome, summary, outputs: job.outputs, failedRides: job.failedRides, ...ctx }, now);
  log(run, now, `job_${status}`, null, `${job.id}${outcome ? `: ${outcome}` : ""}${summary ? ` (${summary.slice(0, 200)})` : ""}`);
  closeAdmissionGates(run, job.id, `the job ${status === "settled" ? "was settled" : status}`, now);
}

/** Checks outputs against the singleton's declared types; `all` requires every one of them. */
function checkJobOutputs(playbook: Playbook, outputs: Record<string, unknown>, all: boolean): { ok: true; outputs: Record<string, VarValue> } | { ok: false; errors: string[] } {
  const result: Record<string, VarValue> = {};
  const errors: string[] = [];
  for (const [name, def] of Object.entries(playbook.outputs)) {
    const raw = outputs[name];
    if (raw === undefined || raw === null || raw === "") {
      if (all) errors.push(`missing output "${name}" (${def.type})`);
      continue;
    }
    const coerced = coerceValue(def, raw);
    if (coerced.ok) result[name] = coerced.value;
    else errors.push(`output "${name}": ${coerced.error}`);
  }
  for (const name of Object.keys(outputs)) {
    if (!playbook.outputs[name]) errors.push(`unknown output "${name}" (declared: ${Object.keys(playbook.outputs).join(", ") || "none"})`);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, outputs: result };
}

/**
 * A batch's manager settles one of its jobs. Without an outcome, the job's outputs are set and
 * it goes on. With an outcome of the singleton, the job ends now (all outputs required for the
 * first outcome). Applied to the pipeline; the runtime mirrors it on the batch's copy.
 */
export function settleJob(
  pipeline: Run,
  batchRunId: string,
  jobId: string,
  input: { outcome?: string | undefined; summary: string; outputs: Record<string, unknown>; blocker?: string | undefined; now: string },
): { job: Job; ended: boolean } {
  const job = pipeline.jobs.find((candidate) => candidate.id === jobId);
  if (!job || !job.batches.some((entry) => entry.runId === batchRunId)) {
    throw new EngineError(`job "${jobId}" is not on this batch (its jobs: ${pipeline.jobs.filter((candidate) => candidate.batches.some((entry) => entry.runId === batchRunId)).map((candidate) => candidate.id).join(", ") || "none"})`);
  }
  if (job.status !== "open") throw new EngineError(`job ${jobId} is already ${job.status}${job.outcome ? ` (${job.outcome})` : ""}`);
  const outcomes = pipeline.playbook.outcomes;
  if (input.outcome !== undefined && !outcomes.includes(input.outcome)) {
    throw new EngineError(`outcome "${input.outcome}" is not an outcome of "${pipeline.playbook.id}"; use one of: ${outcomes.join(", ")}, or none to only set outputs`);
  }
  const stageId = job.batches.find((entry) => entry.runId === batchRunId)!.stage;
  const effect = outcomeEffect(pipeline, stageId, input.outcome);
  if (input.blocker !== undefined && effect !== "requeue") throw new EngineError(`blocker only goes with an outcome that requeues (settle.effects: { <outcome>: requeue }); "${input.outcome ?? ""}" ${effect === "continue" ? "continues the job in its batch" : "ends the job"}`);
  if (effect === "requeue") return requeueJob(pipeline, job, batchRunId, input as typeof input & { outcome: string });
  // `continue`: the job goes on in its batch, as with no outcome (its outputs are set).
  if (effect === "continue") input = { ...input, outcome: undefined };
  const services = job.inputs.services;
  if (input.outcome === "no_deploy" && services !== undefined && String(services).trim() !== "" && String(services).trim().toLowerCase() !== "none") {
    throw new EngineError(`job ${jobId} cannot be settled no_deploy: its services are "${services}", and no_deploy is only for a job whose services is none. Send the step back, or settle it without an outcome to keep it in its batch`);
  }
  const checked = checkJobOutputs(pipeline.playbook, { ...(input.outcome === outcomes[0] ? job.outputs : {}), ...input.outputs }, input.outcome === outcomes[0]);
  if (!checked.ok) throw new EngineError(`cannot settle job ${jobId}: ${checked.errors.join("; ")}`);
  if (input.outcome === undefined) {
    job.outputs = { ...job.outputs, ...checked.outputs };
    record(pipeline, "job.outputs_set", { jobId, outputs: job.outputs, keys: Object.keys(checked.outputs) }, input.now);
    log(pipeline, input.now, "job_outputs", null, `${jobId}: ${Object.keys(checked.outputs).join(", ") || "none"}`);
    return { job, ended: false };
  }
  const ride = job.batches.find((entry) => entry.runId === batchRunId);
  endJob(pipeline, job, "settled", input.outcome, input.summary, checked.outputs, input.now, { stage: ride?.stage ?? null, batchRunId });
  return { job, ended: true };
}

/** What an outcome does to a job at a stage (the playbook's `settle.effects`): no outcome or `continue` keeps it in the batch, `requeue` puts it back at the stage, anything else ends it. */
export function outcomeEffect(pipeline: Run, stageId: string, outcome: string | undefined): "continue" | "requeue" | "terminal" {
  if (outcome === undefined) return "continue";
  return stagesOf(pipeline).find((candidate) => candidate.id === stageId)?.effects[outcome] ?? "terminal";
}

/**
 * An outcome the playbook declares `requeue`: the job leaves the batch and waits at the stage again, at the place it had, with no
 * failed ride (`failedRides` and `retries` are untouched); its outputs and passed stages are kept. `reason` and `blocker` are the
 * caller's opaque strings, stored and shown, never interpreted. It may happen again, up to the stage's `queue.max_requeues`;
 * past it the job ends `failed` with the reason and blocker in its summary. Where the stage has `queue.admit`, the job is held
 * until the script has looked at it again (it is given `requeued`), so the profile decides when a requeued job may ride again.
 */
function requeueJob(pipeline: Run, job: Job, batchRunId: string, input: { outcome: string; summary: string; outputs: Record<string, unknown>; blocker?: string | undefined; now: string }): { job: Job; ended: boolean } {
  const ride = job.batches.find((entry) => entry.runId === batchRunId)!;
  const stage = stagesOf(pipeline).find((candidate) => candidate.id === ride.stage);
  const reason = input.summary.trim();
  if (!reason) throw new EngineError(`job ${job.id}: outcome "${input.outcome}" requeues the job and needs a reason (the step's \`reason\`, or settle_job's \`summary\`)`);
  const blocker = input.blocker?.trim() || null;
  const checked = checkJobOutputs(pipeline.playbook, input.outputs, false);
  if (!checked.ok) throw new EngineError(`cannot requeue job ${job.id}: ${checked.errors.join("; ")}`);
  const why = `${input.outcome}: ${reason}${blocker ? ` (blocker: ${blocker})` : ""}`;
  const count = (job.requeues[ride.stage] ?? 0) + 1;
  if (stage?.maxRequeues !== undefined && count > stage.maxRequeues) {
    job.batches = job.batches.filter((entry) => entry.runId !== batchRunId);
    endJob(pipeline, job, "failed", null, `requeued ${stage.maxRequeues} time(s) at "${ride.stage}" (queue.max_requeues) and set aside again: ${why}`, checked.outputs, input.now, { stage: ride.stage, batchRunId, releases: batchRunId });
    return { job, ended: true };
  }
  job.outputs = { ...job.outputs, ...checked.outputs };
  job.batches = job.batches.filter((entry) => entry.runId !== batchRunId);
  job.requeues = { ...job.requeues, [ride.stage]: count };
  const held = stage?.admit ? { reason: `requeued (${why})`, checkedAt: null } : null;
  job.waiting = job.waiting.filter((entry) => entry.stage !== ride.stage);
  job.waiting.push({ stage: ride.stage, since: ride.since, held, forced: false });
  job.requeued = { stage: ride.stage, outcome: input.outcome, reason, blocker, at: input.now };
  record(pipeline, "job.requeued", { jobId: job.id, stage: ride.stage, batchRunId, cause: "outcome", since: ride.since, outcome: input.outcome, reason, blocker, requeues: job.requeues, outputs: job.outputs, held, requeued: job.requeued, releases: batchRunId }, input.now);
  log(pipeline, input.now, "job_requeued", ride.stage, `${job.id}: ${why.slice(0, 200)}`);
  return { job, ended: false };
}

/** One entry of a step's `settle` output: a job's outputs and, for a job that ends now, its outcome. */
export interface JobResult {
  jobId: string;
  outcome?: string | undefined;
  summary: string;
  outputs: Record<string, unknown>;
  /** With an outcome that requeues: what the job waits for (opaque to the plugin). */
  blocker?: string | undefined;
}

/**
 * Reads a step's `settle` output: YAML with, per job id, `outputs` and optionally `outcome`
 * (what it does depends on the stage's `settle.effects`) and `reason`, and for a requeue `blocker`. Empty, `none` or `{}` settles nothing; YAML comments are ignored.
 */
export function parseJobResults(text: string): JobResult[] {
  const trimmed = text.trim();
  if (trimmed === "" || trimmed === "{}" || trimmed.toLowerCase() === "none") return [];
  let data: unknown;
  try {
    data = parseYaml(trimmed);
  } catch (error) {
    throw new EngineError(`not valid YAML: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }
  if (data === null || data === undefined) return [];
  if (typeof data !== "object" || Array.isArray(data)) throw new EngineError("expected a mapping of job ids, e.g. `job_ab12: { outputs: { report: ... } }`");
  return Object.entries(data as Record<string, unknown>).map(([jobId, entry]) => {
    if (entry === null || entry === undefined) return { jobId, summary: "", outputs: {} };
    if (typeof entry !== "object" || Array.isArray(entry)) throw new EngineError(`job ${jobId}: expected { outputs, outcome, reason }`);
    const { outputs, outcome, reason, blocker, ...rest } = entry as Record<string, unknown>;
    const unknown = Object.keys(rest);
    if (unknown.length > 0) throw new EngineError(`job ${jobId}: unknown key(s) ${unknown.join(", ")} (use outputs, outcome, reason, blocker)`);
    if (blocker !== undefined && blocker !== null && typeof blocker !== "string") throw new EngineError(`job ${jobId}: blocker must be a URL string`);
    if (blocker && !outcome) throw new EngineError(`job ${jobId}: blocker only goes with an outcome that requeues`);
    if (outputs !== undefined && outputs !== null && (typeof outputs !== "object" || Array.isArray(outputs))) throw new EngineError(`job ${jobId}: outputs must be a mapping`);
    if (outcome !== undefined && outcome !== null && typeof outcome !== "string") throw new EngineError(`job ${jobId}: outcome must be a string`);
    return { jobId, outcome: (outcome as string | null | undefined) ?? undefined, summary: typeof reason === "string" ? reason : "", outputs: (outputs ?? {}) as Record<string, unknown>, ...(blocker ? { blocker: String(blocker) } : {}) };
  });
}

/**
 * The jobs that would leave the pipeline without a required output if this batch completed now:
 * open jobs that, with this batch, have passed every stage. `pipeline` is a copy with the
 * step's settle entries applied. Returns problems, one per job and output.
 */
export function jobsMissingOutputs(pipeline: Run, batch: Run): string[] {
  const stageId = batch.batch!.stage;
  const problems: string[] = [];
  for (const job of pipeline.jobs) {
    if (job.status !== "open" || !job.batches.some((entry) => entry.runId === batch.id)) continue;
    const others = job.batches.some((entry) => entry.runId !== batch.id);
    const passed = new Set([...job.passed, stageId]);
    if (others || job.waiting.length > 0 || !stagesOf(pipeline).every((candidate) => passed.has(candidate.id))) continue;
    const copy = batch.jobs.find((candidate) => candidate.id === job.id);
    const checked = checkJobOutputs(pipeline.playbook, { ...(copy?.outputs ?? {}), ...job.outputs }, true);
    if (!checked.ok) for (const error of checked.errors) problems.push(`job ${job.id}: ${error}`);
  }
  return problems;
}

/** True when this outcome completes the step (complete, end or goto): its outputs then count. */
export function completesStep(step: Step, outcome: string): boolean {
  const kind = defaultTransition(step, outcome).kind;
  return kind === "complete" || kind === "end" || kind === "goto";
}

/**
 * A batch has ended. Its jobs still open: on completion they pass the stage and wait at the
 * next ones, or leave the pipeline (settled with the first outcome, once every output is set);
 * on failure they wait at the stage again, at the front, while its `retries` allow, else
 * fail; on cancel they fail. Returns the jobs that ended, for their hand-offs.
 */
export function batchEnded(pipeline: Run, batch: Run, now: string): Job[] {
  const stageId = batch.batch!.stage;
  const stage = stagesOf(pipeline).find((candidate) => candidate.id === stageId);
  const ended: Job[] = [];
  for (const job of pipeline.jobs) {
    const ride = job.batches.find((entry) => entry.runId === batch.id);
    if (!ride) continue;
    job.batches = job.batches.filter((entry) => entry.runId !== batch.id);
    if (job.status !== "open") {
      record(pipeline, "job.released", { jobId: job.id, batchRunId: batch.id }, now);
      if (needsFollowUp(pipeline, job)) {
        record(pipeline, "job.followup_pending", { jobId: job.id, batchRunId: batch.id, stage: stageId, outcome: job.outcome }, now);
        log(pipeline, now, "job_followup_pending", stageId, `${job.id}: ${job.outcome}, no follow-up recorded`);
      }
      continue;
    }
    const copy = batch.jobs.find((candidate) => candidate.id === job.id);
    if (copy) job.outputs = { ...job.outputs, ...copy.outputs };
    const ctx = { stage: stageId, batchRunId: batch.id, releases: batch.id };
    if (batch.status === "completed") {
      job.passed.push(stageId);
      const waitingBefore = job.waiting.length;
      queueNext(pipeline, job, now);
      record(pipeline, "job.advanced", { jobId: job.id, stage: stageId, batchRunId: batch.id, outputs: job.outputs, queued: job.waiting.slice(waitingBefore) }, now);
      if (job.waiting.length === 0 && job.batches.length === 0 && stagesOf(pipeline).every((candidate) => job.passed.includes(candidate.id))) {
        const checked = checkJobOutputs(pipeline.playbook, job.outputs, true);
        if (checked.ok) endJob(pipeline, job, "settled", pipeline.playbook.outcomes[0]!, `passed every stage`, checked.outputs, now, ctx);
        else endJob(pipeline, job, "failed", null, `passed every stage but left the pipeline without its outputs: ${checked.errors.join("; ")}. Its work shipped: do not hand it off again`, {}, now, ctx);
        ended.push(job);
      }
      continue;
    }
    const rides = (job.failedRides[stageId] ?? 0) + 1;
    job.failedRides[stageId] = rides;
    if (batch.status === "failed" && stage && rides <= stage.retries) {
      // Back at the front: it keeps the place it had in the waiting list.
      job.waiting.push({ stage: stageId, since: ride.since, held: null, forced: false });
      record(pipeline, "job.requeued", { jobId: job.id, stage: stageId, batchRunId: batch.id, batchStatus: batch.status, since: ride.since, rides, retries: stage.retries, outputs: job.outputs, failedRides: job.failedRides }, now);
      log(pipeline, now, "job_requeued", stageId, `${job.id} after batch ${batch.id} ${batch.status} (${rides}/${stage.retries})`);
      continue;
    }
    endJob(pipeline, job, "failed", null, `batch ${batch.id} at "${stageId}" ${batch.status}${batch.failure ? `: ${batch.failure}` : ""}`, {}, now, ctx);
    ended.push(job);
  }
  record(pipeline, "batch.ended", { batchRunId: batch.id, stage: stageId, status: batch.status }, now);
  log(pipeline, now, "batch_ended", stageId, `${batch.id} ${batch.status}`);
  return ended;
}

// ---------------------------------------------------------------- admission (queue.admit)

/** The hold a job gets at a stage with `admit` until its first check has run. */
export const ADMISSION_PENDING = "waiting for its first admission check";
/** The hold of a waiting job the admission script did not name. */
export const NOT_ADMITTED = "not admitted by the script";

/** What an admission script said, by job id (ADR 2026-11-12-queue-admission-impl). */
export interface AdmissionResult {
  admit: string[];
  hold: Record<string, string>;
  escalate: Record<string, string>;
}

/** The jobs an admission check looks at: waiting at the stage, oldest first, but not those a human admitted anyway. */
export function admissionJobs(pipeline: Run, stageId: string): Job[] {
  return pipeline.jobs
    .filter((job) => job.status === "open" && job.waiting.some((entry) => entry.stage === stageId && !entry.forced))
    .sort((a, b) => waitingSince(a, stageId).localeCompare(waitingSince(b, stageId)) || a.createdAt.localeCompare(b.createdAt));
}

function waitingSince(job: Job, stageId: string): string {
  return job.waiting.find((entry) => entry.stage === stageId)!.since;
}

/** Closes the open admission gates of a job (it ended, or was admitted another way). Recorded like a decision, by nobody. */
function closeAdmissionGates(run: Run, jobId: string, why: string, now: string): void {
  for (const gate of run.gates) {
    if (gate.kind === "admission" && gate.jobId === jobId && gate.status === "pending") closeGate(run, gate, { status: "dismissed", comment: why, by: null, via: null, now });
  }
}

function closeGate(run: Run, gate: Gate, input: { status: string; comment: string | null; by: string | null; via: Gate["decidedVia"]; now: string }): void {
  gate.status = input.status;
  gate.comment = input.comment;
  gate.decidedBy = input.by;
  gate.decidedVia = input.via;
  gate.decidedAt = input.now;
  record(run, "admission.gate_closed", { gateId: gate.id, status: input.status, comment: input.comment, by: input.by, via: input.via }, input.now);
  log(run, input.now, "gate_decided", gate.stepId, `${gate.id}: ${input.status}${input.via ? ` via ${input.via}` : ""}`);
}

/** Holds a job at a stage. Nothing happens (no event) when it is already held for that reason. */
function holdJob(pipeline: Run, job: Job, stageId: string, reason: string, now: string): void {
  const entry = job.waiting.find((candidate) => candidate.stage === stageId)!;
  if (entry.held && entry.held.checkedAt !== null && entry.held.reason === reason) return;
  entry.held = { reason, checkedAt: now };
  record(pipeline, "job.held", { jobId: job.id, stage: stageId, reason, checkedAt: now }, now);
  log(pipeline, now, "job_held", stageId, `${job.id}: ${reason.slice(0, 200)}`);
}

/**
 * A waiting job may join. By the script it stays subject to the next checks; by a human (`forced`) it does not: the
 * script no longer holds it. Nothing happens when the script admits a job that is not held.
 */
export function admitJob(pipeline: Run, jobId: string, stageId: string, via: "script" | "human", now: string, comment: string | null = null): boolean {
  const job = pipeline.jobs.find((candidate) => candidate.id === jobId);
  const entry = job?.status === "open" ? job.waiting.find((candidate) => candidate.stage === stageId) : undefined;
  if (!job || !entry) return false;
  if (via === "script" ? entry.held === null : entry.held === null && entry.forced) return false;
  entry.held = null;
  if (via === "human") entry.forced = true;
  record(pipeline, "job.admitted", { jobId, stage: stageId, via, reason: comment, forced: via === "human" }, now);
  log(pipeline, now, "job_admitted", stageId, `${jobId} via ${via}${comment ? `: ${comment.slice(0, 200)}` : ""}`);
  closeAdmissionGates(pipeline, jobId, via === "script" ? "admitted by the script" : "admitted", now);
  return true;
}

/** Holds a job and opens a human ask for it (one per job: nothing new opens while one is pending). Returns the gate it opened. */
function escalateJob(pipeline: Run, job: Job, stageId: string, reason: string, now: string): Gate | null {
  holdJob(pipeline, job, stageId, reason, now);
  if (pipeline.gates.some((gate) => gate.kind === "admission" && gate.jobId === job.id && gate.status === "pending")) return null;
  const count = pipeline.gates.filter((gate) => gate.kind === "admission" && gate.jobId === job.id).length;
  const stage = stagesOf(pipeline).find((candidate) => candidate.id === stageId);
  const summary = `Job ${job.id} (${job.label}) cannot be admitted at ${stage?.title ?? stageId}: ${reason}`;
  const gate: Gate = {
    id: `admit-${stageId}-${job.id}-${count + 1}`,
    kind: "admission",
    jobId: job.id,
    stepId: stageId,
    gotoTarget: null,
    outcome: null,
    status: "pending",
    message: summary,
    summary: summary.length > GATE_SUMMARY_MAX ? `${summary.slice(0, GATE_SUMMARY_MAX - 1)}…` : summary,
    details: summary.length > GATE_SUMMARY_MAX ? summary : "",
    requestedAt: now,
    comment: null,
    decidedBy: null,
    decidedVia: null,
    decidedAt: null,
    decider: { by: "human" },
    deciderAgentId: null,
    escalated: null,
    escalatedAt: null,
  };
  pipeline.gates.push(gate);
  record(pipeline, "job.escalated", { jobId: job.id, stage: stageId, reason, gate }, now);
  log(pipeline, now, "gate_opened", stageId, gate.id);
  return gate;
}

/**
 * Applies what an admission check said about the jobs it was given (`sent`, ids): each is admitted, held (with the
 * script's reason) or escalated; one the script did not name is held with NOT_ADMITTED. A job named twice gets the
 * strictest verdict (escalate, then hold, then admit). Ids that were not sent are ignored with a warning. A job that
 * left the list or was admitted by a human since the check began is left alone.
 */
export function applyAdmission(pipeline: Run, stageId: string, sent: string[], result: AdmissionResult, now: string): { warnings: string[]; escalated: Gate[] } {
  const stage = stagesOf(pipeline).find((candidate) => candidate.id === stageId);
  if (!stage?.admit) throw new EngineError(`stage "${stageId}" has no admission script`);
  const warnings: string[] = [];
  const known = new Set(sent);
  const named = new Set<string>();
  for (const id of [...result.admit, ...Object.keys(result.hold), ...Object.keys(result.escalate)]) {
    if (known.has(id)) named.add(id);
    else if (!warnings.some((text) => text.includes(`"${id}"`))) warnings.push(`unknown job id "${id}" in the result: ignored (the check was given ${sent.length === 0 ? "no jobs" : sent.join(", ")})`);
  }
  const escalated: Gate[] = [];
  for (const id of sent) {
    const job = pipeline.jobs.find((candidate) => candidate.id === id);
    const entry = job?.status === "open" ? job.waiting.find((candidate) => candidate.stage === stageId) : undefined;
    if (!job || !entry || entry.forced) continue;
    const inEscalate = Object.hasOwn(result.escalate, id);
    const inHold = Object.hasOwn(result.hold, id);
    const inAdmit = result.admit.includes(id);
    if (inAdmit && (inEscalate || inHold)) warnings.push(`job "${id}" is named in admit and in ${inEscalate ? "escalate" : "hold"}: not admitted`);
    if (inEscalate) {
      const gate = escalateJob(pipeline, job, stageId, result.escalate[id] || NOT_ADMITTED, now);
      if (gate) escalated.push(gate);
    } else if (inHold) holdJob(pipeline, job, stageId, result.hold[id] || NOT_ADMITTED, now);
    else if (inAdmit) admitJob(pipeline, id, stageId, "script", now);
    else holdJob(pipeline, job, stageId, NOT_ADMITTED, now);
  }
  return { warnings, escalated };
}

/** What the plugin writes as `decidedBy` when its own policy closes a permission gate. */
export const PERMISSION_POLICY_BY = "plugin policy (permissions.on_request)";

/**
 * Opens a `permission` gate for an agent's tool permission request (`permissions.on_request: escalate`): a human gate like
 * the others, on the step the agent belongs to ("manager" for the manager). One gate per request: returns null when it is open already.
 */
export function openPermissionGate(run: Run, input: { stepId: string; agentId: string; requestId: string; tool: string; summary: string; details: string }, now: string): Gate | null {
  if (run.gates.some((gate) => gate.kind === "permission" && gate.permission?.fingerprint === undefined && gate.permission?.agentId === input.agentId && gate.permission.requestId === input.requestId)) return null;
  const count = run.gates.filter((gate) => gate.kind === "permission").length;
  const gate: Gate = {
    id: `permission-${input.stepId}-${count + 1}`,
    kind: "permission",
    stepId: input.stepId,
    gotoTarget: null,
    jobId: null,
    outcome: null,
    status: "pending",
    message: [input.summary, input.details].filter(Boolean).join("\n\n"),
    summary: input.summary,
    details: input.details,
    requestedAt: now,
    comment: null,
    decidedBy: null,
    decidedVia: null,
    decidedAt: null,
    decider: { by: "human" },
    deciderAgentId: null,
    escalated: null,
    escalatedAt: null,
    permission: { agentId: input.agentId, requestId: input.requestId, tool: input.tool },
  };
  run.gates.push(gate);
  log(run, now, "gate_opened", input.stepId, gate.id);
  updateStatus(run);
  return gate;
}

/**
 * Opens a `manager_question` gate for the Playbook Manager's open question (an AskUserQuestion-style request): a human gate on the
 * step "manager", shown in the panel and `list_gates` like the others. One gate per request: returns null when it is open already.
 */
export function openManagerQuestionGate(
  run: Run,
  input: { agentId: string; requestId: string; tool: string; summary: string; details: string; question: NonNullable<Gate["question"]> },
  now: string,
): Gate | null {
  if (run.gates.some((gate) => gate.kind === "manager_question" && gate.permission?.agentId === input.agentId && gate.permission.requestId === input.requestId)) return null;
  const count = run.gates.filter((gate) => gate.kind === "manager_question").length;
  const gate: Gate = {
    id: `manager-question-${count + 1}`,
    kind: "manager_question",
    stepId: "manager",
    gotoTarget: null,
    jobId: null,
    outcome: null,
    status: "pending",
    message: [input.summary, input.details].filter(Boolean).join("\n\n"),
    summary: input.summary,
    details: input.details,
    requestedAt: now,
    comment: null,
    decidedBy: null,
    decidedVia: null,
    decidedAt: null,
    decider: { by: "human" },
    deciderAgentId: null,
    escalated: null,
    escalatedAt: null,
    permission: { agentId: input.agentId, requestId: input.requestId, tool: input.tool },
    question: input.question,
  };
  run.gates.push(gate);
  log(run, now, "gate_opened", "manager", gate.id);
  updateStatus(run);
  return gate;
}

/** A human answers the manager's question (an option, or typed text); the runtime then delivers it to the manager's pending question. */
function decideManagerQuestion(run: Run, gate: Gate, decision: GateDecision, fx: Effects): Effects {
  if (decision.via === "manager" || decision.via === "role") throw new EngineError(`gate "${gate.id}" is the manager's own question to the human: a human answers it in the Playbooks panel`);
  const choices = choicesOfGate(gate, undefined);
  if (choices.length === 0) throw new EngineError(`gate "${gate.id}" has several questions or a multi-select: the human answers it in the manager's conversation`);
  const choice = choices.find((candidate) => candidate.id === decision.decision);
  if (!choice) throw new EngineError(`"${decision.decision}" is not a choice of gate "${gate.id}" (${choices.map((c) => c.id).join(", ")})`);
  if (choice.comment === "required" && !decision.comment?.trim()) throw new EngineError(`"${choice.label}" needs the answer as a comment`);
  gate.status = choice.id;
  gate.comment = decision.comment;
  gate.decidedBy = decision.by;
  gate.decidedVia = decision.via;
  gate.decidedAt = decision.now;
  log(run, decision.now, "gate_decided", gate.stepId, `${gate.id}: ${choice.id} via ${decision.via}`);
  updateStatus(run);
  fx.notes.push(`Gate ${gate.id}: ${choice.id}.`);
  return fx;
}

/** The request is gone (answered elsewhere, the agent was canceled or reloaded): its pending gate closes, decided by nobody. */
export function dismissPermissionGates(run: Run, agentId: string, requestId: string | null, why: string, now: string): Gate[] {
  const closed: Gate[] = [];
  for (const gate of run.gates) {
    if ((gate.kind !== "permission" && gate.kind !== "manager_question") || gate.status !== "pending" || gate.permission?.fingerprint !== undefined || gate.permission?.agentId !== agentId || (requestId !== null && gate.permission.requestId !== requestId)) continue;
    gate.status = "dismissed";
    gate.comment = why;
    gate.decidedBy = PERMISSION_POLICY_BY;
    gate.decidedVia = null;
    gate.decidedAt = now;
    log(run, now, "gate_decided", gate.stepId, `${gate.id}: dismissed (${why})`);
    closed.push(gate);
  }
  updateStatus(run);
  return closed;
}

/** A human allows or denies a permission request; the runtime then answers the agent. */
function decidePermission(run: Run, gate: Gate, decision: GateDecision, fx: Effects): Effects {
  if (decision.via === "manager" || decision.via === "role") throw new EngineError(`gate "${gate.id}" is an agent's tool permission request: a human decides it in the Playbooks panel`);
  if (decision.decision === "allow" && isPartialRequest(gate)) throw new EngineError(`gate "${gate.id}" shows only part of the request, so it cannot be allowed here: deny it, or answer it in the agent's conversation on its host`);
  const choice = PERMISSION_CHOICES.find((candidate) => candidate.id === decision.decision);
  if (!choice) throw new EngineError(`"${decision.decision}" is not a choice of gate "${gate.id}" (${PERMISSION_CHOICES.map((c) => c.id).join(", ")})`);
  gate.status = choice.id;
  gate.comment = decision.comment;
  gate.decidedBy = decision.by;
  gate.decidedVia = decision.via;
  gate.decidedAt = decision.now;
  log(run, decision.now, "gate_decided", gate.stepId, `${gate.id}: ${choice.id} via ${decision.via}`);
  updateStatus(run);
  fx.notes.push(`Gate ${gate.id}: ${choice.id}.`);
  return fx;
}

type HostedRequest = { stepId: string; serverId: string; agentId: string; requestId: string; fingerprint: string };

/** The open gate of a request on another host. `fingerprint` says what it asks for: its host may use an id again. */
export function openGateOf(run: Run, request: HostedRequest): Gate | undefined {
  return run.gates.find((gate) => gate.kind === "permission" && gate.status === "pending" && gate.stepId === request.stepId
    // A gate saved before `serverId` was: its step tells which host it is of.
    && (gate.permission?.serverId ?? request.serverId) === request.serverId
    && gate.permission?.agentId === request.agentId && gate.permission.requestId === request.requestId && gate.permission.fingerprint === request.fingerprint);
}

/** `openPermissionGate` for an agent on another host: only an open gate for the same thing keeps another from opening. */
export function openRemotePermissionGate(run: Run, input: Parameters<typeof openPermissionGate>[1] & HostedRequest & { root: string; partial?: boolean }, now: string): Gate | null {
  if (openGateOf(run, input)) return null;
  // `openPermissionGate` opens one gate per id, for good: the fingerprint and the count make this one new.
  const gate = openPermissionGate(run, { ...input, requestId: `${input.requestId}/${input.fingerprint}/${run.gates.length}` }, now);
  if (gate) gate.permission = { agentId: input.agentId, requestId: input.requestId, tool: input.tool, serverId: input.serverId, root: input.root, fingerprint: input.fingerprint, ...(input.partial ? { partial: true } : {}) };
  return gate;
}

/** Closes open gates of agents on another host, decided by nobody. */
export function dismissRemotePermissionGates(run: Run, ids: ReadonlySet<string>, why: string, now: string): void {
  for (const gate of run.gates) {
    if (!ids.has(gate.id) || gate.kind !== "permission" || gate.status !== "pending") continue;
    gate.status = "dismissed";
    gate.comment = why;
    gate.decidedBy = "plugin policy (permissions.remote.on_request)";
    gate.decidedVia = null;
    gate.decidedAt = now;
    log(run, now, "gate_decided", gate.stepId, `${gate.id}: dismissed (${why})`);
  }
  updateStatus(run);
}

/**
 * Records a permission decision its agent already received on another host. The gate may have been closed since (the agent went on
 * and ended its turn, the run was canceled): the decision still is what happened, so it replaces that closing.
 */
export function recordDeliveredPermission(run: Run, gateId: string, decision: GateDecision): { gate: Gate; alreadyDecided: boolean } {
  const gate = findGate(run, gateId);
  if (gate?.kind === "permission" && gate.status === "dismissed") gate.status = "pending";
  return decideGate(run, gateId, decision);
}

/** A human answers an admission gate: retry (the runtime checks again at once), withdraw the job, or admit it anyway. */
function decideAdmission(run: Run, gate: Gate, decision: GateDecision, fx: Effects): Effects {
  if (decision.via === "manager" || decision.via === "role") throw new EngineError(`gate "${gate.id}" asks whether to admit job ${gate.jobId}: a human decides it in the Playbooks panel`);
  const choice = ADMISSION_CHOICES.find((candidate) => candidate.id === decision.decision);
  if (!choice) throw new EngineError(`"${decision.decision}" is not a choice of gate "${gate.id}" (${ADMISSION_CHOICES.map((c) => c.id).join(", ")})`);
  const comment = decision.comment?.trim() || null;
  closeGate(run, gate, { status: choice.id, comment: decision.comment, by: decision.by, via: decision.via, now: decision.now });
  const jobId = gate.jobId!;
  if (choice.id === "admit") admitJob(run, jobId, gate.stepId, "human", decision.now, comment);
  else if (choice.id === "withdraw") {
    const stage = stagesOf(run).find((candidate) => candidate.id === gate.stepId);
    withdrawJob(run, jobId, `withdrawn from the "${stage?.title ?? gate.stepId}" queue by ${decision.by ?? "a human"}${comment ? `: ${comment}` : ""}`, decision.now);
  }
  fx.notes.push(`Gate ${gate.id}: ${choice.id}${comment ? ` (${comment})` : ""}.`);
  return fx;
}

/** A hand-off was canceled, reset or timed out: its job leaves the pipeline. Returns it and the batches carrying it. */
export function withdrawJob(pipeline: Run, jobId: string, reason: string, now: string): { job: Job; batches: string[] } | null {
  const job = pipeline.jobs.find((candidate) => candidate.id === jobId);
  if (!job || job.status !== "open") return null;
  const batches = job.batches.map((entry) => entry.runId);
  job.batches = [];
  endJob(pipeline, job, "withdrawn", null, reason, {}, now, { clearBatches: true });
  return { job, batches };
}

/**
 * `requeue_job`: a failed job, or one settled with an outcome that is not the singleton's first (the normal finish), goes back
 * to waiting at the stages it may enter, keeping its id, inputs, outputs and the stages it passed (so it re-enters at the NEXT
 * stage's queue); its failed rides start again and its pending follow-up is cleared (kept in `reopens`). Only a detached job (the
 * pipeline owns it). `fromOutcome` guards the caller's expectation (`failed` for a failed job). A manual requeue is recorded in
 * `reopens` and is not blocked by `queue.max_requeues`. Open already: nothing changes (`changed: false`). Running/queued with
 * a guard, shipped (first outcome or every stage passed), withdrawn, or not detached: refused, saying why.
 */
export function reopenJob(pipeline: Run, jobId: string, reason: string, now: string, fromOutcome: string | null = null): { job: Job; changed: boolean } {
  if (!isPipeline(pipeline) || isTerminal(pipeline.status)) throw new EngineError(`run ${pipeline.id} is not an active pipeline`);
  if (!reason.trim()) throw new EngineError("requeue_job needs a reason (a sentence: what was fixed)");
  const job = pipeline.jobs.find((candidate) => candidate.id === jobId);
  if (!job) throw new EngineError(`pipeline ${pipeline.id} has no job "${jobId}" (its jobs: ${pipeline.jobs.filter((candidate) => candidate.status === "failed" || candidate.status === "settled").map((candidate) => candidate.id).join(", ") || "none ended"})`);
  const now_ = job.status === "failed" ? "failed" : job.status === "settled" ? job.outcome : job.status;
  if (fromOutcome !== null && fromOutcome !== now_) throw new EngineError(`job ${jobId} is ${job.status}${job.outcome ? ` (${job.outcome})` : ""}, not "${fromOutcome}": nothing was requeued`);
  if (job.status === "open") return { job, changed: false };
  if (job.status === "withdrawn") throw new EngineError(`job ${jobId} is withdrawn (its hand-off was canceled): hand its work off again for a new job`);
  if (job.status === "settled" && (job.outcome === null || job.outcome === pipeline.playbook.outcomes[0])) throw new EngineError(`job ${jobId} finished with "${job.outcome ?? "no outcome"}" (the normal finish): its work shipped, do not run it again`);
  if (!job.detached) throw new EngineError(`job ${jobId} was handed off by a step that waits for its result (it was told "${job.status === "failed" ? "failure" : job.outcome}" and decides what happens next): restart that step, or hand the work off again`);
  const stages = stagesOf(pipeline);
  if (stages.length > 0 && stages.every((stage) => job.passed.includes(stage.id))) throw new EngineError(`job ${jobId} passed every stage: its work shipped, do not run it again`);
  const probe: Job = { ...structuredClone(job), batches: [], waiting: [] };
  queueNext(pipeline, probe, now);
  // No stage may take it (the playbook changed): nothing is touched.
  if (probe.waiting.length === 0) throw new EngineError(`job ${jobId} has no stage to wait at (stages: ${stages.map((stage) => stage.id).join(", ") || "none"}; passed: ${job.passed.join(", ") || "none"})`);
  const previous = { status: job.status as "failed" | "settled", outcome: job.outcome, summary: job.summary, reason, followUps: structuredClone(job.followUps), at: now };
  job.reopens.push(previous);
  job.followUps = [];
  job.status = "open";
  job.outcome = null;
  job.summary = null;
  job.endedAt = null;
  job.batches = [];
  job.waiting = probe.waiting;
  job.failedRides = {};
  job.requeued = null;
  record(pipeline, "job.reopened", { jobId, reason, waiting: job.waiting, failedRides: job.failedRides, passed: job.passed, previous }, now);
  log(pipeline, now, "job_reopened", null, `${jobId} (was ${previous.status}${previous.outcome ? `: ${previous.outcome}` : ""}) at ${job.waiting.map((entry) => entry.stage).join(", ")} (${reason.slice(0, 200)})`);
  return { job, changed: true };
}

/**
 * A job whose hand-off is pending: detached (nobody was told how it ended), settled with an outcome other than the singleton's
 * first (the normal finish: ejected, no_deploy...) and no follow-up recorded. Only the batch's manager can start what follows.
 */
export function needsFollowUp(pipeline: Run, job: Job, hasRun: (id: string) => boolean = () => true): boolean {
  return job.detached && job.status === "settled" && job.outcome !== null && job.outcome !== pipeline.playbook.outcomes[0] && !job.followUps.some(({ runId }) => runId === null || hasRun(runId));
}

/**
 * `record_followup`, or start_playbook `forJob`: the manager says what it did for a detached job that ended with an outcome: it
 * started `runId`, or none is needed (`note` says why). More than one may be recorded. Refused for a job that is not settled and
 * detached (a hand-off that waits is told by the plugin).
 */
export function recordFollowUp(pipeline: Run, jobId: string, input: { runId: string | null; note: string | null; by: string | null; now: string }): Job {
  const job = pipeline.jobs.find((candidate) => candidate.id === jobId);
  if (!job) throw new EngineError(`pipeline ${pipeline.id} has no job "${jobId}"`);
  if (!job.detached) throw new EngineError(`job ${jobId} was handed off by a step that waits for its result: that step was told how it ended, it needs no follow-up recorded`);
  if (job.status !== "settled" || job.outcome === null || job.outcome === pipeline.playbook.outcomes[0]) throw new EngineError(`job ${jobId} is ${job.status}${job.outcome ? ` (${job.outcome})` : ""}: a follow-up is recorded for a detached job settled with an outcome other than "${pipeline.playbook.outcomes[0]}"`);
  if (input.runId === null && !input.note?.trim()) throw new EngineError(`job ${jobId}: with no follow-up run, give a note saying why none is needed`);
  const followUp = { runId: input.runId, note: input.note?.trim() || null, by: input.by, at: input.now };
  job.followUps.push(followUp);
  record(pipeline, "job.followup", { jobId, followUp }, input.now);
  log(pipeline, input.now, "job_followup", null, `${jobId}: ${followUp.runId ? `run ${followUp.runId}` : "none needed"}${followUp.note ? ` (${followUp.note.slice(0, 200)})` : ""}`);
  return job;
}

/** The detached jobs a batch settled that still have no follow-up (ids on the pipeline), for its manager. */
export function pendingFollowUps(pipeline: Run, batch: Run): Job[] {
  const ids = new Set(batch.jobs.map((job) => job.id));
  return pipeline.jobs.filter((job) => ids.has(job.id) && needsFollowUp(pipeline, job));
}

/** The pipeline was canceled or failed: every open job fails. Returns them. */
export function failOpenJobs(run: Run, reason: string, now: string): Job[] {
  return failJobs(run, run.jobs.filter((job) => job.status === "open").map((job) => job.id), reason, now);
}

/** These open jobs fail (e.g. their stage was removed from the playbook). Returns them. */
export function failJobs(run: Run, jobIds: string[], reason: string, now: string): Job[] {
  const open = run.jobs.filter((job) => job.status === "open" && jobIds.includes(job.id));
  for (const job of open) {
    job.batches = [];
    endJob(run, job, "failed", null, reason, {}, now, { clearBatches: true });
  }
  return open;
}

/** Mirrors on a batch's copy what happened to a job in the pipeline. */
export function mirrorJob(batch: Run, job: Job): void {
  const copy = batch.jobs.find((candidate) => candidate.id === job.id);
  if (!copy) return;
  copy.status = job.status;
  copy.outcome = job.outcome;
  copy.summary = job.summary;
  copy.outputs = { ...job.outputs };
  copy.endedAt = job.endedAt;
  copy.requeued = job.requeued;
  copy.followUps = structuredClone(job.followUps);
  record(batch, "job.mirrored", { jobId: job.id, status: job.status, outcome: job.outcome, summary: job.summary, outputs: job.outputs, endedAt: job.endedAt, requeued: job.requeued, followUps: job.followUps }, job.endedAt ?? batch.updatedAt);
}

/**
 * The result of a hand-off reaches its step: recorded as the attempt's report, and the step
 * moves to reported (the runtime then completes it, or waits while the run is paused).
 */
export function receiveJobResult(run: Run, stepId: string, attemptId: string, result: { outcome: string; summary: string; outputs: Record<string, unknown> }, now: string, noRetry = false): boolean {
  const state = run.steps[stepId];
  const attempt = state?.attempts.at(-1);
  if (!state || attempt?.agentId !== attemptId || state.status !== "running") return false;
  attempt.noRetry = noRetry;
  recordAutomaticReport(run, attemptId, result, now);
  endTurn(run, attemptId, { turnEnd: "completed", lastMessage: attempt.lastMessage, now });
  return true;
}

// ---------------------------------------------------------------- fan-out steps

export type FanoutChildStatus = FanoutChild["status"];

/** Fan-out children that no longer move: their run ended, or it never started. */
export function isChildDone(child: FanoutChild): boolean {
  return child.status === "completed" || child.status === "failed" || child.status === "canceled" || child.status === "not_started";
}

/** Children whose run is being created or running: the ones `max_active` counts. */
export function activeChildren(state: FanoutState): FanoutChild[] {
  return state.children.filter((child) => child.status === "starting" || child.status === "running");
}

/** The pending children to start now: as many as `max_active` leaves room for, in list order. */
export function childrenToStart(state: FanoutState, maxActive: number): FanoutChild[] {
  const room = Math.max(0, Math.min(maxActive, state.admissionLimit ?? maxActive) - activeChildren(state).length);
  return state.children.filter((child) => child.status === "pending").slice(0, room);
}

/** Recheck under the parent's mutation lock. A pass can have stale capacity by the time it returns. */
function admissionError(state: FanoutState, fresh: FanoutChild[]): string | null {
  if (state.admissionLimit === undefined) return null;
  const outside = state.admissionKeys && fresh.find((child) => !state.admissionKeys!.includes(child.key));
  if (outside) return `fanout key "${outside.key}" is outside the admission scope`;
  const count = fresh.length;
  const held = state.children.filter((child) => !isChildDone(child)).length;
  return held + count > state.admissionLimit
    ? `fanout admission limit ${state.admissionLimit}: ${held} pending or active, cannot admit ${count} more`
    : null;
}

const MAX_KEY = 100;

type ItemContext = { inputs: Record<string, VarValue | undefined>; item: ListItem; index: number };

/** Renders a per-item template: `{{ item }}`, `{{ item.<field> }}`, `{{ index }}` and `{{ inputs.<name> }}`. A reference that is not set is an error, never "(none)". */
function renderForItem(template: string, context: ItemContext): { ok: true; value: VarValue } | { ok: false; error: string } {
  const missing = templateRefs(template).find((ref) => {
    const value = lookup(context as unknown as Record<string, unknown>, ref);
    return value === undefined || value === null || value === "";
  });
  if (missing !== undefined) return { ok: false, error: `"{{ ${missing} }}" is not set for item ${context.index}` };
  const single = singleRef(template);
  if (single !== null) {
    const value = lookup(context as unknown as Record<string, unknown>, single);
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return { ok: true, value };
  }
  return { ok: true, value: renderTemplate(template, context as unknown as Record<string, unknown>) };
}

/**
 * One item to a child: its stable key (checked against `seen`, which it extends), and the rendered inputs and workspace name. An item
 * whose templates do not render becomes a `not_started` child with the reason; a bad or clashing key is an `error`.
 */
function buildChild(config: NonNullable<Step["fanout"]>, values: Record<string, VarValue | undefined>, item: ListItem, index: number, now: string, seen: Map<string, number>): { child: FanoutChild } | { error: string } {
  const context: ItemContext = { inputs: values, item, index };
  const keyed = config.key !== undefined ? renderForItem(config.key, context) : typeof item === "object" ? { ok: false as const, error: `item ${index} is an object: set \`fanout.key\` (e.g. "{{ item.id }}") so each item has a stable key` } : { ok: true as const, value: item };
  if (!keyed.ok) return { error: keyed.error };
  const key = String(keyed.value).trim().slice(0, MAX_KEY);
  if (key === "") return { error: `item ${index} has an empty key` };
  const clash = seen.get(key);
  if (clash !== undefined) return { error: `items ${clash} and ${index} have the same key "${key}": a key must identify one item` };
  seen.set(key, index);
  const child: FanoutChild = { key, index, item: JSON.stringify(item), inputs: {}, workspaceName: "", status: "pending", runId: null, workspaceId: null, error: null, startedAt: null, endedAt: null, outputs: {}, previous: [] };
  const failChild = (error: string) => {
    child.status = "not_started";
    child.error = error;
    child.endedAt = now;
  };
  for (const [name, template] of Object.entries(config.inputs)) {
    const rendered = renderForItem(template, context);
    if (!rendered.ok) {
      failChild(`input "${name}": ${rendered.error}`);
      break;
    }
    child.inputs[name] = rendered.value;
  }
  if (child.status === "pending" && config.workspaceName !== undefined) {
    const rendered = renderForItem(config.workspaceName, context);
    if (rendered.ok) child.workspaceName = String(rendered.value);
    else failChild(`workspace_name: ${rendered.error}`);
  }
  return { child };
}


/**
 * Starts a ready fan-out step: records its attempt and evaluates the list, giving each item a stable key and its
 * child's inputs. An item whose templates do not render becomes a `not_started` child with the reason; a list that
 * is not a list, or whose keys clash, is the step's failure (`error`), and the attempt is left running for the
 * caller to end.
 */
export function startFanout(run: Run, stepId: string, input: { agentId: string; now: string }): { error: string | null } {
  const step = stepDef(run, stepId);
  const config = step.fanout!;
  const started = startAttempt(run, stepId, { agentId: input.agentId, brief: "", now: input.now, readonlySnapshot: null });
  const attempt = started.attempt;
  const state = run.steps[stepId]!;
  const values = Object.fromEntries(Object.entries(stepInputs(run, step)).map(([name, entry]) => [name, entry.value]));
  if (state.fanout) {
    state.fanoutPast.push(state.fanout);
    state.fanoutPast = state.fanoutPast.slice(-MAX_FANOUT_PAST);
  }
  const fail = (error: string): { error: string } => {
    state.fanout = { attempt: attempt.n, loop: state.loop, startedAt: input.now, children: [], pool: null };
    return { error };
  };
  const raw = resolveValue(config.items, { inputs: values });
  if (raw === undefined || raw === "") return fail(`\`items\` gave nothing: ${config.items} is not set`);
  const list = parseList(raw);
  if (!list.ok) return fail(`\`items\` is not a usable list: ${list.error}`);
  let admissionLimit: number | undefined;
  let admissionKeys: string[] | undefined;
  if (config.admission) {
    const name = config.admission.limitInput;
    const text = String(values[name] ?? "");
    admissionLimit = Number(text);
    if (!/^[1-9]\d*$/.test(text) || admissionLimit > config.maxActive)
      return fail(`fanout.admission.limit_input "${name}" must be an integer from 1 to ${config.maxActive}`);
    if (config.admission.keysInput) {
      const keys = parseList(values[config.admission.keysInput]);
      if (!keys.ok || !keys.items.length || keys.items.some((key) => typeof key !== "string" || !key || key.length > MAX_KEY || key !== key.trim()) || new Set(keys.items).size !== keys.items.length)
        return fail(`fanout.admission.keys_input "${config.admission.keysInput}" must be a non-empty list of unique string keys (at most ${MAX_KEY} characters each, no surrounding whitespace)`);
      admissionKeys = keys.items.map(String);
    }
  }
  const children: FanoutChild[] = [];
  const seen = new Map<string, number>();
  for (const [index, item] of list.items.entries()) {
    const built = buildChild(config, values, item, index, input.now, seen);
    if ("error" in built) return fail(built.error);
    const child = built.child;
    children.push(child);
  }
  state.fanout = { attempt: attempt.n, loop: state.loop, startedAt: input.now, children, pool: config.pool ? { refills: 0, lastRefillAt: null, added: 0, handled: [], wakeAt: null, status: "open", stopReason: null, passes: [] } : null };
  if (admissionLimit !== undefined) {
    state.fanout.admissionLimit = admissionLimit;
    state.fanout.admissionKeys = admissionKeys;
    const error = admissionError({ ...state.fanout, children: [] }, children);
    if (error) return fail(error);
  }
  log(run, input.now, "fanout_started", stepId, `${children.length} item(s), at most ${admissionLimit ?? config.maxActive} active`);
  return { error: null };
}

/**
 * Brings the children of a running fan-out up to date with their runs: a child whose run ended takes its outcome and
 * outputs; one whose run is gone, or that never got a run (its reservation was lost with a daemon restart, or the manager
 * never created it within `startTimeoutMs`), is `not_started` or `failed` with the reason. Returns whether anything changed.
 */
export function syncFanout(
  run: Run,
  stepId: string,
  input: { now: string; nowMs: number; runOf: (runId: string) => Run | undefined; reserved: (runId: string) => boolean; startTimeoutMs: number },
): boolean {
  const state = run.steps[stepId]?.fanout;
  if (!state) return false;
  let changed = false;
  const end = (child: FanoutChild, status: FanoutChild["status"], error: string | null) => {
    child.status = status;
    child.error = error;
    child.endedAt = input.now;
    changed = true;
  };
  for (const child of state.children) {
    // restart_run reopened the run of an item that had ended: the item follows it again (same key, same run), and its earlier end is kept.
    if (child.runId && (child.status === "completed" || child.status === "failed" || child.status === "canceled")) {
      const reopened = input.runOf(child.runId);
      if (reopened && !isTerminal(reopened.status)) {
        child.previous.push({ runId: child.runId, status: child.status, reason: child.error ?? "its run was restarted", endedAt: child.endedAt, replacedAt: input.now, by: null });
        Object.assign(child, { status: "running", error: null, endedAt: null, outputs: {} });
        if (state.pool) state.pool.handled = state.pool.handled.filter((key) => key !== child.key);
        changed = true;
        log(run, input.now, "fanout_child_replaced", stepId, `${child.key}: run ${child.runId} restarted in place`);
        continue;
      }
    }
    if (child.status !== "starting" && child.status !== "running") continue;
    const childRun = child.runId ? input.runOf(child.runId) : undefined;
    if (childRun) {
      if (childRun.status === "completed") {
        end(child, "completed", null);
        child.outputs = { ...(childRun.outputs ?? {}) };
      } else if (childRun.status === "failed") end(child, "failed", childRun.failure);
      else if (childRun.status === "canceled") end(child, "canceled", childRun.failure);
      else if (child.status === "starting") {
        child.status = "running";
        changed = true;
      }
      continue;
    }
    if (child.status === "running") end(child, "failed", "its run no longer exists");
    else if (!child.runId || !input.reserved(child.runId)) end(child, "not_started", "the run was not created (the daemon restarted while it was starting, or its workspace was lost)");
    else if (child.startedAt && input.nowMs - Date.parse(child.startedAt) > input.startTimeoutMs) end(child, "not_started", `its Playbook Manager did not create the run within ${Math.round(input.startTimeoutMs / 60000)} min`);
  }
  if (changed) log(run, input.now, "fanout_progress", stepId, fanoutSummaryText(state));
  return changed;
}

/** The item of a running fan-out step whose chain holds the run, as its current run or an earlier one. */
export function findFanoutItem(run: Run, childRunId: string): { stepId: string; child: FanoutChild; current: boolean } | null {
  for (const step of run.playbook.steps) {
    const state = run.steps[step.id];
    if (!step.fanout || !state?.fanout || state.status !== "running") continue;
    for (const child of state.fanout.children) {
      if (child.runId === childRunId) return { stepId: step.id, child, current: true };
      if (child.previous.some((entry) => entry.runId === childRunId)) return { stepId: step.id, child, current: false };
    }
  }
  return null;
}

/**
 * Makes `newRunId` the current run of an item: the run it replaces moves to the item's chain (`previous`, with how it ended and
 * why), and the item runs again under the new one (`starting` until its run exists). The item never counted as ended, so it
 * takes no second slot and the join waits for the last run of the chain.
 */
export function replaceFanoutChild(
  run: Run,
  stepId: string,
  key: string,
  input: { oldStatus: "completed" | "failed" | "canceled" | "not_started"; oldEndedAt: string | null; newRunId: string; reason: string | null; by: string | null; now: string },
): void {
  const child = run.steps[stepId]?.fanout?.children.find((candidate) => candidate.key === key);
  if (!child?.runId) throw new EngineError(`item "${key}" has no run to replace`);
  child.previous.push({ runId: child.runId, status: input.oldStatus, reason: input.reason, endedAt: input.oldEndedAt, replacedAt: input.now, by: input.by });
  Object.assign(child, { status: "starting", runId: input.newRunId, workspaceId: null, error: null, startedAt: input.now, endedAt: null, outputs: {} });
  const pool = run.steps[stepId]!.fanout!.pool;
  if (pool) pool.handled = pool.handled.filter((handled) => handled !== key);
  log(run, input.now, "fanout_child_replaced", stepId, `${key}: ${child.previous.at(-1)!.runId} → ${input.newRunId}${input.reason ? ` (${input.reason.slice(0, 200)})` : ""}`);
}

/**
 * Adds one item to a running fan-out step, as a `pending` child built exactly like a list or refill item (the same key, inputs and
 * workspace name templates); the tick starts it under `max_active`. Refused (with the reason) when the step is not a running
 * fan-out, the item is not a usable one, its key is already in the fan-out (any state) or its templates do not render.
 */
export function addFanoutItem(run: Run, stepId: string, item: unknown, now: string, by: string | null): { key: string; index: number } {
  const step = stepDef(run, stepId);
  if (!step.fanout) throw new EngineError(`step "${stepId}" is not a fan-out step`);
  if (step.fanout.admission?.manual === false) throw new EngineError(`fan-out step "${stepId}" requires admission through its playbook`);
  const state = run.steps[stepId]!;
  const attempt = state.attempts.at(-1);
  if (state.status !== "running" || !state.fanout || !attempt || !isFanoutAttempt(attempt.agentId)) throw new EngineError(`fan-out step "${stepId}" is not running (${state.status}): an item joins only a running fan-out`);
  const list = parseList([item]);
  if (!list.ok) throw new EngineError(`the item is not usable: ${list.error}`);
  const values = Object.fromEntries(Object.entries(stepInputs(run, step)).map(([name, entry]) => [name, entry.value]));
  const fanout = state.fanout;
  const index = fanout.children.reduce((max, child) => Math.max(max, child.index + 1), 0);
  const built = buildChild(step.fanout, values, list.items[0]!, index, now, new Map());
  if ("error" in built) throw new EngineError(`the item cannot be added: ${built.error}`);
  const child = built.child;
  const clash = fanout.children.find((candidate) => candidate.key === child.key);
  if (clash) throw new EngineError(`the key "${child.key}" is already in fan-out step "${stepId}" (${clash.status.replace("_", " ")}): an item is added once`);
  if (child.status === "not_started") throw new EngineError(`the item cannot be added: ${child.error}`);
  const error = admissionError(fanout, [child]);
  if (error) throw new EngineError(error);
  fanout.children.push(child);
  // A pool that waits on blockers re-plans for the new item (all adds before the pass starts share one wake-up).
  if (fanout.pool?.status === "open" && step.fanout.pool?.idle && !fanout.pool.wakeAt) fanout.pool.wakeAt = now;
  log(run, now, "fanout_item_added", stepId, `${child.key}: added by ${by ?? "the panel"}, waiting for a slot (${fanoutSummaryText(fanout)})`);
  return { key: child.key, index };
}

// ---------------------------------------------------------------- work pools (refill passes)

type PoolConfig = NonNullable<NonNullable<Step["fanout"]>["pool"]>;

/** The pass that is being created or runs now (at most one). */
export function poolPassInFlight(state: FanoutState): PoolPass | undefined {
  return state.pool?.passes.find((pass) => pass.status === "starting" || pass.status === "running");
}

/** Children whose ending no completed pass has accounted for yet and that the pool's `after` counts: what makes a pass due. */
export function poolTriggers(state: FanoutState, config: PoolConfig): FanoutChild[] {
  if (state.admissionKeys && state.children.length === state.admissionKeys.length) return [];
  const handled = new Set(state.pool?.handled ?? []);
  return state.children.filter((child) => !handled.has(child.key) && (child.status === "completed" || (config.after === "ended" && (child.status === "failed" || child.status === "canceled" || (state.admissionKeys && child.status === "not_started")))));
}

/** The keys of every item that is done (completed, failed, canceled or never started). */
export function poolDoneKeys(state: FanoutState): string[] {
  return state.children.filter(isChildDone).map((child) => child.key);
}

/** The latest finished pass, when it completed. */
function lastPass(state: FanoutState): PoolPass | undefined {
  return state.pool?.passes.findLast((pass) => pass.status === "completed" || pass.status === "failed" || pass.status === "canceled");
}

function initialPassDue(state: FanoutState, config: PoolConfig): boolean {
  return !!config.initial && !state.children.length && !lastPass(state);
}

/**
 * A pool with `idle` is waiting on blockers: open, no pass runs, nothing unhandled, and the latest pass completed saying blocked items
 * remain. Children may still run (their ending triggers a pass as usual); the fan-out does not end while it waits.
 */
export function poolWaiting(state: FanoutState, config: PoolConfig | undefined): boolean {
  if (state.admissionKeys && state.children.length === state.admissionKeys.length) return false;
  const pool = state.pool;
  if (!pool || !config?.idle || pool.status !== "open" || poolPassInFlight(state)) return false;
  const last = lastPass(state);
  return !!last && last.status === "completed" && last.waiting && poolTriggers(state, config).length === 0;
}

/** Whether a pass should start now: none runs, the pool is open, a trigger is unhandled, the cap allows and the debounce has passed. */
export function poolPassDue(state: FanoutState, config: PoolConfig, nowMs: number): boolean {
  const pool = state.pool;
  if (!pool || pool.status !== "open" || poolPassInFlight(state)) return false;
  if (initialPassDue(state, config)) return pool.refills < config.maxRefills;
  const triggers = poolTriggers(state, config);
  if (triggers.length === 0) return poolWaitingDue(state, config, nowMs);
  if (pool.refills >= config.maxRefills) return false;
  const oldest = Math.min(...triggers.map((child) => (child.endedAt ? Date.parse(child.endedAt) : nowMs)));
  const lastEnd = pool.passes.findLast((pass) => pass.endedAt)?.endedAt;
  const since = Math.max(oldest, lastEnd ? Date.parse(lastEnd) : 0);
  return nowMs - since >= config.debounceMs;
}

/** A waiting pool re-plans when an item was added (after the debounce, one pass for all adds) or the poll interval has passed since the last pass. */
function poolWaitingDue(state: FanoutState, config: PoolConfig, nowMs: number): boolean {
  if (!poolWaiting(state, config)) return false;
  const lastEnd = lastPass(state)?.endedAt;
  const lastEndMs = lastEnd ? Date.parse(lastEnd) : 0;
  const wake = state.pool!.wakeAt;
  if (wake) return nowMs - Math.max(Date.parse(wake), lastEndMs) >= config.debounceMs;
  return nowMs - lastEndMs >= config.idle!.pollMs;
}

/** Stops the pool when the cap is reached with endings still unhandled. Returns whether it changed. */
export function poolCheckLimit(run: Run, stepId: string, config: PoolConfig, now: string): boolean {
  const state = run.steps[stepId]?.fanout;
  const pool = state?.pool;
  if (!state || !pool || pool.status !== "open" || poolPassInFlight(state)) return false;
  if (pool.refills >= config.maxRefills && poolTriggers(state, config).length > 0) {
    pool.status = "stopped";
    pool.stopReason = `max_refills (${config.maxRefills}) reached while children were still finishing`;
    log(run, now, "fanout_refill_stopped", stepId, pool.stopReason);
    return true;
  }
  return false;
}

/** Records a new pass as `starting` with the keys of the items finished now (what it is told with `pool.done` and `pool.failed`). The run is created after, by the caller. */
export function beginPass(run: Run, stepId: string, config: PoolConfig, input: { runId: string; now: string }): PoolPass {
  const state = run.steps[stepId]!.fanout!;
  const pool = state.pool!;
  // A re-plan of a waiting pool (no child ending behind it) does not count against max_refills: polling for a long wait would exhaust it.
  const counted = initialPassDue(state, config) || poolTriggers(state, config).length > 0;
  const reason = counted ? null : pool.wakeAt ? "an item was added while the pool waited on blockers" : "the pool waited on blockers: periodic re-plan";
  const pass: PoolPass = {
    n: (pool.passes.at(-1)?.n ?? 0) + 1,
    runId: input.runId,
    workspaceId: null,
    status: "starting",
    startedAt: input.now,
    endedAt: null,
    error: null,
    keys: poolDoneKeys(state),
    added: [],
    skipped: 0,
    output: null,
    waiting: false,
    counted,
  };
  if (counted) pool.refills += 1;
  pool.wakeAt = null;
  pool.lastRefillAt = input.now;
  pool.passes.push(pass);
  pool.passes = pool.passes.slice(-MAX_POOL_PASSES);
  log(run, input.now, "fanout_refill_started", stepId, `refill #${pass.n}: ${pass.keys.length} item(s) done so far, ${state.children.length - pass.keys.length} not yet${reason ? ` (re-plan, not counted in max_refills: ${reason})` : ""}`);
  return pass;
}

/** The values a pass's `inputs` templates read: `pool.done`, `pool.failed`, `pool.active`, `pool.pending`, `pool.known` (JSON arrays of keys) and `pool.refill` (its number). */
export function poolContext(state: FanoutState, n: number): Record<string, string> {
  const keys = (select: (child: FanoutChild) => boolean) => JSON.stringify(state.children.filter(select).map((child) => child.key));
  return {
    done: keys((child) => child.status === "completed"),
    failed: keys((child) => child.status === "failed" || child.status === "canceled" || child.status === "not_started"),
    active: keys((child) => child.status === "starting" || child.status === "running"),
    pending: keys((child) => child.status === "pending"),
    known: keys(() => true),
    refill: String(n),
  };
}

/** The inputs of a pass's run: the pool's `inputs` templates over `pool.*` and the step's declared `inputs.<name>`. An unset reference is an error. */
export function poolPassInputs(run: Run, stepId: string, config: PoolConfig, n: number): { ok: true; inputs: Record<string, VarValue> } | { ok: false; error: string } {
  const step = stepDef(run, stepId);
  const values = Object.fromEntries(Object.entries(stepInputs(run, step)).map(([name, entry]) => [name, entry.value]));
  const context = { inputs: values, pool: poolContext(run.steps[stepId]!.fanout!, n) } as unknown as Record<string, unknown>;
  const inputs: Record<string, VarValue> = {};
  for (const [name, template] of Object.entries(config.inputs)) {
    const missing = templateRefs(template).find((ref) => {
      const value = lookup(context, ref);
      return value === undefined || value === null;
    });
    if (missing !== undefined) {
      const from = /^inputs\.(.+)$/.exec(missing)?.[1];
      const source = from !== undefined ? step.inputs[from]?.source.match(/playbook\.inputs\.([\w-]+)/)?.[1] : undefined;
      const fix = source !== undefined ? `input "${source}" is not set: provide it, or declare a non-empty default in the playbook's inputs` : "declare a default for the input or provide it";
      return { ok: false, error: `fanout.pool.refill.inputs.${name} reads "{{ ${missing} }}", which is not set; ${fix}` };
    }
    inputs[name] = renderTemplate(template, context);
  }
  return { ok: true, inputs };
}

/** Takes a pass back when its run could not be created now (the pass playbook's concurrency is full): it does not count. */
export function abandonPass(run: Run, stepId: string, n: number): void {
  const pool = run.steps[stepId]?.fanout?.pool;
  if (!pool) return;
  const index = pool.passes.findIndex((pass) => pass.n === n && pass.status === "starting");
  if (index < 0) return;
  const [removed] = pool.passes.splice(index, 1);
  if (removed!.counted) pool.refills = Math.max(0, pool.refills - 1);
  pool.lastRefillAt = pool.passes.at(-1)?.startedAt ?? null;
}

/** Ends the in-flight pass without items: `failed`/`canceled` stop the pool (running children go on); `lost` is run again. */
export function endPass(run: Run, stepId: string, status: "failed" | "canceled" | "lost", error: string, now: string): void {
  const state = run.steps[stepId]?.fanout;
  const pool = state?.pool;
  const pass = state && poolPassInFlight(state);
  if (!pool || !pass) return;
  pass.status = status;
  pass.error = error;
  pass.endedAt = now;
  if (status === "lost") pool.refills = Math.max(0, pool.refills - (pass.counted ? 1 : 0));
  else {
    pool.status = "stopped";
    pool.stopReason = `refill #${pass.n} ${status}: ${error}`.slice(0, 300);
  }
  log(run, now, "fanout_refill_ended", stepId, `refill #${pass.n} ${status}: ${error}`.slice(0, 300));
}

/** Lets the in-flight pass follow its run: `starting` becomes `running` once the run exists; a missing run is `lost` (or `failed` once it ran). Returns the run's outputs when it completed. */
export function syncPass(
  run: Run,
  stepId: string,
  input: { now: string; nowMs: number; runOf: (runId: string) => Run | undefined; reserved: (runId: string) => boolean; startTimeoutMs: number },
): { completed: Record<string, VarValue> } | null {
  const state = run.steps[stepId]?.fanout;
  const pass = state && poolPassInFlight(state);
  if (!pass) return null;
  const passRun = pass.runId ? input.runOf(pass.runId) : undefined;
  if (passRun) {
    if (passRun.status === "completed") return { completed: { ...(passRun.outputs ?? {}) } };
    if (passRun.status === "failed") endPass(run, stepId, "failed", passRun.failure ?? "its run failed", input.now);
    else if (passRun.status === "canceled") endPass(run, stepId, "canceled", passRun.failure ?? "its run was canceled", input.now);
    else pass.status = "running";
    return null;
  }
  if (pass.status === "running") endPass(run, stepId, "failed", "its run no longer exists", input.now);
  else if (!pass.runId || !input.reserved(pass.runId)) endPass(run, stepId, "lost", "the pass run was not created (the daemon restarted while it started); it runs again", input.now);
  else if (input.nowMs - Date.parse(pass.startedAt) > input.startTimeoutMs) endPass(run, stepId, "failed", `its Playbook Manager did not create the run within ${Math.round(input.startTimeoutMs / 60000)} min`, input.now);
  return null;
}

/**
 * Applies a completed pass: its items output is diffed by key against the children, and those not in the fan-out yet are added as
 * `pending` children (started under `max_active` as slots free up). Items already present are ignored, so a pass is safe to repeat.
 * A list that is not usable, or whose keys clash, fails the pass (and stops the pool). Returns the keys added.
 */
export function applyPass(run: Run, stepId: string, config: PoolConfig, outputs: Record<string, VarValue>, now: string): string[] {
  const step = stepDef(run, stepId);
  const state = run.steps[stepId]!.fanout!;
  const pool = state.pool!;
  const pass = poolPassInFlight(state)!;
  const raw = outputs[config.itemsOutput];
  const fail = (error: string) => {
    endPass(run, stepId, "failed", error, now);
    return [] as string[];
  };
  if (raw === undefined || raw === "") return fail(`its output "${config.itemsOutput}" is not set`);
  const list = parseList(raw);
  if (!list.ok) return fail(`its output "${config.itemsOutput}" is not a usable list: ${list.error}`);
  pass.output = list.text.slice(0, 2000);
  const waitRaw = config.idle ? outputs[config.idle.output] : undefined;
  const waiting = waitRaw !== undefined && String(waitRaw).trim().toLowerCase() === "true";
  const values = Object.fromEntries(Object.entries(stepInputs(run, step)).map(([name, entry]) => [name, entry.value]));
  const known = new Set(state.children.map((child) => child.key));
  const seen = new Map<string, number>();
  const fresh: FanoutChild[] = [];
  let skipped = 0;
  let nextIndex = state.children.reduce((max, child) => Math.max(max, child.index + 1), 0);
  for (const [index, item] of list.items.entries()) {
    const built = buildChild(step.fanout!, values, item, nextIndex, now, seen);
    if ("error" in built) return fail(built.error);
    if (known.has(built.child.key)) {
      skipped += 1;
      continue;
    }
    built.child.index = nextIndex++;
    fresh.push(built.child);
  }
  // One state change: the children and the pass's record of them, so a crash leaves neither without the other.
  const error = admissionError(state, fresh);
  if (error) return fail(error);
  state.children.push(...fresh);
  pass.status = "completed";
  pass.endedAt = now;
  pass.waiting = waiting && fresh.length === 0;
  pass.added = fresh.map((child) => child.key);
  pass.skipped = skipped;
  pool.added += fresh.length;
  const stillDone = new Set(state.children.filter(isChildDone).map((child) => child.key));
  pool.handled = [...new Set([...pool.handled, ...pass.keys.filter((key) => stillDone.has(key))])];
  log(run, now, "fanout_refill_ended", stepId, `refill #${pass.n} completed: ${fresh.length} added${fresh.length ? ` (${pass.added.slice(0, 20).join(", ")})` : ""}${skipped ? `, ${skipped} already present` : ""}`);
  if (pass.waiting) log(run, now, "fanout_pool_waiting", stepId, `refill #${pass.n}: nothing can start, blocked items remain; the pool stays open and re-plans when an item is added, a child ends or after ${Math.round(config.idle!.pollMs / 1000)}s`);
  return pass.added;
}

export interface FanoutCounts {
  total: number;
  started: number;
  completed: number;
  failed: number;
  canceled: number;
  notStarted: number;
  active: number;
  pending: number;
}

export function fanoutCounts(state: FanoutState): FanoutCounts {
  const count = (status: FanoutChild["status"]) => state.children.filter((child) => child.status === status).length;
  return {
    total: state.children.length,
    started: state.children.filter((child) => child.runId !== null).length,
    completed: count("completed"),
    failed: count("failed"),
    canceled: count("canceled"),
    notStarted: count("not_started"),
    active: count("starting") + count("running"),
    pending: count("pending"),
  };
}

/** "3 of 5 done: 2 completed, 1 failed, 1 running, 1 waiting". */
export function fanoutSummaryText(state: FanoutState): string {
  const counts = fanoutCounts(state);
  const done = counts.completed + counts.failed + counts.canceled + counts.notStarted;
  const parts = [
    [counts.completed, "completed"],
    [counts.failed, "failed"],
    [counts.canceled, "canceled"],
    [counts.notStarted, "not started"],
    [counts.active, "running"],
    [counts.pending, "waiting"],
  ].filter(([n]) => (n as number) > 0).map(([n, label]) => `${n} ${label}`);
  return `${done} of ${counts.total} done${parts.length ? `: ${parts.join(", ")}` : ""}`;
}

/** Whether the fan-out is over: every child has ended and, for a work pool, no pass runs and none is due (an empty list is joined at once). */
export function fanoutJoined(state: FanoutState, config?: NonNullable<Step["fanout"]>["pool"]): boolean {
  if (!state.children.every(isChildDone)) return false;
  if (!state.pool || !config) return true;
  if (poolPassInFlight(state) || poolWaiting(state, config)) return false;
  return state.pool.status === "stopped" || (!initialPassDue(state, config) && poolTriggers(state, config).length === 0);
}

/** The join's result: the outcome (`all_completed`, or `some_failed` when any item did not complete), a summary and the outputs. */
export function fanoutResult(state: FanoutState): { outcome: string; summary: string; outputs: Record<string, unknown> } {
  const counts = fanoutCounts(state);
  const anyFailed = counts.failed + counts.canceled + counts.notStarted > 0;
  const entry = (child: FanoutChild, withOutputs: boolean) => ({
    key: child.key,
    runId: child.runId ?? "",
    outcome: (isChildDone(child) ? child.status : "not_started") as string,
    ...(child.previous.length ? { restarts: child.previous.length, previous_runs: child.previous.map((entry) => entry.runId).join(",") } : {}),
    ...(child.error ? { error: child.error.slice(0, 200) } : {}),
    ...(withOutputs ? Object.fromEntries(Object.entries(child.outputs).map(([name, value]) => [`output_${name}`, value])) : {}),
  });
  let results = parseList(state.children.map((child) => entry(child, true)));
  let note = "";
  if (!results.ok) results = parseList(state.children.map((child) => entry(child, false)));
  if (!results.ok) note = " (the results list is too long to keep: read the child runs)";
  const stopped = state.pool?.status === "stopped";
  return {
    outcome: stopped ? "refill_stopped" : anyFailed ? "some_failed" : "all_completed",
    summary: fanoutSummaryText(state) + (state.pool ? `, ${state.pool.refills} refill(s), ${state.pool.added} added${stopped ? `; refilling stopped: ${state.pool.stopReason}` : ""}` : "") + note,
    outputs: {
      ...(state.pool ? { refills: state.pool.refills, added: state.pool.added } : {}),
      results: results.ok ? results.text : "[]",
      total: counts.total,
      started: counts.started,
      completed: counts.completed,
      failed: counts.failed,
      canceled: counts.canceled,
      not_started: counts.notStarted,
      any_failed: anyFailed,
    },
  };
}
