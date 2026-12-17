import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scriptAttemptId, type Run } from "../shared/types";
import * as engine from "./engine";
import { loadPlaybooks } from "./loader";
import { enablePlanningOnly, guardDecider, validatePlanningOnly } from "./planning-only";
import { Runtime } from "./runtime";
import { RunStore } from "./store";
import { managerTools, runCompact, runFull } from "./tools";

const now = "2026-01-01T00:00:00.000Z";
const sha = "a".repeat(40);
const dirs: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(runtimes.splice(0).map(runtime => runtime.dispose()));
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

// Reduced expanded-PR topology. Scripts are tripwires, never real PR operations.
const pr = `
steps:
  - id: investigate
    role: { name: investigator, completion: { auto: [fix_needed, existing_pr] } }
    outputs: { plan: {}, existing_pr_urls: {}, existing_pr_heads: {} }
    outcomes: [fix_needed, existing_pr, manual, needs_input, failure]
    on:
      existing_pr: complete
      manual: { end: stopped }
      needs_input: { ask: "Clarify the plan", choices: { answered: { comment: required } }, decider: { by: role, role: advisor } }
  - id: adopt_check
    needs: [investigate]
    script: { run: adopt-check.sh, poll: 1m }
    outputs: { adopted: {}, pr_urls: {} }
    outcomes: [adopt, review, failure]
    on: { adopt: complete, review: complete }
  - id: plan_review
    role: { name: advisor, completion: { auto: [approved] } }
    needs: [adopt_check]
    when: { steps.adopt_check.outputs.adopted: "false" }
    inputs: { plan: "{{ steps.investigate.outputs.plan }}" }
    outcomes: [approved, revise, rejected]
    on:
      revise: { goto: investigate, delay: 10s }
      rejected: fail
  - id: implement
    role: { name: worker }
    needs: [plan_review]
    when: { steps.adopt_check.outputs.adopted: "false" }
  - id: babysit
    playbook: { name: watch }
    needs: [implement]
    when: { steps.adopt_check.outputs.adopted: "false" }
  - id: babysit_adopted
    playbook: { name: watch }
    needs: [adopt_check, babysit]
    when: { steps.adopt_check.outputs.adopted: "true" }
`;
const wrapper = `
steps:
  - id: selftest
    script: { run: gh-selftest.sh }
    outcomes: [ok, failure]
  - id: dedupe
    script: { run: dedupe-run.sh }
    needs: [selftest]
    outcomes: [clear, failure]
  - id: pr
    needs: [dedupe]
    playbook: { name: pr }
    on: { stopped: end }
  - id: merge
    role: { name: worker }
    needs: [pr]
after:
  - id: retro
    playbook: { name: watch }
    trigger: auto
    auto: { on_canceled: true }
`;

async function fixture(nested = true) {
  const dir = await mkdtemp(path.join(tmpdir(), "planning-"));
  dirs.push(dir);
  const root = path.join(dir, ".paseo/playbooks");
  await mkdir(path.join(root, "scripts"), { recursive: true });
  for (const script of ["adopt-check.sh", "gh-selftest.sh", "dedupe-run.sh"]) {
    await writeFile(path.join(root, "scripts", script), "#!/bin/sh\ntouch forbidden\nexit 1\n", { mode: 0o755 });
  }
  for (const role of ["worker", "advisor", "investigator"]) {
    const folder = path.join(root, "roles", role);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "role.yaml"), `title: ${role}\nreadonly: ${role !== "worker"}\nagent: { provider: claude, model: test }\n`);
    await writeFile(path.join(folder, "instructions.md"), "Use synthetic data.");
  }
  await writeFile(path.join(root, "watch.yaml"), "steps:\n  - id: fix\n    role: { name: worker }\n");
  await writeFile(path.join(root, "pr.yaml"), "outcomes: [ready, stopped]\n" + pr);
  await writeFile(path.join(root, "outer.yaml"), wrapper);
  const entry = (await loadPlaybooks(dir)).entries.find(e => e.id === (nested ? "outer" : "pr"))!;
  expect(entry.errors).toEqual([]);
  const run = engine.newRun({
    id: "run_sample", playbook: entry.playbook!, workspaceId: "ws", workspaceDir: dir, projectId: "project",
    branch: null, managerAgentId: "owner", inputs: {}, now,
    definition: { source: "origin", sha, ref: "origin/main", note: null, warning: null },
  });
  if (nested) {
    finish(run, "selftest", "ok");
    finish(run, "dedupe", "clear");
  }
  return run;
}

function start(run: Run, id: string) {
  const n = run.steps[id]!.attempts.length + 1;
  const agentId = engine.stepDef(run, id).kind === "script" ? scriptAttemptId(run.id, id, n) : id + n;
  engine.startAttempt(run, id, { agentId, brief: "", now, readonlySnapshot: "clean" });
  return agentId;
}

const plan = { plan: "A plan", existing_pr_urls: "none", existing_pr_heads: "none" };
function finish(run: Run, id: string, outcome: string, outputs: Record<string, string> = {}) {
  const agentId = start(run, id);
  engine.recordReport(run, agentId, { outcome, summary: outcome, outputs }, now);
  engine.endTurn(run, agentId, { turnEnd: "completed", lastMessage: null, now });
  return engine.completeStep(run, id, { outcome, now });
}
const restrict = (run: Run) => enablePlanningOnly(run, "owner", run.seq, sha, "Draft only", now);
const inv = "pr.investigate";
const review = "pr.plan_review";
const check = "pr.adopt_check";

function held(run: Run) {
  validatePlanningOnly(run);
  expect(run.planningOnly?.held).toMatch(/separate authority/);
  expect(run.status).toBe("running");
  expect(run.outputs).toBeNull();
  expect([...engine.readySteps(run), ...engine.readyScripts(run), ...engine.readyFanouts(run), ...engine.readyHandoffs(run)]).toEqual([]);
  expect(run.history.slice(run.planningOnly!.seq).filter(e => e.type === "step_started" &&
    e.stepId !== run.planningOnly!.investigation && e.stepId !== run.planningOnly!.review)).toEqual([]);
}

describe("planning only", () => {
  it.each(["approved", "rejected"])("stops a plan after %s without running adoption or delivery", async outcome => {
    const run = await fixture();
    restrict(run);
    finish(run, inv, "fix_needed", plan);
    expect(engine.readySteps(run)).toEqual([review]);
    expect(engine.stepInputs(run, engine.stepDef(run, review)).plan!.value).toBe(plan.plan);
    finish(run, review, outcome);
    held(run);
    expect(run.steps[check]!.attempts).toEqual([]);
  });
  it("holds existing PRs before the automatic script and both nested babysitters", async () => {
    const run = await fixture();
    restrict(run);
    finish(run, inv, "existing_pr", { ...plan, existing_pr_urls: "sample", existing_pr_heads: "sample" });
    held(run);
    for (const id of [check, "pr.babysit_adopted.fix", "pr.babysit.fix", "pr.implement", "merge"]) {
      expect(() => start(run, id)).toThrow(/Planning only/);
    }
  });
});

async function setup(run: Run) {
  const store = new RunStore(path.join(run.workspaceDir, "runs"));
  await store.init();
  await store.create(run);
  const runtime = new Runtime(store);
  runtimes.push(runtime);
  return { store, runtime };
}

const later = "2026-01-01T00:01:00.000Z";
const activate = (runtime: Runtime, run: Run) => runtime.restrictToPlanning("owner", run.id, run.seq, sha, "Draft only");

describe("planning control and persistence", () => {
  it("restricts the existing gate through the manager tool, preserving its decision history and pinned plan", async () => {
    const run = await fixture();
    finish(run, inv, "fix_needed", plan);
    finish(run, check, "review", { adopted: "false", pr_urls: "none" });
    finish(run, review, "revise");
    engine.releaseDelayed(run, later);
    finish(run, inv, "needs_input");
    engine.decideGate(run, run.gates[0]!.id, { decision: "answered", comment: "clarified", by: null, via: "panel", now });
    finish(run, inv, "needs_input");
    expect(run.gates).toHaveLength(2);
    engine.escalateGate(run, run.gates[1]!.id, "Human decision required", now);
    const { store, runtime } = await setup(run);
    const tool = managerTools(runtime).find(tool => tool.name === "restrict_to_planning")!;
    const args = { runId: run.id, expectedSha: sha, expectedSeq: run.seq, reason: "Draft only" };
    expect(() => tool.input.parse(args)).toThrow();
    const call = (id: string) => tool.execute(tool.input.parse({ ...args, confirmPlanningOnly: true }), { agent: { id } } as never);
    expect((await call("outsider")).isError).toBe(true);
    expect((await call("owner")).isError).not.toBe(true);
    const current = store.get(run.id)!;
    expect(current).toMatchObject({ playbook: run.playbook, steps: run.steps, gates: run.gates,
      definition: run.definition, managerAgentId: "owner", planningOnly: { actor: "owner", sha, held: null } });
    const inconsistent = structuredClone(current);
    inconsistent.steps[inv]!.status = "ready";
    expect(() => start(inconsistent, inv)).toThrow(/inconsistent planning gate/);
    expect(current.history.slice(0, -1)).toEqual(run.history);
    expect(current.history.at(-1)?.detail).toContain("Draft only");
    await store.close();
    const recovered = new RunStore(store.dir);
    await recovered.init();
    await recovered.mutate(run.id, live => {
      engine.decideGate(live, live.gates.at(-1)!.id, { decision: "answered", comment: "revise", by: null, via: "panel", now });
      finish(live, inv, "fix_needed", plan);
      finish(live, review, "approved");
    });
    const after = recovered.get(run.id)!;
    held(after);
    expect(runCompact(after).planningOnly?.held).toBeTruthy();
    expect(runFull(after).planningOnly?.held).toBeTruthy();
    expect(after.steps[check]!.attempts).toHaveLength(1);
    await recovered.close();
  });

  it("revises with delay, retries and rejects duplicate or conflicting reports", async () => {
    const run = await fixture(false);
    restrict(run);
    finish(run, "investigate", "fix_needed", plan);
    finish(run, "plan_review", "revise");
    expect(engine.readySteps(run)).toEqual([]);
    engine.releaseDelayed(run, later);
    const id = start(run, "investigate");
    engine.recordReport(run, id, { outcome: "existing_pr", summary: "found", outputs: plan }, now);
    expect(() => engine.recordReport(run, id, { outcome: "fix_needed", summary: "", outputs: plan }, now)).toThrow(/duplicate/);
    engine.endTurn(run, id, { turnEnd: "completed", lastMessage: null, now });
    expect(() => engine.completeStep(run, "investigate", { outcome: "fix_needed", now })).toThrow(/matching/);
    engine.completeStep(run, "investigate", { outcome: "existing_pr", now });
    held(run);
  });

  it("keeps the restriction through cancellation and restart and refuses later restarts", async () => {
    const run = await fixture();
    restrict(run);
    finish(run, inv, "fix_needed", plan);
    finish(run, review, "approved");
    engine.cancelRun(run, "canceled", now);
    expect(run.after.retro!.status).not.toBe("running");
    expect(() => engine.restartRun(run, "pr.implement", { by: "owner", comment: null, now })).toThrow(/Planning only/);
    expect(() => engine.restartRun(run, check, { by: "owner", comment: null, now })).toThrow(/Planning only/);
    engine.restartRun(run, inv, { by: "owner", comment: null, now });
    expect(engine.readySteps(run)).toEqual([inv]);
    finish(run, inv, "manual", plan);
    held(run);
  });

  it("refuses ambiguous pins, history gaps, prior adoption, in-flight work and overtaken ownership", async () => {
    const run = await fixture();
    expect(() => enablePlanningOnly(run, "owner", run.seq - 1, sha, "r", now)).toThrow(/changed/);
    expect(() => enablePlanningOnly(run, "owner", run.seq, "b".repeat(40), "r", now)).toThrow(/pinned/);
    expect(() => restrict({ ...run, history: run.history.slice(1) })).toThrow(/history/);
    expect(() => restrict({ ...run, definition: null })).toThrow(/pinned/);
    const other = structuredClone(run);
    other.playbook.steps.push({ ...engine.stepDef(other, inv), id: "other.investigate" });
    expect(() => restrict(other)).toThrow(/ambiguous/);
    const busy = structuredClone(run);
    start(busy, inv);
    expect(() => restrict(busy)).toThrow(/quiescent/);
    const prior = structuredClone(run);
    finish(prior, inv, "existing_pr", plan);
    finish(prior, check, "adopt", { adopted: "true", pr_urls: "sample" });
    engine.cancelRun(prior, "stop", now);
    engine.restartRun(prior, inv, { by: null, comment: null, now });
    expect(() => restrict(prior)).toThrow(/non-adoption|already started/);
    const { store, runtime } = await setup(run);
    const transfer = store.mutate(run.id, current => { current.managerAgentId = "other"; });
    await expect(activate(runtime, run)).rejects.toThrow(/another manager|current manager/);
    await transfer;
    expect(store.get(run.id)!.planningOnly).toBeUndefined();
  });

  it("serializes concurrent activation and step creation in both orders", async () => {
    const run = await fixture();
    const { store, runtime } = await setup(run);
    const pending = activate(runtime, run);
    await expect(runtime.startStep("owner", run.id, inv, "")).rejects.toThrow(/activation/);
    await pending;
    await expect(runtime.startStep("owner", run.id, "pr.implement", "")).rejects.toThrow(/Planning only/);
    await expect(runtime.refreshScripts(run.id, "reason", "owner")).rejects.toThrow(/pinned/);
    await expect(store.mutate(run.id, current => { delete current.planningOnly; })).rejects.toThrow(/clear/);

    const other = await fixture();
    const second = await setup(other);
    const hooks = second.runtime as unknown as { lookupWorkspace(): Promise<null>; rateCheck(): Promise<null>; startStepNow(): Promise<never> };
    vi.spyOn(hooks, "lookupWorkspace").mockResolvedValue(null);
    vi.spyOn(hooks, "rateCheck").mockResolvedValue(null);
    vi.spyOn(hooks, "startStepNow").mockRejectedValue(new Error("synthetic start"));
    const starting = second.runtime.startStep("owner", other.id, inv, "");
    await expect(activate(second.runtime, other)).rejects.toThrow(/in progress/);
    await expect(starting).rejects.toThrow(/synthetic start/);
    expect(second.store.get(other.id)!.planningOnly).toBeUndefined();
  });

  it("does not claim activation if a queued completion wins or persistence closes", async () => {
    const run = await fixture();
    const { store, runtime } = await setup(run);
    const advance = store.mutate(run.id, live => {
      finish(live, inv, "existing_pr", plan);
      start(live, check);
    });
    await expect(activate(runtime, run)).rejects.toThrow(/changed/);
    await advance;
    expect(store.get(run.id)!.planningOnly).toBeUndefined();
    const other = await fixture();
    const second = await setup(other);
    await second.store.close();
    await expect(activate(second.runtime, other)).rejects.toThrow(/persistence/);
    expect(second.store.get(other.id)!.planningOnly).toBeUndefined();
  });

  it("quarantines snapshots with lost, rebound, malformed or contradictory restrictions before recovery", async () => {
    const run = await fixture();
    const { store, runtime } = await setup(run);
    await activate(runtime, run);
    const file = path.join(store.dir, run.id + ".json");
    const snapshot = await readFile(file, "utf8");
    await store.close();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const corruptions: Array<(r: Run) => void> = [
      r => { delete r.planningOnly; },
      r => { r.planningOnly!.actor = ""; },
      r => { r.id = "unrelated"; },
      r => { r.playbook.steps[0]!.kind = "agent"; },
      r => { r.history.pop(); },
      r => { delete r.steps[check]; },
      r => { r.steps[check]!.status = "ready"; },
    ];
    for (const corrupt of corruptions) {
      const bad: Run = JSON.parse(snapshot);
      corrupt(bad);
      await writeFile(file, JSON.stringify(bad));
      const recovered = new RunStore(store.dir);
      await recovered.init();
      expect(recovered.list()).toEqual([]);
      await recovered.close();
    }
    expect(log).toHaveBeenCalledTimes(corruptions.length);
  });
});

describe("unrestricted graph", () => {
  it.each(["adopt", "review"])("retains normal %s routing", async outcome => {
    const run = await fixture();
    const adopt = outcome === "adopt";
    finish(run, inv, adopt ? "existing_pr" : "fix_needed", plan);
    expect(engine.readyScripts(run)).toEqual([check]);
    finish(run, check, outcome, { adopted: String(adopt), pr_urls: adopt ? "sample" : "none" });
    if (!adopt) finish(run, review, "approved");
    expect(engine.readySteps(run)).toEqual([adopt ? "pr.babysit_adopted.fix" : "pr.implement"]);
  });
});

describe("automatic planning paths", () => {
  it.each(["existing_pr", "approved"])("stops automatic %s application, even on replay", async outcome => {
    const run = await fixture();
    restrict(run);
    const id = outcome === "approved" ? review : inv;
    if (id === review) finish(run, inv, "fix_needed", plan);
    const agentId = start(run, id);
    engine.recordReport(run, agentId, { outcome, summary: outcome, outputs: id === inv ? plan : {} }, now);
    engine.endTurn(run, agentId, { turnEnd: "completed", lastMessage: null, now });
    const { store, runtime } = await setup(run);
    const api = runtime as unknown as {
      autoCompleteReport(runId: string, id: string): Promise<boolean>;
      archiveStepAgent(): Promise<void>;
      startScripts(): Promise<void>;
      startReadyAgents(): Promise<void>;
      runCheck(): void;
    };
    vi.spyOn(api, "archiveStepAgent").mockResolvedValue(undefined);
    vi.spyOn(runtime, "deliver").mockResolvedValue(undefined);
    const script = vi.spyOn(api, "runCheck");
    const agent = vi.spyOn(runtime, "startStep");
    expect(await api.autoCompleteReport(run.id, id)).toBe(true);
    expect(await api.autoCompleteReport(run.id, id)).toBe(false);
    await api.startScripts();
    await api.startReadyAgents();
    expect(script).not.toHaveBeenCalled();
    expect(agent).not.toHaveBeenCalled();
    expect(store.get(run.id)!.inbox.join(" ")).toMatch(/Held/);
    held(store.get(run.id)!);
  });

  it("refuses a stale owner, missing checkout proof and unsupported automatic attempts", async () => {
    const run = await fixture();
    restrict(run);
    const attempt = { agentId: "agent", brief: "", now, readonlySnapshot: null };
    expect(() => engine.startAttempt(run, inv, attempt)).toThrow(/guarded agent/);
    expect(() => engine.startAttempt(run, inv, { ...attempt, agentId: "script:test", readonlySnapshot: "ok" })).toThrow(/guarded agent/);
    run.managerAgentId = "replacement";
    expect(engine.readySteps(run)).toEqual([]);
    expect(() => start(run, inv)).toThrow(/cannot dispatch/);
  });

  it("keeps a failed attempt retry inside planning and holds conflicting PR evidence", async () => {
    const run = await fixture();
    engine.stepDef(run, inv).retries = 1;
    restrict(run);
    const agentId = start(run, inv);
    engine.endTurn(run, agentId, { turnEnd: "failed", lastMessage: null, now });
    engine.completeStep(run, inv, { outcome: "failure", now });
    expect(engine.readySteps(run)).toEqual([inv]);
    finish(run, inv, "fix_needed", { ...plan, existing_pr_urls: "ambiguous" });
    held(run);
  });
});

describe("dispatch evidence", () => {
  it("rechecks the actual decider role, live gate and registered agent before sending", async () => {
    const run = await fixture();
    finish(run, inv, "needs_input");
    const gate = run.gates.at(-1)!;
    const original = structuredClone(gate);
    gate.decider = structuredClone(gate.decider);
    gate.decider.role = "worker";
    expect(() => restrict(run)).toThrow(/decider/);
    gate.decider.role = original.decider.role;
    restrict(run);
    guardDecider(run, original, null);
    gate.decider.role = "worker";
    expect(() => engine.startGateDecider(run, gate.id, "worker", now)).toThrow(/decider/);
    gate.decider.role = original.decider.role;
    engine.startGateDecider(run, gate.id, "advisor", now);
    guardDecider(run, original, "advisor");
    expect(() => guardDecider(run, original, "other")).toThrow(/decider/);
    engine.escalateGate(run, gate.id, "wait", now);
    expect(() => guardDecider(run, original, "advisor")).toThrow(/decider/);
  });

  it("verifies historical attempts again before recovery or dispatch", async () => {
    const run = await fixture();
    finish(run, inv, "fix_needed", plan);
    finish(run, check, "review", { adopted: "false", pr_urls: "none" });
    finish(run, review, "revise");
    engine.releaseDelayed(run, later);
    restrict(run);
    const lost = structuredClone(run);
    lost.steps[check]!.attempts.length = 0;
    expect(() => validatePlanningOnly(lost)).toThrow(/attempt proof/);
    run.steps[check]!.attempts[0]!.report!.outputs.adopted = "true";
    expect(() => validatePlanningOnly(run)).toThrow(/non-adoption/);
    expect(() => start(run, inv)).toThrow(/non-adoption/);
  });

  it("refuses a stale send to the same agent on a subsequent attempt", async () => {
    const run = await fixture();
    restrict(run);
    finish(run, inv, "fix_needed", plan);
    finish(run, review, "revise");
    engine.releaseDelayed(run, later);
    const agentId = run.steps[inv]!.attempts[0]!.agentId;
    engine.startAttempt(run, inv, { agentId, brief: "", now: later, readonlySnapshot: "clean", reportToken: "second" });
    const { runtime } = await setup(run);
    const api = runtime as unknown as { guardDispatch(runId: string, stepId: string, agentId: string, attempt: number): void };
    expect(() => api.guardDispatch(run.id, inv, agentId, 1)).toThrow(/stale dispatch/);
    expect(() => api.guardDispatch(run.id, inv, agentId, 2)).not.toThrow();
  });

  it("will not dispatch when only the activation receipt survives", async () => {
    const run = await fixture();
    restrict(run);
    delete run.planningOnly;
    expect(() => start(run, inv)).toThrow(/missing restriction/);
  });
});

describe("concurrent dispatch", () => {
  it("only sends the winning model replacement and archives the rejected agent", async () => {
    const run = await fixture();
    restrict(run);
    const original = start(run, inv);
    const { store, runtime } = await setup(run);
    const sent: string[] = [];
    const archived: string[] = [];
    let created = 0;
    const api = runtime as unknown as {
      api(): unknown;
      checkModel(): Promise<{ target: string }>;
      stepAgentConfig(): Promise<{ provider: string }>;
      archiveStepAgent(id: string): Promise<void>;
      armTimeout(): void;
    };
    vi.spyOn(api, "checkModel").mockResolvedValue({ target: "test/model" });
    vi.spyOn(api, "stepAgentConfig").mockResolvedValue({ provider: "test/model" });
    vi.spyOn(api, "archiveStepAgent").mockImplementation(async id => { archived.push(id); });
    vi.spyOn(api, "armTimeout").mockImplementation(() => undefined);
    const create = async () => {
      const id = "replacement-" + ++created;
      return { id, send: async () => { sent.push(id); } };
    };
    vi.spyOn(api, "api").mockReturnValue({ workspaces: { ref: () => ({ agents: { create } }) } });
    const results = await Promise.allSettled(["a", "b"].map(message =>
      runtime.nudgeStep(run.id, inv, message, false, { target: "test/model" })));
    expect(results.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(created).toBe(2);
    const winner = store.get(run.id)!.steps[inv]!.attempts.at(-1)!.agentId;
    expect(sent).toEqual([winner]);
    expect(archived.sort()).toEqual([original, winner === "replacement-1" ? "replacement-2" : "replacement-1"].sort());
  });

  it("deduplicates one gate without dropping a concurrent ordinary gate", async () => {
    const run = await fixture();
    const { runtime } = await setup(run);
    const api = runtime as unknown as {
      startDecider(runId: string, gate: string): Promise<void>;
      dispatchDecider(runId: string, gate: string): Promise<void>;
    };
    const dispatch = vi.spyOn(api, "dispatchDecider").mockResolvedValue(undefined);
    await Promise.all(["a", "b", "a"].map(gate => api.startDecider(run.id, gate)));
    expect(dispatch.mock.calls).toEqual([[run.id, "a"], [run.id, "b"]]);
  });

  it("rechecks a waiting decider after activation without relying on another tick", async () => {
    const run = await fixture();
    finish(run, inv, "needs_input");
    const { runtime, store } = await setup(run);
    const api = runtime as unknown as {
      startDecider(runId: string, gate: string): Promise<void>;
      dispatchDecider(runId: string, gate: string): Promise<void>;
    };
    const dispatch = vi.spyOn(api, "dispatchDecider").mockImplementation(async () => {
      expect(store.get(run.id)!.planningOnly?.actor).toBe("owner");
    });
    await Promise.all([activate(runtime, run), api.startDecider(run.id, run.gates[0]!.id)]);
    expect(dispatch).toHaveBeenCalledOnce();
  });
});
