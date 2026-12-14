import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { completeStep, endTurn, newRun, recordReport, startAttempt, stepInputs } from "./engine";
import { loadPlaybooks } from "./loader";
import { AttemptSchema } from "../shared/types";

const temps: string[] = [];
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const playbook = `
title: Attempt evidence
steps:
  - id: produce
    when: { loop: "==0" }
    role: { name: investigator }
  - id: consume
    needs: [produce]
    role: { name: investigator }
    inputs:
      number: "{{ steps.produce.attempt.number }}"
      outcome: "{{ steps.produce.attempt.outcome }}"
    outcomes: [ok, retry]
    on: { retry: { goto: produce, max_loops: 1 } }
`;

async function load(body = playbook, outer?: string) {
  const dir = await mkdtemp(path.join(tmpdir(), "step-attempt-"));
  temps.push(dir);
  const root = path.join(dir, ".paseo/plugins/playbooks");
  await mkdir(root, { recursive: true });
  await cp(path.resolve(__dirname, "../examples/.paseo/plugins/playbooks/roles"), path.join(root, "roles"), { recursive: true });
  await writeFile(path.join(root, "evidence.yaml"), body);
  if (outer) await writeFile(path.join(root, "outer.yaml"), outer);
  return (await loadPlaybooks(dir)).entries.find((entry) => entry.id === (outer ? "outer" : "evidence"))!;
}

const now = "2026-12-14T10:00:00.000Z";

it("wires a settled attempt and drops its evidence when the producer skips the next pass", async () => {
  const loaded = await load();
  expect(loaded.errors).toEqual([]);
  const run = newRun({ id: "run", playbook: loaded.playbook!, workspaceId: "ws", workspaceDir: "/tmp", projectId: "p", branch: null, managerAgentId: "m", inputs: {}, now });
  const consume = run.playbook.steps.find((step) => step.id === "consume")!;
  expect(consume.inputs.number?.type).toBe("number");
  expect(consume.inputs.outcome?.type).toBe("string");
  const { attempt: produce } = startAttempt(run, "produce", { agentId: "producer", brief: "", now, readonlySnapshot: null });
  expect(stepInputs(run, consume).number?.value).toBeUndefined();
  recordReport(run, "producer", { outcome: "success", summary: "done", outputs: {} }, now);
  endTurn(run, "producer", { turnEnd: "completed", lastMessage: null, now });
  completeStep(run, "produce", { outcome: "success", now });
  expect(stepInputs(run, consume)).toMatchObject({ number: { value: 1 }, outcome: { value: "success" } });

  const { loop: _loop, ...legacyAttempt } = produce;
  run.steps.produce!.attempts[0] = AttemptSchema.parse(legacyAttempt);
  expect(stepInputs(run, consume).number?.value).toBeUndefined();
  run.steps.produce!.attempts[0] = produce;

  startAttempt(run, "consume", { agentId: "consumer", brief: "", now, readonlySnapshot: null });
  recordReport(run, "consumer", { outcome: "retry", summary: "again", outputs: {} }, now);
  endTurn(run, "consumer", { turnEnd: "completed", lastMessage: null, now });
  completeStep(run, "consume", { outcome: "retry", now });
  expect(run.steps.produce).toMatchObject({ status: "skipped", loop: 1, attempts: [{ n: 1, outcome: "success" }] });
  expect(run.steps.consume!.status).toBe("ready");
  expect(stepInputs(run, consume).number?.value).toBeUndefined();
  expect(stepInputs(run, consume).outcome?.value).toBeUndefined();
});

it("prefixes attempt sources when expanding a sub-playbook", async () => {
  const loaded = await load(playbook, "title: Outer\nsteps:\n  - id: nested\n    playbook: { name: evidence }\n");
  expect(loaded.errors).toEqual([]);
  const consume = loaded.playbook!.steps.find((step) => step.id === "nested.consume");
  expect(consume?.inputs.number?.source).toBe("{{ steps.nested.produce.attempt.number }}");
});

it("lets an after-task read the accepted outcome of a failed main step", async () => {
  const loaded = await load(`
title: Evidence after failure
steps:
  - id: produce
    role: { name: investigator }
after:
  - id: audit
    role: { name: investigator }
    inputs:
      number: "{{ steps.produce.attempt.number }}"
      outcome: "{{ steps.produce.attempt.outcome }}"
`);
  expect(loaded.errors).toEqual([]);
  const run = newRun({ id: "run", playbook: loaded.playbook!, workspaceId: "ws", workspaceDir: "/tmp", projectId: "p", branch: null, managerAgentId: "m", inputs: {}, now });
  startAttempt(run, "produce", { agentId: "producer", brief: "", now, readonlySnapshot: null });
  recordReport(run, "producer", { outcome: "failure", summary: "failed", outputs: {} }, now);
  endTurn(run, "producer", { turnEnd: "completed", lastMessage: null, now });
  completeStep(run, "produce", { outcome: "failure", now });
  const audit = run.playbook.steps.find((step) => step.id === "audit")!;
  expect(run.status).toBe("failed");
  expect(stepInputs(run, audit)).toMatchObject({ number: { value: 1 }, outcome: { value: "failure" } });
});

it.each([["examples", "pr"], [".", "docs"]])("loads the attempt input in %s", async (folder, id) => {
  const { entries } = await loadPlaybooks(path.resolve(__dirname, "..", folder));
  const entry = entries.find((candidate) => candidate.id === id);
  expect(entry?.errors).toEqual([]);
  expect(entry?.playbook).toBeTruthy();
});

it.each([
  ["steps.missing.attempt.number", /is not one this step needs/],
  ["prefix {{ steps.produce.attempt.number }}", /must be the whole input value/],
  ["steps.produce.attempt_outcome", /must be playbook.inputs/],
])("rejects unsupported wiring %s", async (source, error) => {
  const value = source.includes("{{") ? source : `{{ ${source} }}`;
  const loaded = await load(playbook.replace("{{ steps.produce.attempt.number }}", value));
  expect(loaded.errors.join("\n")).toMatch(error);
});
