import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Playbook, Run } from "../shared/types";
import { completeStep, decideGate, endTurn, failRun, newRun, readySteps, recordReport, releaseDelayed, requestGate, startAttempt, templateContext } from "./engine";
import { loadPlaybooks } from "./loader";

const EXAMPLES = path.resolve(__dirname, "..", "examples");
const temps: string[] = [];
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

let clock = 0;
const now = () => new Date(Date.UTC(2026, 10, 10, 12, 0, clock++)).toISOString();

async function load(files: Record<string, string>) {
  const dir = await mkdtemp(path.join(tmpdir(), "branch-"));
  temps.push(dir);
  const root = path.join(dir, ".paseo/plugins/playbooks");
  await mkdir(root, { recursive: true });
  await cp(path.join(EXAMPLES, ".paseo/plugins/playbooks/roles"), path.join(root, "roles"), { recursive: true });
  for (const [name, body] of Object.entries(files)) await writeFile(path.join(root, name), body);
  return (await loadPlaybooks(dir)).entries;
}

async function errorsOf(files: Record<string, string>, id = "b"): Promise<string> {
  return ((await load(files)).find((entry) => entry.id === id)?.errors ?? []).join("\n");
}

async function playbookOf(files: Record<string, string>, id = "b"): Promise<Playbook> {
  const entry = (await load(files)).find((candidate) => candidate.id === id)!;
  expect(entry.errors).toEqual([]);
  return entry.playbook!;
}

function start(playbook: Playbook, inputs: Record<string, unknown> = {}): Run {
  return newRun({ id: "run_b", playbook, workspaceId: "ws", workspaceDir: "/tmp/ws", projectId: "p", branch: "b", managerAgentId: "m", inputs, now: now() } as never);
}

function report(run: Run, stepId: string, outputs: Record<string, unknown>, outcome = "success") {
  const agentId = `${stepId}-agent`;
  startAttempt(run, stepId, { agentId, brief: "", now: now(), readonlySnapshot: null });
  recordReport(run, agentId, { outcome, summary: "done", outputs }, now());
  endTurn(run, agentId, { turnEnd: "completed", lastMessage: null, now: now() });
  completeStep(run, stepId, { outcome, now: now() });
}

const status = (run: Run, id: string) => run.steps[id]!.status;

const ROUTED = `
title: B
inputs:
  env: { type: enum, values: [dev, prd], default: dev }
steps:
  - id: scan
    role: { name: reviewer }
    outputs:
      kind: { type: enum, values: [service, infra, docs] }
      repos: { type: string }
  - id: opt
    needs: [scan]
    when: { env: prd }
    role: { name: reviewer }
    outputs: { url: {} }
  - id: route
    needs: [scan, opt]
    branch:
      cases:
        - { name: service, if: { steps.scan.outputs.kind: service } }
        - { name: infra, if: { steps.scan.outputs.kind: [infra, docs], env: prd } }
        - { name: unset, if: { steps.opt.outputs.url: { empty: true } } }
        - { name: other }
  - id: batch
    needs: [route]
    when: { steps.route.outcome: service }
    role: { name: reviewer }
  - id: apply
    needs: [route]
    when: { steps.route.outcome: infra }
    role: { name: reviewer }
  - id: nothing
    needs: [route]
    when: { steps.route.outcome: [unset, other] }
    role: { name: reviewer }
  - id: done
    needs: [batch, apply, nothing]
    gate: { question: Done? }
`;

describe("branch steps: validation", () => {
  it("refuses a branch without an else, and cases after the else", async () => {
    const missing = await errorsOf({
      "b.yaml": `
title: B
inputs: { env: { type: string, required: true } }
steps:
  - id: route
    branch: { cases: [{ name: a, if: { env: x } }, { name: b, if: { env: y } }] }
`,
    });
    expect(missing).toMatch(/branch has no else/);
    const after = await errorsOf({
      "b.yaml": `
title: B
inputs: { env: { type: string, required: true } }
steps:
  - id: route
    branch: { cases: [{ name: a }, { name: b, if: { env: y } }] }
`,
    });
    expect(after).toMatch(/"a" has no `if`, so it is the else and must be the last case/);
  });

  it("refuses an unreachable case, a duplicate name and an empty if", async () => {
    const errors = await errorsOf({
      "b.yaml": `
title: B
inputs: { env: { type: enum, values: [dev, stg, prd], required: true }, fast: { type: boolean, default: false } }
steps:
  - id: route
    branch:
      cases:
        - { name: any, if: { env: [dev, stg] } }
        - { name: narrower, if: { env: dev, fast: true } }
        - { name: same, if: { env: [dev, stg] } }
        - { name: any, if: {} }
        - { name: other }
`,
    });
    expect(errors).toMatch(/case "narrower" is unreachable: .* earlier case "any"/);
    expect(errors).toMatch(/case "same" is unreachable/);
    expect(errors).toMatch(/duplicate case name "any"/);
    expect(errors).toMatch(/`if` is empty/);
  });

  it("refuses unknown steps, outputs, outcomes and values, and steps that do not come before", async () => {
    const errors = await errorsOf({
      "b.yaml": `
title: B
steps:
  - id: scan
    role: { name: reviewer }
    outputs: { kind: { type: enum, values: [a, b] } }
  - id: other
    role: { name: reviewer }
  - id: route
    needs: [scan]
    branch:
      cases:
        - { name: a, if: { steps.ghost.outputs.x: 1 } }
        - { name: b, if: { steps.scan.outputs.nope: 1 } }
        - { name: c, if: { steps.scan.outputs.kind: zzz } }
        - { name: d, if: { steps.scan.outcome: maybe } }
        - { name: e, if: { steps.other.outputs.x: 1 } }
        - { name: g }
  - id: late
    needs: [route]
    role: { name: reviewer }
    when: { steps.later.outcome: success }
  - id: later
    needs: [late]
    role: { name: reviewer }
`,
    });
    expect(errors).toMatch(/unknown step "ghost"/);
    expect(errors).toMatch(/step "scan" has no output "nope"/);
    expect(errors).toMatch(/"zzz": expected one of a, b/);
    expect(errors).toMatch(/"maybe" is not an outcome of step "scan"/);
    expect(errors).toMatch(/step "other" is not one this step needs/);
    expect(errors).toMatch(/step "later" is not one this step needs/);
  });

  it("refuses fields that do not apply to a branch, and a member that tests an outcome that is not a case", async () => {
    const fields = await errorsOf({
      "b.yaml": `
title: B
inputs: { env: { type: string, default: x } }
steps:
  - id: route
    outputs: { x: {} }
    branch: { cases: [{ name: a, if: { nope: 1 } }, { name: b }] }
`,
    });
    expect(fields).toMatch(/`outputs` does not apply to a branch step/);
    expect(fields).toMatch(/if.nope: not an input of this playbook/);
    const member = await errorsOf({
      "b.yaml": `
title: B
steps:
  - id: route
    branch: { cases: [{ name: a }] }
  - id: member
    needs: [route]
    when: { steps.route.outcome: zzz }
    gate: { question: Go? }
`,
    });
    expect(member).toMatch(/"zzz" is not an outcome of step "route" \(a\)/);
  });
});

describe("branch steps: runtime", () => {
  it("runs only the matching case, in order, and lets the join go on", async () => {
    const playbook = await playbookOf({ "b.yaml": ROUTED });
    const service = start(playbook);
    report(service, "scan", { kind: "service", repos: "api" });
    expect(status(service, "route")).toBe("completed");
    expect(service.steps.route!.branch).toBe("service");
    expect(readySteps(service)).toEqual(["batch"]);
    expect(status(service, "apply")).toBe("skipped");
    expect(status(service, "nothing")).toBe("skipped");
    expect(service.history.find((event) => event.type === "step_skipped" && event.stepId === "apply")?.detail).toBe("when: steps.route.outcome is service, not infra");

    // `infra` also needs env=prd: in dev it falls through, and the skipped `opt` left its output empty.
    const dev = start(playbook);
    report(dev, "scan", { kind: "infra", repos: "tf-github" });
    expect(dev.steps.route!.branch).toBe("unset");
    expect(dev.steps.route!.summary).toBe("steps.opt.outputs.url is empty");
    expect(readySteps(dev)).toEqual(["nothing"]);

    const prd = start(playbook, { env: "prd" });
    report(prd, "scan", { kind: "docs", repos: "tf-github" });
    expect(status(prd, "route")).toBe("pending");
    report(prd, "opt", { url: "https://x" });
    expect(prd.steps.route!.branch).toBe("infra");
    expect(readySteps(prd)).toEqual(["apply"]);
  });

  it("completes the join once the one branch that ran is done; skipped branches do not block it", async () => {
    const playbook = await playbookOf({ "b.yaml": ROUTED });
    const run = start(playbook);
    report(run, "scan", { kind: "service", repos: "api" });
    expect(status(run, "done")).toBe("pending");
    report(run, "batch", {});
    expect(status(run, "done")).toBe("ready");
  });

  it("branches on inputs alone, and a branch inside a sub-playbook reads its own steps", async () => {
    const files = {
      "inner.yaml": `
title: Inner
hidden: true
inputs: { mode: { type: enum, values: [fast, slow], required: true } }
steps:
  - id: route
    branch: { cases: [{ name: quick, if: { mode: fast } }, { name: careful }] }
  - id: go
    needs: [route]
    when: { steps.route.outcome: quick }
    gate: { question: Go? }
  - id: check
    needs: [route]
    when: { steps.route.outcome: careful }
    gate: { question: Check? }
`,
      "b.yaml": `
title: B
inputs: { mode: { type: enum, values: [fast, slow], required: true } }
steps:
  - id: block
    playbook: { name: inner }
    inputs: { mode: "{{ playbook.inputs.mode }}" }
`,
    };
    const playbook = await playbookOf(files);
    const fast = start(playbook, { mode: "fast" });
    expect(readySteps(fast)).toEqual(["block.go"]);
    expect(status(fast, "block.check")).toBe("skipped");
    const slow = start(playbook, { mode: "slow" });
    expect(readySteps(slow)).toEqual(["block.check"]);
  });

  it("skips the cases of a branch that was itself skipped", async () => {
    const playbook = await playbookOf({
      "b.yaml": `
title: B
inputs: { env: { type: enum, values: [dev, prd], default: dev } }
steps:
  - id: route
    when: { env: prd }
    branch: { cases: [{ name: a }] }
  - id: member
    needs: [route]
    when: { steps.route.outcome: a }
    gate: { question: Go? }
  - id: after
    needs: [member]
    gate: { question: After? }
`,
    });
    const run = start(playbook);
    expect(status(run, "route")).toBe("skipped");
    expect(status(run, "member")).toBe("skipped");
    expect(readySteps(run)).toEqual(["after"]);
  });
});

describe("example playbook", () => {
  it("Route a change validates and takes the branch of what the classify step found", async () => {
    const entry = (await loadPlaybooks(EXAMPLES)).entries.find((candidate) => candidate.id === "route")!;
    expect(entry.errors).toEqual([]);
    const run = newRun({ id: "run_r", playbook: entry.playbook!, workspaceId: "ws", workspaceDir: "/tmp/ws", projectId: "p", branch: "b", managerAgentId: "m", inputs: { request: "x" }, now: now() } as never);
    report(run, "classify", { kind: "infra", plan: "p" });
    expect(readySteps(run)).toEqual(["apply"]);
    expect(["ship", "review"].map((id) => status(run, id))).toEqual(["skipped", "skipped"]);
  });
});

describe("branch cases that end the run, and templated gate text", () => {
  const ENDING = `
title: B
outcomes: [success, nothing_to_do]
steps:
  - id: scan
    role: { name: reviewer }
    outputs: { prs: { type: string } }
  - id: route
    needs: [scan]
    branch:
      cases:
        - { name: none, if: { steps.scan.outputs.prs: { empty: true } }, end: nothing_to_do }
        - { name: some }
  - id: confirm
    needs: [route]
    when: { steps.route.outcome: some }
    gate: { question: "Merge {{ steps.scan.outputs.prs }} on {{ playbook.inputs.env }}?" }
inputs: { env: { type: string, default: prd } }
`;

  it("ends the run with the case's outcome and runs nothing after it", async () => {
    const playbook = await playbookOf({ "b.yaml": ENDING });
    const some = start(playbook);
    report(some, "scan", { prs: "api#1" });
    expect(some.steps.route!.branch).toBe("some");
    expect(readySteps(some)).toEqual(["confirm"]);
    expect(some.status).not.toBe("completed");
  });

  it("completes the run when the case that wins ends it", async () => {
    const playbook = await playbookOf({
      "b.yaml": ENDING.replace("steps.scan.outputs.prs: { empty: true }", "steps.opt.outputs.x: { empty: true }").replace(
        "  - id: route\n    needs: [scan]",
        "  - id: opt\n    when: { env: dev }\n    role: { name: reviewer }\n    outputs: { x: {} }\n  - id: route\n    needs: [scan, opt]",
      ),
    });
    const run = start(playbook);
    report(run, "scan", { prs: "api#1" });
    expect(run.status).toBe("completed");
    expect(status(run, "confirm")).toBe("skipped");
    expect(run.history.some((event) => event.type === "branch_end")).toBe(true);
  });

  it("renders a gate question with inputs and step outputs", async () => {
    const playbook = await playbookOf({ "b.yaml": ENDING });
    const run = start(playbook);
    report(run, "scan", { prs: "api#1" });
    const gate = requestGate(run, "confirm", "", now());
    expect(gate.details).toBe("Merge api#1 on prd?");
  });

  it("refuses an end outcome the playbook does not declare", async () => {
    const errors = await errorsOf({ "b.yaml": ENDING.replace("end: nothing_to_do", "end: bogus") });
    expect(errors).toMatch(/end: "bogus" is not an outcome of this playbook/);
  });

  it("validates the references of a gate question", async () => {
    const errors = await errorsOf({ "b.yaml": ENDING.replace("{{ steps.scan.outputs.prs }}", "{{ steps.scan.outputs.nope }} {{ steps.ghost.outputs.x }}") });
    expect(errors).toMatch(/step "scan" has no output "nope"/);
    expect(errors).toMatch(/step "ghost" is not one this step needs/);
  });
});

describe("ready refresh, delays and gate outcomes", () => {
  it("completes a root branch that ends from newRun itself", async () => {
    const playbook = await playbookOf({
      "b.yaml": `
title: B
steps:
  - id: route
    branch:
      cases:
        - { name: done, end: true }
`,
    });
    const run = start(playbook);
    expect(run.status).toBe("completed");
    expect(status(run, "route")).toBe("completed");
    expect(run.history.some((event) => event.type === "branch_end")).toBe(true);
  });

  it("applies a delayed goto into an ending branch only when the delay is over", async () => {
    const playbook = await playbookOf({
      "work.yaml": `
title: Work
outcomes: [success, stopped]
steps:
  - id: route
    branch:
      cases:
        - { name: stop, end: stopped }
`,
      "b.yaml": `
title: B
steps:
  - id: work
    playbook: { name: work }
    on: { stopped: complete }
  - id: next
    needs: [work]
    role: { name: reviewer }
    outcomes: [again, done]
    on:
      again: { goto: work, delay: 1s }
      done: complete
`,
    });
    const run = start(playbook);
    expect(status(run, "work.route")).toBe("completed");
    expect(status(run, "next")).toBe("ready");
    report(run, "next", {}, "again");
    expect(run.status).toBe("running");
    expect(status(run, "work.route")).toBe("pending");
    expect(status(run, "next")).toBe("pending");
    expect(run.steps["work.route"]!.waitUntil).not.toBeNull();
    const due = run.steps["work.route"]!.waitUntil!;
    const before = new Date(Date.parse(due) - 1).toISOString();
    const pending = releaseDelayed(run, before);
    expect(pending.ready).toEqual([]);
    expect(pending.effects.notes).toEqual([]);
    expect(run.status).toBe("running");
    expect(status(run, "work.route")).toBe("pending");
    const released = releaseDelayed(run, due);
    expect(released.effects.notes.join("\n")).toContain('ended block "work"');
    expect(run.status).toBe("running");
    expect(status(run, "work.route")).toBe("completed");
    expect(run.steps["work.route"]!.waitUntil).toBeNull();
    expect(status(run, "next")).toBe("ready");
  });

  it("returns the completed run and auto after-task notes from a released delayed branch end", async () => {
    const playbook = await playbookOf({
      "b.yaml": `
title: B
steps:
  - id: route
    branch:
      cases:
        - { name: stop, if: { loop: ">=1" }, end: true }
        - { name: keep }
  - id: check
    needs: [route]
    role: { name: reviewer }
    outcomes: [again, done]
    on:
      again: { goto: route, delay: 1s }
      done: complete
after:
  - id: retro
    trigger: auto
    role: { name: reviewer }
`,
    });
    const run = start(playbook);
    expect(status(run, "route")).toBe("completed");
    expect(status(run, "check")).toBe("ready");
    report(run, "check", {}, "again");
    const due = run.steps.route!.waitUntil!;
    expect(due).not.toBeNull();
    const before = releaseDelayed(run, new Date(Date.parse(due) - 1).toISOString());
    expect(before.effects.notes).toEqual([]);
    const released = releaseDelayed(run, due);
    expect(run.status).toBe("completed");
    expect(released.effects.notes.join("\n")).toContain("Run run_b completed.");
    expect(released.effects.notes.join("\n")).toContain("After-task started: retro");
  });

  it("holds a delayed goto to a branch pending until it is due", async () => {
    const playbook = await playbookOf({
      "b.yaml": `
title: B
steps:
  - id: route
    branch:
      cases:
        - { name: keep }
  - id: check
    needs: [route]
    role: { name: reviewer }
    outcomes: [redo]
    on:
      redo: { goto: route, delay: 1s }
`,
    });
    const run = start(playbook);
    expect(status(run, "route")).toBe("completed");
    expect(status(run, "check")).toBe("ready");
    report(run, "check", {}, "redo");
    const due = run.steps.route!.waitUntil!;
    expect(due).not.toBeNull();
    expect(status(run, "route")).toBe("pending");
    expect(status(run, "check")).toBe("pending");
    releaseDelayed(run, new Date(Date.parse(due) - 1).toISOString());
    expect(status(run, "route")).toBe("pending");
    expect(status(run, "check")).toBe("pending");
    releaseDelayed(run, due);
    expect(status(run, "route")).toBe("completed");
    expect(run.steps.route!.waitUntil).toBeNull();
    expect(status(run, "check")).toBe("ready");
  });

  it("holds a delayed goto to a step with `when` pending until it is due", async () => {
    const playbook = await playbookOf({
      "b.yaml": `
title: B
inputs: { go: { type: boolean, default: false } }
steps:
  - id: target
    when: { go: true }
    gate: { question: Go? }
  - id: check
    needs: [target]
    role: { name: reviewer }
    outcomes: [redo]
    on:
      redo: { goto: target, delay: 1s }
`,
    });
    const run = start(playbook);
    expect(status(run, "target")).toBe("skipped");
    expect(status(run, "check")).toBe("ready");
    report(run, "check", {}, "redo");
    const due = run.steps.target!.waitUntil!;
    expect(due).not.toBeNull();
    expect(status(run, "target")).toBe("pending");
    expect(status(run, "check")).toBe("pending");
    releaseDelayed(run, new Date(Date.parse(due) - 1).toISOString());
    expect(status(run, "target")).toBe("pending");
    releaseDelayed(run, due);
    expect(status(run, "target")).toBe("skipped");
    expect(run.steps.target!.waitUntil).toBeNull();
    expect(status(run, "check")).toBe("ready");
  });

  it("exposes the chosen gate outcome to dependent steps", async () => {
    const playbook = await playbookOf({
      "b.yaml": `
title: B
steps:
  - id: review
    gate:
      question: Ship?
      choices:
        ship: { label: Ship }
        hold: { label: Hold }
    on: { hold: complete }
  - id: release
    needs: [review]
    when: { steps.review.outcome: ship }
    gate: { question: Release? }
  - id: wait
    needs: [review]
    when: { steps.review.outcome: hold }
    gate: { question: Wait? }
`,
    });
    const shipped = start(playbook);
    requestGate(shipped, "review", "Ship?", now());
    decideGate(shipped, "review-1", { decision: "ship", comment: null, by: null, via: "panel", now: now() });
    expect(readySteps(shipped)).toEqual(["release"]);
    expect(status(shipped, "wait")).toBe("skipped");

    const held = start(playbook);
    requestGate(held, "review", "Ship?", now());
    decideGate(held, "review-1", { decision: "hold", comment: null, by: null, via: "panel", now: now() });
    expect(readySteps(held)).toEqual(["wait"]);
    expect(status(held, "release")).toBe("skipped");
  });

  it("does not expose a gate rejected by a failed run as the gate step's outcome", async () => {
    const playbook = await playbookOf({
      "b.yaml": `
title: B
steps:
  - id: review
    gate: { question: Ship? }
  - id: after
    needs: [review]
    when: { steps.review.outcome: rejected }
    role: { name: reviewer }
`,
    });
    const run = start(playbook);
    requestGate(run, "review", "Ship?", now());
    failRun(run, "stopped", now());
    expect(run.gates[0]).toMatchObject({ status: "rejected", decidedVia: null });
    const context = templateContext(run) as { steps: Record<string, { outcome: string }> };
    expect(context.steps.review!.outcome).toBe("");
  });
});
