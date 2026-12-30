import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { attemptAgent } from "./agent-key";
import { RejectionSchema, ReviewReceiptSchema } from "../shared/types";
import type { Attempt, Run, Step, VarValue } from "../shared/types";

// The daemon must authenticate the original events and read current policy independently.
// No plan, gate comment, serialized run, model or manager tool can install this reader.
export type ReviewAuthority = (project: string, run: string, review: string) => unknown;
const readers = new WeakMap<Run, ReviewAuthority>();

export function reviewTrial(run: Run): Run {
  const trial = structuredClone(run);
  bindReviewAuthority(trial, readers.get(run));
  return trial;
}

export function bindReviewAuthority(run: Run, reader?: ReviewAuthority): void {
  if (reader) readers.set(run, reader);
  else readers.delete(run);
}

const id = z.string().regex(/^\S+$/);
const time = z.iso.datetime({ precision: 3 });
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const ids = z.array(id).nonempty().refine(xs => new Set(xs).size === xs.length);
const scope = z.strictObject({
  project: id, run: id, ticket: id, review: id, implementation: id,
  revision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/), material: hash, limits: z.string().regex(/\S/),
  criteria: ids, excluded: ids, blocker: id,
});
const event = z.strictObject({
  id, actor: id, at: time, expires: time, revoked: z.literal(false), scope,
});
const evidence = z.strictObject({
  current: scope,
  authorizedHumans: ids,
  independentReviewers: ids,
  // The host's current link to a single original answer, including the recorded relay.
  link: z.strictObject({ event: id, actor: id, at: time, gate: id, transcript: hash }),
  original: event.extend({ action: z.literal("authorize"), gate: id }),
  hold: z.strictObject({ id, blocks: id, active: z.literal(true), criteria: ids, environments: ids }),
  // An independently parsed projection of the two authorized maps, supplied by the
  // consumer. Do not try to interpret free-form instructions in the engine.
  unverified: z.array(z.strictObject({ criterion: id, environment: id, blocker: id, status: z.literal("unverified") })),
  resolutions: z.array(event.extend({ action: z.literal("resolve"), rejection: hash })),
});

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v)).digest("hex");
}

// Existing definitions have no trusted sensitivity flag. Recognize the typed review
// contract even under a nested block. Never infer an exemption from the plan text.
export function isPlanReview(step: Step): boolean {
  return step.kind === "agent" && step.outcomes.includes("approved") && step.outcomes.includes("revise")
    && "plan" in step.inputs && "verification_map" in step.inputs;
}

function reviewsFor(run: Run, step: Step): Step[] {
  return step.needs.flatMap(need => {
    const source = run.playbook.steps.find(s => s.id === need);
    return source && isPlanReview(source) ? [source] : [];
  });
}

export function hasReviewGuard(run: Run): boolean {
  return run.history?.some(e => e.type === "review_blocked") ||
    Object.values(run.steps).some(s => s.attempts.some(a => "rejection" in a || "reviewReceipt" in a));
}

/** Validate saved evidence independently of current authorization. Never ask a host to
 * make a damaged record valid. The enforcement path still needs its own live check. */
export function validateReviewLedger(run: Run, previous?: Run): void {
  if (previous && hasReviewGuard(previous)) {
    for (const [id, state] of Object.entries(previous.steps)) {
      for (const [index, prior] of state.attempts.entries()) {
        const current = run.steps[id]?.attempts[index];
        for (const key of ["rejection", "reviewReceipt"] as const) {
          if (prior[key] && (!current || current.n !== prior.n || !isDeepStrictEqual(prior[key], current[key]))) {
            throw new Error("Cannot erase or replace review evidence");
          }
        }
      }
    }
    for (const event of previous.history) {
      if (event.type === "review_blocked" && !isDeepStrictEqual(run.history[event.seq - 1], event)) {
        throw new Error("Cannot erase a review block");
      }
    }
  }
  if (!hasReviewGuard(run)) return;
  const starts = new Map<string, number>();
  for (const event of run.history) {
    if (event.type === "step_started" && event.stepId) starts.set(event.stepId, (starts.get(event.stepId) ?? 0) + 1);
    if (event.type !== "review_blocked") continue;
    const target = run.playbook.steps.find(s => s.id === event.stepId);
    if (!target || !reviewsFor(run, target).length) throw new Error("Orphaned review block");
  }
  for (const step of run.playbook.steps) {
    if ((isPlanReview(step) || reviewsFor(run, step).length) &&
        run.steps[step.id]?.attempts.length !== (starts.get(step.id) ?? 0)) {
      throw new Error("Missing reviewed attempt history");
    }
  }
  for (const [id, state] of Object.entries(run.steps)) {
    for (const [index, a] of state.attempts.entries()) {
      if (!("reviewReceipt" in a || "rejection" in a)) continue;
      const step = run.playbook.steps.find(s => s.id === id);
      if (!step || a.n !== index + 1) throw new Error("Invalid review attempt");
      if ("rejection" in a) {
        const r = RejectionSchema.parse(a.rejection);
        if (!isPlanReview(step) || r.key !== digest([run.projectId, run.id, id, a.n, r.at, r.reason])) {
          throw new Error("Invalid rejection binding");
        }
      }
      if ("reviewReceipt" in a) {
        const receipt = ReviewReceiptSchema.parse(a.reviewReceipt);
        if (isPlanReview(step)) {
          if (receipt.attempt !== a.n) throw new Error("Invalid review receipt binding");
        } else {
          const reviews = reviewsFor(run, step);
          const origin = reviews.length === 1 && run.steps[reviews[0]!.id]?.attempts[receipt.attempt - 1];
          if (!origin || !isDeepStrictEqual(receipt, origin.reviewReceipt)) throw new Error("Unmatched implementation receipt");
        }
      }
    }
  }
}

export function rememberRejection(run: Run, step: Step, attempt: Attempt, reason: string, at: string): void {
  if (!isPlanReview(step) || attempt.rejection) return;
  const key = digest([run.projectId, run.id, step.id, attempt.n, at, reason]);
  attempt.rejection = { key, at, reason };
}

type Inputs = (run: Run, step: Step) => Record<string, { value: VarValue | undefined }>;

export function materialHash(run: Run, review: Step, step: Step, inputs: Inputs): string {
  return digest({
    definition: run.definition, workspace: run.workspaceId, branch: run.branch,
    inputs: run.inputs, review: inputs(run, review), implementation: inputs(run, step),
    reviewer: review.role && run.playbook.roles[review.role], worker: step.role && run.playbook.roles[step.role],
    reviewPrompt: review.prompt, implementationPrompt: step.prompt,
  });
}

type Result = { reason: string } | { receipt: NonNullable<Attempt["reviewReceipt"]> };

function check(run: Run, review: Step, step: Step, inputs: Inputs, now: string, attempt: Attempt): Result {
  const read = readers.get(run);
  if (!read) return { reason: "Trusted human decision source unavailable. Install host support and repeat review." };
  let result;
  try {
    result = evidence.safeParse(read(run.projectId, run.id, review.id));
  } catch {
    return { reason: "Cannot read current authorization. Restore the trusted source and repeat review." };
  }
  if (!result.success) return { reason: "Missing, malformed, inactive or revoked decision evidence. Verify original events and hold." };
  const { current, original, authorizedHumans, independentReviewers, hold, link, resolutions, unverified } = result.data;
  const reviewed = inputs(run, review);
  const target = inputs(run, step);
  const plan = reviewed.plan?.value;
  const map = reviewed.verification_map?.value;
  if (typeof plan !== "string" || typeof map !== "string" || !map.trim() || !plan.includes(map) || plan.indexOf(map) !== plan.lastIndexOf(map)
    || plan !== target.plan?.value || map !== target.verification_map?.value
    || (run.inputs.ticket !== undefined && run.inputs.ticket !== current.ticket)
    || reviewed.ticket?.value !== current.ticket || target.ticket?.value !== current.ticket
    || current.project !== run.projectId || current.run !== run.id || current.review !== review.id
    || current.implementation !== step.id || current.material !== materialHash(run, review, step, inputs)) {
    return { reason: "Ticket, run, plan or verification map differs from authorized material. Review the current revision." };
  }
  const valid = (e: z.infer<typeof event>) => authorizedHumans.includes(e.actor)
    && isDeepStrictEqual(e.scope, current) && e.at <= attempt.startedAt && now < e.expires;
  if (!time.safeParse(now).success || !time.safeParse(attempt.startedAt).success || now < attempt.startedAt
    || !valid(original) || original.id !== link.event || original.actor !== link.actor
    || original.at !== link.at || original.gate !== link.gate) {
    return { reason: "Check original human identity, authority, decision time, revision and scope against current policy." };
  }
  const gates = run.gates.filter(g => g.id === link.gate);
  const gate = gates[0];
  if (gates.length !== 1 || !gate || gate.kind !== "ask" || gate.status !== "answered"
    || !gate.decidedBy?.trim() || (gate.decidedVia !== "panel" && gate.decidedVia !== "chat")
    || !time.safeParse(gate.requestedAt).success || !gate.decidedAt || !time.safeParse(gate.decidedAt).success
    || gate.requestedAt > original.at || original.at > gate.decidedAt || gate.decidedAt > attempt.startedAt
    || run.gates.some(g => g.stepId === gate.stepId && g.status === "pending")
    || digest(run.gates) !== link.transcript) {
    return { reason: "Missing, ambiguous or changed gate history. Reconcile the answered gate with the original event." };
  }
  if (hold.id === current.ticket || hold.id !== current.blocker || hold.blocks !== current.ticket
    || !isDeepStrictEqual(hold.criteria, current.criteria) || !isDeepStrictEqual(hold.environments, current.excluded)) {
    return { reason: "Restore the reciprocal active blocker for these criteria and environments." };
  }
  if (attempt.readonlySnapshot !== current.revision + "\n") {
    return { reason: "Review requires a clean checkout at the authorized revision." };
  }
  if (!review.role || !run.playbook.roles[review.role]?.readonly
    || !independentReviewers.includes(attempt.agentId) || attempt.agentId === run.managerAgentId
    || attempt.guardUnarmed || Object.entries(run.steps).some(([key, state]) =>
      key !== review.id && state.attempts.some(a => attemptAgent(a) === attemptAgent(attempt)))) {
    return { reason: "Require a fresh independent reviewer of the authorized revision." };
  }
  if (unverified.length !== current.criteria.length * current.excluded.length
    || current.criteria.some(c => current.excluded.some(e =>
      !unverified.some(row => row.criterion === c && row.environment === e && row.blocker === hold.id)))) {
    return { reason: "Require every excluded criterion and environment to remain unverified under the linked blocker." };
  }
  const past = run.steps[review.id]!.attempts;
  const rejected = past.filter(a => a.rejection || a.outcome === "revise" || a.report?.outcome === "revise");
  const used = new Set([original.id]);
  for (const prior of rejected) {
    const rejection = prior.rejection;
    const matches = resolutions.filter(r => r.rejection === rejection?.key);
    const resolution = matches[0];
    if (!rejection || !time.safeParse(rejection.at).success
      || rejection.key !== digest([run.projectId, run.id, review.id, prior.n, rejection.at, rejection.reason])
      || prior.n >= attempt.n || matches.length !== 1 || !resolution || used.has(resolution.id)
      || !valid(resolution) || rejection.at >= resolution.at || resolution.at >= attempt.startedAt) {
      return { reason: `Resolve rejection on review attempt ${prior.n} explicitly, then obtain a fresh independent review.` };
    }
    used.add(resolution.id);
  }
  if (resolutions.length !== rejected.length) return { reason: "Unexpected resolution. Reconcile the rejection history." };
  return { receipt: {
    decision: original.id, revision: current.revision, reviewer: attempt.agentId, attempt: attempt.n,
    fingerprint: digest({ original, link, resolutions, hold, unverified }),
  } };
}

/** A reviewer can still investigate and reject without proof. A later approval
 * cannot be retroactively attached to evidence absent when the review began. */
export function bindReview(run: Run, review: Step, attempt: Attempt, inputs: Inputs): void {
  if (!isPlanReview(review) || attempt.brief.trim()) return;
  const targets = run.playbook.steps.filter(step => step.needs.includes(review.id));
  if (targets.length !== 1) return;
  const result = check(run, review, targets[0]!, inputs, attempt.startedAt, attempt);
  if ("receipt" in result) attempt.reviewReceipt = result.receipt;
}

export function reviewAccess(run: Run, step: Step, inputs: Inputs, now: string, continuing = false): Result | null {
  const reviews = reviewsFor(run, step);
  if (!reviews.length) return null;
  if (reviews.length !== 1 || step.kind !== "agent") return { reason: "Ambiguous or unsupported reviewed implementation." };
  const review = reviews[0]!;
  const state = run.steps[review.id]!;
  const attempt = state.attempts.at(-1);
  if (state.status !== "completed" || attempt?.report?.outcome !== "approved"
    || attempt.outcome !== "approved" || attempt.turnEnd !== "completed" || attempt.loop !== state.loop) {
    return { reason: "Require a completed independent approval of the current plan." };
  }
  const result = check(run, review, step, inputs, now, attempt);
  if ("reason" in result) return result;
  if (!isDeepStrictEqual(attempt.reviewReceipt, result.receipt)) {
    return { reason: "Decision or review changed. Obtain a fresh independent review." };
  }
  const attempts = run.steps[step.id]!.attempts;
  if (continuing) {
    const status = run.steps[step.id]!.status;
    if ((status !== "running" && status !== "reported") || !isDeepStrictEqual(attempts.at(-1)?.reviewReceipt, result.receipt)) {
      return { reason: "Cannot resume an implementation with different review evidence." };
    }
  } else if (attempts.some(a => a.reviewReceipt?.decision === result.receipt.decision)) {
    return { reason: "Human decision already used. Obtain new authorization and review before retry." };
  }
  return result;
}
