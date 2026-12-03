import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GateSchema, type Playbook, type Run } from "../shared/types";
import { choicesOfGate } from "../shared/gates";
import { completeStep, endTurn, newRun, recordReport, requestGate, startAttempt } from "./engine";
import { loadPlaybooks } from "./loader";

const EXAMPLES = path.resolve(__dirname, "..", "examples");
const temps: string[] = [];
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

let clock = 0;
const now = () => new Date(Date.UTC(2026, 10, 10, 12, 0, clock++)).toISOString();

async function load(yaml: string) {
  const dir = await mkdtemp(path.join(tmpdir(), "labels-"));
  temps.push(dir);
  const root = path.join(dir, ".paseo/plugins/playbooks");
  await mkdir(root, { recursive: true });
  await cp(path.join(EXAMPLES, ".paseo/plugins/playbooks/roles"), path.join(root, "roles"), { recursive: true });
  await writeFile(path.join(root, "p.yaml"), yaml);
  return (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "p")!;
}

const PLAYBOOK = `
title: P
steps:
  - id: propose
    role: { name: reviewer }
    outputs: { option_a: { type: string }, option_b: { type: string } }
  - id: decide
    needs: [propose]
    gate:
      question: Which one?
      choices:
        a: { label: "{{ steps.propose.outputs.option_a }}" }
        b: { label: "B: {{ steps.propose.outputs.option_b }}" }
        c: { label: Neither }
    on: { a: complete, b: complete, c: complete }
`;

async function openGate(outputs: Record<string, unknown>, yaml = PLAYBOOK, inputs: Record<string, unknown> = {}) {
  const entry = await load(yaml);
  expect(entry.errors).toEqual([]);
  const playbook: Playbook = entry.playbook!;
  const run: Run = newRun({ id: "run_l", playbook, workspaceId: "ws", workspaceDir: "/tmp/ws", projectId: "p", branch: "b", managerAgentId: "m", inputs, now: now() } as never);
  startAttempt(run, "propose", { agentId: "agent", brief: "", now: now(), readonlySnapshot: null });
  recordReport(run, "agent", { outcome: "success", summary: "done", outputs }, now());
  endTurn(run, "agent", { turnEnd: "completed", lastMessage: null, now: now() });
  completeStep(run, "propose", { outcome: "success", now: now() });
  const gate = requestGate(run, "decide", "", now());
  return { run, gate, step: run.playbook.steps.find((step) => step.id === "decide")! };
}

describe("gate choice labels", () => {
  it("renders templates in a label when the gate opens", async () => {
    const { gate, step } = await openGate({ option_a: "Ship the fix now", option_b: "wait a day" });
    expect(choicesOfGate(gate, step).map((choice) => choice.label)).toEqual(["Ship the fix now", "B: wait a day", "Neither"]);
  });

  it("uses only saved labels for the matching choice, including after reload", async () => {
    const { gate, step } = await openGate({ option_a: "Ship", option_b: "wait" });
    const saved = GateSchema.parse(JSON.parse(JSON.stringify(gate)));
    const choices = { ...step, choices: [...step.choices, { id: "toString", label: "Other", comment: "none" as const }] };
    expect(choicesOfGate(saved, choices).map((choice) => choice.label)).toEqual(["Ship", "B: wait", "Neither", "Other"]);

    delete saved.choiceLabels;
    expect(choicesOfGate(saved, choices).map((choice) => choice.label)).toEqual(choices.choices.map((choice) => choice.label));
  });

  it("keeps the declared label when a reference is empty", async () => {
    const yaml = PLAYBOOK.replace("steps.propose.outputs.option_a", "playbook.inputs.note") + "inputs: { note: { type: string, default: '' } }\n";
    const { gate, step } = await openGate({ option_a: "x", option_b: "wait a day" }, yaml, { note: "" });
    expect(choicesOfGate(gate, step).map((choice) => choice.label)).toEqual(["{{ playbook.inputs.note }}", "B: wait a day", "Neither"]);
  });

  it("validates the references of a label", async () => {
    const entry = await load(PLAYBOOK.replace("outputs.option_a", "outputs.nope"));
    expect(entry.errors.join("\n")).toMatch(/gate\.choices\.a\.label: .*step "propose" has no output "nope"/);
  });
});
