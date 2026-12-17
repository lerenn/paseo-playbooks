import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { GateSchema, RunSchema, type Playbook, type Run } from "../shared/types";
import * as engine from "./engine";
import * as git from "./git";
import { loadPlaybooks } from "./loader";
import { bindReviewAuthority, digest, materialHash } from "./review-authority";
import { Runtime } from "./runtime";
import { RunStore } from "./store";

let dir: string;
let book: Playbook;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "review-"));
  const root = path.join(dir, ".paseo/plugins/playbooks");
  await mkdir(root, { recursive: true });
  await cp(path.resolve(__dirname, "../examples/.paseo/plugins/playbooks/roles"), path.join(root, "roles"), { recursive: true });
  const inputs = `{ ticket: "{{ playbook.inputs.ticket }}", plan: "{{ steps.propose.outputs.plan }}", verification_map: "{{ steps.propose.outputs.verification_map }}" }`;
  await writeFile(path.join(root, "test.yaml"), `
title: Reviewed work
inputs: { ticket: { type: string, required: true } }
steps:
  - id: propose
    role: { name: investigator }
    outputs: { plan: { type: string }, verification_map: { type: string } }
  - id: assess
    needs: [propose]
    role: { name: reviewer, completion: { auto: [approved] } }
    inputs: ${inputs}
    outcomes: [approved, revise, unsure]
    on:
      revise: { goto: propose, delay: 10s }
      unsure: { ask: "Decision?", choices: { return: { outcome: revise, comment: required } } }
  - id: build
    needs: [assess]
    role: { name: implementer }
    inputs: ${inputs}
    retries: 1
  - id: test
    needs: [build]
    role: { name: reviewer }
`);
  const entry = (await loadPlaybooks(dir)).entries.find(e => e.id === "test")!;
  expect(entry.errors).toEqual([]);
  book = entry.playbook!;
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const epoch = Date.now() - 600_000;
const at = (seconds: number) => new Date(epoch + seconds * 1000).toISOString();
const criteria = ["AC1", "AC2", "AC3", "AC4"];
const excluded = ["dev", "stg", "prd"];
const unverified = criteria.flatMap(criterion => excluded.map(environment =>
  ({ criterion, environment, status: "unverified", blocker: "hold-2" })));
const map = JSON.stringify(unverified);
const proposal = { plan: "Isolated checks only\n" + map, verification_map: map };
const gate = GateSchema.parse({
  id: "answer-1", kind: "ask", stepId: "propose", gotoTarget: "propose", status: "answered",
  requestedAt: at(1), decidedAt: at(3), decidedVia: "panel", decidedBy: "relay",
  message: "What scope?", comment: "isolated checks only",
});

function start(run: Run, step: string, t: number, agentId = step) {
  return engine.startAttempt(run, step, { agentId, brief: "", now: at(t), readonlySnapshot: step === "assess" ? "a".repeat(40) + "\n" : null });
}
function finish(run: Run, step: string, t: number, outcome: string, outputs = {}) {
  const agent = run.steps[step]!.attempts.at(-1)!.agentId;
  const report = { outcome, outputs, summary: outcome === "revise" ? "missing evidence" : "done" };
  engine.recordReport(run, agent, report, at(t));
  engine.endTurn(run, agent, { turnEnd: "completed", lastMessage: null, now: at(t) });
  return engine.completeStep(run, step, { ...report, now: at(t) });
}
function propose(run: Run, t: number) {
  start(run, "propose", t);
  finish(run, "propose", t + 1, "success", proposal);
}
function fixture() {
  const run = engine.newRun({
    id: "run_example", playbook: structuredClone(book), workspaceId: "ws", workspaceDir: dir,
    projectId: "project", branch: "sample", managerAgentId: "manager", inputs: { ticket: "TASK-1" }, now: at(0),
  });
  run.gates.push(structuredClone(gate));
  propose(run, 4);
  const scope = {
    project: "project", run: "run_example", ticket: "TASK-1", review: "assess", implementation: "build",
    revision: "a".repeat(40), limits: "isolated checks only", criteria, excluded, blocker: "hold-2",
    material: materialHash(run, engine.stepDef(run, "assess"), engine.stepDef(run, "build"), engine.stepInputs),
  };
  const original = { id: "event-1", actor: "user", at: at(2), expires: at(86400), revoked: false,
    action: "authorize", gate: gate.id, scope };
  const proof = {
    original: structuredClone(original), current: structuredClone(scope), authorizedHumans: ["user"],
    independentReviewers: ["reviewer-1", "reviewer-2", "reviewer-3"],
    link: { event: original.id, actor: "user", at: at(2), gate: gate.id, transcript: digest(run.gates) },
    hold: { id: "hold-2", blocks: "TASK-1", active: true, criteria, environments: excluded },
    unverified: structuredClone(unverified), resolutions: [] as (Omit<typeof original, "gate"> & { rejection: string })[],
  };
  bindReviewAuthority(run, () => proof);
  return { run, proof };
}
type Fixture = ReturnType<typeof fixture>;
function approve(run: Run, t = 6, reviewer = "reviewer-1") {
  start(run, "assess", t, reviewer);
  return finish(run, "assess", t + 1, "approved");
}
function denied(run: Run) {
  expect(run.steps.build!.status).toBe("pending");
  expect(engine.readySteps(run)).not.toContain("build");
  expect(engine.autoStarts(run, "build")).toBe(false);
  expect(run.steps.build!.summary).toBeTruthy();
  // Even an obsolete ready bit cannot authorize start.
  run.steps.build!.status = "ready";
  expect(() => start(run, "build", 80)).toThrow();
  expect(run.steps.build!.attempts).toHaveLength(0);
  engine.refreshReady(run, at(81));
  expect(run.steps.build!.status).toBe("pending");
}

it("allows a bound decision once, preserving both unverified maps and the following checks", () => {
  const { run } = fixture();
  approve(run);
  expect(engine.readySteps(run)).toEqual(["build"]);
  const { attempt } = start(run, "build", 8);
  expect(attempt.inputs.plan!.value).toBe(proposal.plan);
  expect(JSON.parse(attempt.inputs.verification_map!.value)).toEqual(unverified);
  expect(unverified).toHaveLength(12);
  finish(run, "build", 9, "success");
  expect(engine.readySteps(run)).toEqual(["test"]);
});

it("leaves unrelated review flows alone", () => {
  const { run } = fixture();
  delete engine.stepDef(run, "assess").inputs.verification_map;
  delete engine.stepDef(run, "build").inputs.verification_map;
  bindReviewAuthority(run);
  approve(run);
  expect(engine.readySteps(run)).toEqual(["build"]);
  start(run, "build", 8);
});

const cases: Record<string, (f: Fixture) => void> = {
  missing: ({ run }) => { run.gates = []; },
  placeholder: ({ run }) => { bindReviewAuthority(run); },
  gate: ({ run }) => { run.gates[0]!.id = "other"; },
  actor: ({ run }) => { run.gates[0]!.decidedBy = "other"; },
  timestamp: ({ run }) => { run.gates[0]!.decidedAt = at(4); },
  role: ({ run }) => { run.gates[0]!.decidedVia = "role"; },
  run: ({ run }) => { run.id = "run_other"; },
  scope: ({ run }) => { run.gates[0]!.message = "different scope"; },
  revoked: ({ run }) => { run.gates.push({ ...gate, id: "withdraw", comment: "revoked" }); },
  feedback: ({ run }) => { run.steps.propose!.feedback = gate.comment; bindReviewAuthority(run); },
  copied: ({ run }) => { run.steps.propose!.outputs.plan = gate.comment + map; },
  conflict: ({ run }) => { run.steps.propose!.outputs.plan = "different ticket and gate\n" + map; },
  mismatch: ({ run }) => { run.steps.propose!.outputs.verification_map = JSON.stringify(unverified.slice(1)); },
  omitted: ({ run }) => {
    const shorter = JSON.stringify(unverified.slice(1));
    run.steps.propose!.outputs = { plan: shorter, verification_map: shorter };
  },
  canceled: ({ proof }) => { proof.hold.active = false; },
  noProof: ({ run }) => { run.steps.propose!.outputs = { plan: "no source", verification_map: "omitted" }; },
};
it.each(Object.keys(cases))("blocks incorrect approval before and after restart — %s", name => {
  const f = fixture();
  cases[name]!(f);
  approve(f.run);
  denied(f.run);
  engine.failRun(f.run, "stopped", at(82));
  const loaded = RunSchema.parse(JSON.parse(JSON.stringify(f.run)));
  if (!["placeholder", "feedback"].includes(name)) bindReviewAuthority(loaded, () => f.proof);
  engine.restartRun(loaded, "build", { comment: null, by: null, now: at(83) });
  denied(loaded);
});

const drift: Record<string, (f: Fixture) => void> = {
  "unknown authority": ({ run }) => bindReviewAuthority(run, () => { throw Error("offline"); }),
  "revoked original": ({ proof }) => { proof.original.revoked = true; },
  "unauthorized actor": ({ proof }) => { proof.authorizedHumans = ["other"]; },
  "wrong original event": ({ proof }) => { proof.original.id = "different"; },
  "wrong time": ({ proof }) => { proof.original.at = at(1); },
  "expired event": ({ proof }) => { proof.original.expires = at(7); },
  "different checkout": ({ run }) => { run.steps.assess!.attempts[0]!.readonlySnapshot = "b".repeat(40) + "\n"; },
  "wrong revision": ({ proof }) => { proof.current.revision = "b".repeat(40); },
  "altered criteria": ({ proof }) => { proof.original.scope.criteria.pop(); },
  "different limits": ({ proof }) => { proof.current.limits = "more"; },
  "missing hold link": ({ proof }) => { proof.hold.blocks = "other"; },
  "wrong environments": ({ proof }) => { proof.hold.environments = ["dev"]; },
  "omitted row": ({ proof }) => { proof.unverified.pop(); },
  "verified row": ({ proof }) => { proof.unverified[0]!.status = "verified"; },
  "ambiguous gate": ({ run }) => { run.gates.push(gate); },
  "new gate": ({ run }) => { run.gates.push({ ...gate, id: "second", status: "pending" }); },
  "withdrawn reviewer": ({ proof }) => { proof.independentReviewers = ["other"]; },
  "different plan": ({ run }) => { run.steps.propose!.outputs.plan = "new\n" + map; },
};
it.each(Object.keys(drift))("revalidates before starting — %s", name => {
  const f = fixture();
  approve(f.run);
  expect(engine.readySteps(f.run)).toEqual(["build"]);
  drift[name]!(f);
  expect(() => start(f.run, "build", 8)).toThrow();
  expect(engine.readySteps(f.run)).toEqual([]);
  engine.recheckReviews(f.run, at(9));
  denied(f.run);
});

function reject(run: Run) {
  start(run, "assess", 6, "reviewer-1");
  finish(run, "assess", 7, "revise");
  expect(run.steps.build!.status).toBe("pending");
  engine.releaseDelayed(run, at(17));
  propose(run, 18);
  return run.steps.assess!.attempts[0]!.rejection!;
}
function resolve({ proof }: Fixture, key: string, t = 20) {
  const { gate: _, ...original } = proof.original;
  const resolution = { ...original, action: "resolve", rejection: key, id: "event-2", at: at(t) };
  proof.resolutions.push(resolution);
}

it("keeps the rejection after retry, re-entry and disk reload until resolution AND fresh review", async () => {
  const f = fixture();
  const rejection = reject(f.run);
  expect(rejection.reason).toBe("missing evidence");
  const runs = path.join(dir, "runs");
  const store = new RunStore(runs, { reviewAuthority: () => f.proof });
  await store.init();
  await store.create(f.run);
  await store.close();
  const next = new RunStore(runs, { reviewAuthority: () => f.proof });
  await next.init();
  expect(next.get(f.run.id)!.steps.assess!.attempts[0]!.rejection).toEqual(rejection);
  await next.mutate(f.run.id, run => approve(run, 21, "reviewer-2"));
  expect(next.get(f.run.id)!.steps.build!.status).toBe("pending");
  resolve(f, rejection.key, 23);
  await next.mutate(f.run.id, run => engine.refreshReady(run, at(24)));
  expect(next.get(f.run.id)!.steps.build!.status).toBe("pending");
  await next.mutate(f.run.id, run => {
    engine.failRun(run, "restart review", at(25));
    engine.restartRun(run, "assess", { comment: null, by: null, now: at(26) });
    approve(run, 27, "reviewer-3");
  });
  const loaded = next.get(f.run.id)!;
  expect(engine.readySteps(loaded)).toEqual(["build"]);
  expect(loaded.steps.assess!.attempts[0]!.rejection).toEqual(rejection);
  await next.close();
});

it("does not accept an unrelated resolution, even with a new approval", () => {
  const f = fixture();
  reject(f.run);
  resolve(f, digest("other"));
  approve(f.run, 21, "reviewer-2");
  denied(f.run);
});

it("keeps a reported rejection when a manager overrides its outcome", () => {
  const { run } = fixture();
  start(run, "assess", 6, "reviewer-1");
  engine.recordReport(run, "reviewer-1", { outcome: "revise", outputs: {}, summary: "first" }, at(7));
  finish(run, "assess", 8, "approved");
  expect(run.steps.assess!.attempts[0]!.rejection?.reason).toBe("first");
  denied(run);
});

it("cannot replay an already consumed decision on retry or restart", () => {
  const { run, proof } = fixture();
  approve(run);
  start(run, "build", 8);
  finish(run, "build", 9, "failure");
  expect(run.steps.build!.status).toBe("pending");
  engine.failRun(run, "stop", at(10));
  const loaded = RunSchema.parse(JSON.parse(JSON.stringify(run)));
  bindReviewAuthority(loaded, () => proof);
  engine.restartRun(loaded, "build", { comment: null, by: null, now: at(11) });
  expect(loaded.steps.build!.status).toBe("pending");
  expect(loaded.steps.build!.attempts).toHaveLength(1);
});

it("rechecks ready records on load and runtime starts before accessing any worker API", async () => {
  const { run, proof } = fixture();
  approve(run);
  const runs = path.join(dir, "runtime");
  const store = new RunStore(runs, { reviewAuthority: () => proof });
  await store.init();
  await store.create(run);
  const runtime = new Runtime(store);
  proof.original.revoked = true;
  await expect(runtime.startStep("manager", run.id, "build", "")).rejects.toThrow(/revoked/);
  expect(store.get(run.id)!.steps.build!.attempts).toHaveLength(0);
  await runtime.dispose();
  const noHost = new RunStore(runs);
  await noHost.init();
  expect(noHost.get(run.id)!.steps.build!.status).toBe("pending");
  await noHost.close();
});

it("reports the blocker before automatic completion and preserves a valid trial", () => {
  const { run, proof } = fixture();
  start(run, "assess", 6, "reviewer-1");
  const report = { outcome: "approved", outputs: {}, summary: "ok", now: at(7) };
  engine.recordReport(run, "reviewer-1", report, at(7));
  engine.endTurn(run, "reviewer-1", { turnEnd: "completed", lastMessage: null, now: at(7) });
  expect(engine.autoCompleteBlocker(run, "assess", report)).toBeNull();
  proof.original.revoked = true;
  expect(engine.autoCompleteBlocker(run, "assess", report)).toMatch(/revoked/);
  expect(run.steps.assess!.status).toBe("reported");
  expect(run.steps.build!.status).toBe("pending");
});

it("blocks a revoked continuation, including model changes and daemon recovery", async () => {
  const { run, proof } = fixture();
  approve(run);
  start(run, "build", 8);
  const store = new RunStore(path.join(dir, "continuation"), { reviewAuthority: () => proof });
  await store.init();
  await store.create(run);
  const runtime = new Runtime(store);
  proof.original.revoked = true;
  await expect(runtime.nudgeStep(run.id, "build", "continue")).rejects.toThrow(/revoked/);
  expect(() => engine.moveAttempt(run, "build", { agentId: "new", target: "x", now: at(9) })).toThrow(/revoked/);
  expect(() => engine.requireReview(run, "build", at(10), true)).toThrow(/revoked/);
  await runtime.dispose();
});

it("a revise choice has a durable reason and can be resolved before a new review", () => {
  const f = fixture();
  const { run, proof } = f;
  start(run, "assess", 6, "reviewer-1");
  finish(run, "assess", 7, "unsure");
  engine.decideGate(run, run.gates.at(-1)!.id, {
    decision: "return", comment: "wrong scope", by: "relay", via: "panel", now: at(8),
  });
  const rejection = run.steps.assess!.attempts[0]!.rejection!;
  expect(rejection.reason).toBe("wrong scope");
  engine.releaseDelayed(run, at(18));
  propose(run, 19);
  proof.link.transcript = digest(run.gates);
  resolve(f, rejection.key, 21);
  approve(run, 22, "reviewer-2");
  expect(engine.readySteps(run)).toEqual(["build"]);
});

it("refuses extra instructions through a nudge or a model switch", async () => {
  const { run, proof } = fixture();
  approve(run);
  start(run, "build", 8);
  const store = new RunStore(path.join(dir, "nudge"), { reviewAuthority: () => proof });
  await store.init();
  await store.create(run);
  const runtime = new Runtime(store);
  try {
    await expect(runtime.nudgeStep(run.id, "build", "more work")).rejects.toThrow(/Unreviewed/);
    await expect(runtime.nudgeStep(run.id, "build", "more work", true, { target: "other" })).rejects.toThrow(/Unreviewed/);
  } finally {
    await runtime.dispose();
  }
});

it.each(["clean", "dirty", "revoked"])("rechecks after worker creation before dispatch — %s", async change => {
  const { run, proof } = fixture();
  approve(run);
  const store = new RunStore(path.join(dir, change), { reviewAuthority: () => proof });
  await store.init();
  await store.create(run);
  const runtime = new Runtime(store, { autoStartAgents: false });
  const workspace = { id: "ws", workspaceDirectory: dir, projectId: run.projectId };
  const send = vi.fn(async () => {});
  const ref = (id: string) => ({
    id, send: id === "worker" ? send : async () => {},
    refresh: async () => ({ agent: { id, status: "idle", provider: "claude" } }),
    reload: async () => {}, archive: async () => {}, timeline: { refetch: async () => ({ entries: [] }) },
  });
  const snapshot = vi.spyOn(git, "checkoutSnapshot").mockResolvedValue(proof.current.revision + "\n");
  const create = vi.fn(async () => {
    if (change === "dirty") snapshot.mockResolvedValue(proof.current.revision + "\n M file");
    if (change === "revoked") proof.original.revoked = true;
    return ref("worker");
  });
  try {
    await runtime.attach({
      agents: { ref, list: async () => ({ entries: [], pageInfo: {} }) },
      workspaces: {
        ref: () => ({ refresh: async () => workspace, agents: { create } }),
        list: async () => ({ entries: [workspace], pageInfo: {} }),
      },
    } as never);
    const dispatch = runtime.startStep("manager", run.id, "build", "");
    if (change === "clean") {
      await dispatch;
      expect(send).toHaveBeenCalledOnce();
    } else {
      await expect(dispatch).rejects.toThrow(/changed|revoked/);
      expect(send).not.toHaveBeenCalled();
      expect(store.get(run.id)!.steps.build!.status).toBe("pending");
    }
    expect(create).toHaveBeenCalledOnce();
  } finally {
    snapshot.mockRestore();
    await runtime.dispose();
  }
});

it.each(["restart", "failover"])("refuses a changed checkout before continuation — %s", async mode => {
  const { run, proof } = fixture();
  approve(run);
  const { attempt } = start(run, "build", 8);
  attempt.target = "previous/provider";
  const store = new RunStore(path.join(dir, mode), { reviewAuthority: () => proof });
  await store.init();
  await store.create(run);
  const runtime = new Runtime(store, { autoStartAgents: false });
  const workerSend = vi.fn(async () => {});
  const ref = (id: string) => ({
    id, send: id === "manager" ? async () => {} : workerSend,
    refresh: async () => ({ agent: { id, status: mode === "restart" ? "idle" : "running", provider: "claude" } }),
    archive: async () => {}, reload: async () => {},
    timeline: { refetch: async () => ({ entries: [{ item: { type: "error", message: "rate limit exceeded" } }] }) },
  });
  const snapshot = vi.spyOn(git, "checkoutSnapshot").mockResolvedValue("b".repeat(40) + "\n");
  const create = vi.fn(async () => ref("replacement"));
  try {
    await runtime.attach({
      agents: { ref, list: async () => ({ entries: [], pageInfo: {} }) },
      workspaces: { ref: () => ({ agents: { create } }) },
    } as never);
    if (mode === "failover") {
      await runtime.onTurnEnded("build", "failed");
      expect(create).toHaveBeenCalledOnce();
    }
    expect(snapshot).toHaveBeenCalled();
    expect(workerSend).not.toHaveBeenCalled();
    expect(store.get(run.id)!.steps.build!.status).not.toBe("running");
  } finally {
    snapshot.mockRestore();
    await runtime.dispose();
  }
});

it("fences an earlier review snapshot and preserves the latest rejection and receipts on compatible recovery", async () => {
  const { run } = fixture();
  reject(run);
  approve(run, 21, "reviewer-2");
  const original = structuredClone(run.steps.assess!.attempts);
  expect(original[0]!.rejection).toBeDefined();
  expect(original[0]!.reviewReceipt).toBeDefined();
  const runs = path.join(dir, "earlier");
  await mkdir(runs);
  const file = path.join(runs, run.id + ".json");
  const body = JSON.stringify(run);
  await writeFile(file, body);
  const recovery = new RunStore(runs);
  await recovery.init();
  const snapshot = path.join(file, "snapshot.v1");
  expect(await readFile(path.join(file, "previous"), "utf8")).toBe(body);
  const stale = new RunStore(runs);
  await stale.init();
  const old = file + ".legacy";
  await writeFile(old, "{}");
  await expect(rename(old, file)).rejects.toThrow();
  await expect(recovery.mutate(run.id, r => { delete r.steps.assess!.attempts[0]!.reviewReceipt; })).rejects.toThrow(/review evidence/);
  await expect(recovery.mutate(run.id, r => { r.steps.assess!.attempts[0]!.rejection!.reason = "changed"; })).rejects.toThrow(/review evidence/);
  await expect(recovery.mutate(run.id, r => { r.steps.assess!.attempts = []; })).rejects.toThrow(/review evidence/);
  await recovery.mutate(run.id, r => { r.name = "latest"; });
  const committed = await readFile(snapshot);
  await expect(stale.mutate(run.id, r => { r.name = "stale"; })).rejects.toThrow(/Stale/);
  expect(stale.get(run.id)).toBeUndefined();
  await stale.close();
  await recovery.close();
  await expect(recovery.mutate(run.id, r => { r.name = "late"; })).rejects.toThrow(/closed/);

  await mkdir(path.join(file, "writing"));
  await writeFile(path.join(file, "writing", "next"), "incomplete");
  const interrupted = new RunStore(runs);
  await interrupted.init();
  expect(interrupted.list()).toEqual([]);
  await interrupted.close();
  const clean = path.join(dir, "compatible");
  await mkdir(path.join(clean, run.id + ".json"), { recursive: true });
  await cp(snapshot, path.join(clean, run.id + ".json", "snapshot.v1"));
  const next = new RunStore(clean);
  await next.init();
  const saved = next.get(run.id)!;
  expect(saved.name).toBe("latest");
  expect(saved.steps.assess!.attempts).toEqual(original);
  expect(saved.gates).toEqual(run.gates);
  expect(saved.steps.build!.status).toBe("pending");
  expect(engine.readySteps(saved)).toEqual([]);
  await next.mutate(run.id, r => r.inbox.push("safe"));
  expect(await readFile(snapshot)).toEqual(committed);
  await next.close();
});

it.each(["key", "receipt", "missing step", "extra field"])("quarantines damaged %s before repair and retains the source", async kind => {
  const { run } = fixture();
  reject(run);
  const attempt = run.steps.assess!.attempts[0]!;
  if (kind === "key") attempt.rejection!.key = "0".repeat(64);
  if (kind === "receipt") attempt.reviewReceipt!.attempt++;
  if (kind === "missing step") delete run.steps.build;
  if (kind === "extra field") Object.assign(attempt.reviewReceipt!, { unsupported: true });
  const runs = path.join(dir, "damaged-" + kind);
  await mkdir(runs);
  const body = JSON.stringify(run);
  const file = path.join(runs, run.id + ".json");
  await writeFile(file, body);
  const store = new RunStore(runs);
  await store.init();
  expect(store.list()).toEqual([]);
  await expect(store.mutate(run.id, r => { r.name = "overwrite"; })).rejects.toThrow(/unknown run/);
  expect((await readFile(path.join(file, "snapshot.v1"), "utf8")).slice(65)).toEqual(body);
  await store.close();
});
