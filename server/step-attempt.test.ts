import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadPlaybooks } from "./loader";
import { newRun, stepInputs, templateContext } from "./engine";
import { Runtime } from "./runtime";
import { RunStore } from "./store";

const temps: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const PLAYBOOK = `
title: Attempt
steps:
  - id: requirements
    script: { run: req.sh }
  - id: dependent
    needs: [requirements]
    script: { run: dep.sh }
    inputs:
      requirements_attempt: "{{ steps.requirements.attempt }}"
      requirements_outcome: "{{ steps.requirements.attempt_outcome }}"
`;

async function writePlugin(body: string, scripts: Record<string, string>, name = "attempt.yaml") {
  const dir = await mkdtemp(path.join(tmpdir(), "attempt-"));
  temps.push(dir);
  const root = path.join(dir, ".paseo/plugins/playbooks");
  await mkdir(path.join(root, "scripts"), { recursive: true });
  await writeFile(path.join(root, name), body);
  for (const [name, text] of Object.entries(scripts)) {
    const file = path.join(root, "scripts", name);
    await writeFile(file, text);
    await chmod(file, 0o755);
  }
  return { dir, root };
}

function fakePaseo() {
  const sent: Array<{ agentId: string; text: string }> = [];
  const ref = (agentId: string) => ({
    refresh: async () => ({ agent: { id: agentId, status: "idle", provider: "claude", model: null, archivedAt: null } }),
    send: async (text: string) => void sent.push({ agentId, text }),
    reload: async () => undefined,
  });
  const workspace = { id: "ws", projectId: "p", workspaceDirectory: null as string | null };
  return { paseo: { agents: { ref }, workspaces: { ref: () => ({ refresh: async () => workspace }) } }, sent, workspace };
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function attempts(run: ReturnType<typeof newRun>, stepId: string, count: number) {
  for (let n = 1; n <= count; n += 1) {
    run.steps[stepId]!.attempts.push({ n } as never);
  }
}

describe("engine-managed step attempt template", () => {
  it("exposes the latest attempt of each step independently (11 / 8)", async () => {
    const { dir } = await writePlugin(PLAYBOOK, { "req.sh": "#!/bin/sh\nexit 0\n", "dep.sh": "#!/bin/sh\nexit 0\n" });
    const loaded = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "attempt")!;
    expect(loaded.errors).toEqual([]);
    const run = newRun({
      id: "run_test", playbook: loaded.playbook!, workspaceId: "ws", workspaceDir: path.join(tmpdir(), "ws"),
      projectId: "proj", branch: "playbooks/attempt", managerAgentId: "m", inputs: {}, now: new Date().toISOString(),
    });
    attempts(run, "requirements", 11);
    attempts(run, "dependent", 8);
    run.steps.requirements!.outputs = { profile: "standard" };
    run.steps.requirements!.summary = "requirements done";
    (run.steps.requirements!.attempts[10] as { outcome?: string }).outcome = "success";
    const context = templateContext(run) as {
      steps: Record<string, { attempt?: number; outputs?: unknown; summary?: string; outcome?: string }>;
    };
    expect(context.steps.requirements!.attempt).toBe(11);
    expect(context.steps.dependent!.attempt).toBe(8);
    expect(context.steps.requirements!.outputs).toEqual({ profile: "standard" });
    expect(context.steps.requirements!.summary).toBe("requirements done");
    expect(context.steps.requirements!.outcome).toBe("success");
    const dependent = loaded.playbook!.steps.find((step) => step.id === "dependent")!;
    expect(stepInputs(run, dependent).requirements_attempt!.value).toBe(11);
  });

  it("follows the latest attempt after a retry/resume (11 -> 12) and stays 0 when never run", async () => {
    const { dir } = await writePlugin(PLAYBOOK, { "req.sh": "#!/bin/sh\nexit 0\n", "dep.sh": "#!/bin/sh\nexit 0\n" });
    const loaded = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "attempt")!;
    const run = newRun({
      id: "run_test", playbook: loaded.playbook!, workspaceId: "ws", workspaceDir: path.join(tmpdir(), "ws"),
      projectId: "proj", branch: "playbooks/attempt", managerAgentId: "m", inputs: {}, now: new Date().toISOString(),
    });
    const dependent = loaded.playbook!.steps.find((step) => step.id === "dependent")!;
    expect((templateContext(run) as { steps: Record<string, { attempt?: number }> }).steps.requirements!.attempt).toBe(0);
    attempts(run, "requirements", 11);
    attempts(run, "dependent", 8);
    expect(stepInputs(run, dependent).requirements_attempt!.value).toBe(11);
    run.steps.requirements!.attempts.push({ n: 12 } as never); // the latest after a retry
    expect((templateContext(run) as { steps: Record<string, { attempt?: number }> }).steps.requirements!.attempt).toBe(12);
    expect(stepInputs(run, dependent).requirements_attempt!.value).toBe(12);
  });

  it("delivers the dependency attempt to a dependent script as PLAYBOOK_INPUT_REQUIREMENTS_ATTEMPT", async () => {
    const { dir, root } = await writePlugin(PLAYBOOK, {
      "req.sh": "#!/bin/sh\nexit 0\n",
      "dep.sh": "#!/bin/sh\nprintf '%s' \"$PLAYBOOK_INPUT_REQUIREMENTS_ATTEMPT\" > \"$PLAYBOOK_WORKSPACE/attempt.txt\"\nexit 0\n",
    });
    expect(root).toBeTruthy();
    const loaded = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "attempt")!;
    const store = new RunStore(path.join(dir, "runs"));
    await store.init();
    const fake = fakePaseo();
    fake.workspace.workspaceDirectory = dir;
    const runtime = new Runtime(store, { autoStartAgents: false });
    runtimes.push(runtime);
    await runtime.attach(fake.paseo as never);
    const run = await runtime.startPlaybook({ id: "m", workspaceId: "ws", cwd: "/" }, "attempt", {}, { playbook: loaded.playbook! });
    await until(() => store.get(run.id)!.steps.dependent!.status === "completed");
    const value = await import("node:fs/promises").then((fs) => fs.readFile(path.join(dir, "attempt.txt"), "utf8"));
    expect(value).toBe("1");
  });

  it("keeps the attempt per run and per step (no global max)", async () => {
    const { dir } = await writePlugin(PLAYBOOK, { "req.sh": "#!/bin/sh\nexit 0\n", "dep.sh": "#!/bin/sh\nexit 0\n" });
    const loaded = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "attempt")!;
    const make = (id: string, n: number) => {
      const run = newRun({
        id, playbook: loaded.playbook!, workspaceId: "ws", workspaceDir: path.join(tmpdir(), "ws"),
        projectId: "proj", branch: `playbooks/${id}`, managerAgentId: "m", inputs: {}, now: new Date().toISOString(),
      });
      attempts(run, "requirements", n);
      return run;
    };
    const a = make("run_a", 11);
    const b = make("run_b", 12);
    expect((templateContext(a) as { steps: Record<string, { attempt?: number }> }).steps.requirements!.attempt).toBe(11);
    expect((templateContext(b) as { steps: Record<string, { attempt?: number }> }).steps.requirements!.attempt).toBe(12);
  });

  it("rejects an attempt reference in a playbook output (missing step)", async () => {
    const yaml = `
title: Out
outputs:
  attempt_out: { type: string, value: "{{ steps.missing.attempt }}" }
steps:
  - id: req
    script: { run: req.sh }
`;
    const { dir } = await writePlugin(yaml, { "req.sh": "#!/bin/sh\nexit 0\n" });
    const loaded = (await loadPlaybooks(dir)).entries.find((entry) => entry.file.endsWith("out.yaml")) ?? (await loadPlaybooks(dir)).entries[0]!;
    expect(loaded.errors.length).toBeGreaterThan(0);
  });

  it("rejects an attempt reference in a playbook output even for a valid step/string", async () => {
    const yaml = `
title: Out
outputs:
  attempt_out: { type: string, value: "{{ steps.req.attempt }}" }
steps:
  - id: req
    script: { run: req.sh }
`;
    const { dir } = await writePlugin(yaml, { "req.sh": "#!/bin/sh\nexit 0\n" });
    const loaded = (await loadPlaybooks(dir)).entries.find((entry) => entry.file.endsWith("out.yaml")) ?? (await loadPlaybooks(dir)).entries[0]!;
    expect(loaded.errors.length).toBeGreaterThan(0);
  });

  it("passes the upstream retry attempt (2) while the downstream keeps its own attempt (1)", async () => {
    const yaml = `
title: Retry
steps:
  - id: requirements
    script: { run: req.sh }
    retries: 1
  - id: dependent
    needs: [requirements]
    script: { run: dep.sh }
    inputs:
      requirements_attempt: "{{ steps.requirements.attempt }}"
      requirements_outcome: "{{ steps.requirements.attempt_outcome }}"
`;
    const { dir } = await writePlugin(yaml, {
      "req.sh": "#!/bin/sh\nif [ ! -f \"$PLAYBOOK_WORKSPACE/retried\" ]; then touch \"$PLAYBOOK_WORKSPACE/retried\"; exit 1; fi\nexit 0\n",
      "dep.sh": "#!/bin/sh\nprintf '%s/%s/%s' \"$PLAYBOOK_INPUT_REQUIREMENTS_ATTEMPT\" \"$PLAYBOOK_INPUT_REQUIREMENTS_OUTCOME\" \"$PLAYBOOK_ATTEMPT\" > \"$PLAYBOOK_WORKSPACE/attempt.txt\"\nexit 0\n",
    });
    const entries = await loadPlaybooks(dir);
    const loaded = entries.entries.find((entry) => entry.file.endsWith("retry.yaml")) ?? entries.entries[0]!;
    const store = new RunStore(path.join(dir, "runs"));
    await store.init();
    const fake = fakePaseo();
    fake.workspace.workspaceDirectory = dir;
    const runtime = new Runtime(store, { autoStartAgents: false });
    runtimes.push(runtime);
    await runtime.attach(fake.paseo as never);
    const run = await runtime.startPlaybook({ id: "m", workspaceId: "ws", cwd: "/" }, "retry", {}, { playbook: loaded.playbook! });
    await until(() => store.get(run.id)!.steps.dependent!.status === "completed");
    const value = await import("node:fs/promises").then((fs) => fs.readFile(path.join(dir, "attempt.txt"), "utf8"));
    expect(value).toBe("2/success/1");
    expect(store.get(run.id)!.steps.requirements!.attempts).toHaveLength(2);
  });

  it("does not turn failed or skipped state into a success signal", async () => {
    const { dir } = await writePlugin(PLAYBOOK, { "req.sh": "#!/bin/sh\nexit 0\n", "dep.sh": "#!/bin/sh\nexit 0\n" });
    const loaded = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "attempt")!;
    const failed = newRun({
      id: "run_failed", playbook: loaded.playbook!, workspaceId: "ws", workspaceDir: path.join(tmpdir(), "ws"),
      projectId: "proj", branch: "playbooks/failed", managerAgentId: "m", inputs: {}, now: new Date().toISOString(),
    });
    failed.steps.requirements!.attempts.push({ n: 11, outcome: "failure" } as never);
    failed.steps.requirements!.status = "failed";
    expect((templateContext(failed) as { steps: Record<string, { attempt?: number }> }).steps.requirements!.attempt).toBe(11);
    expect((templateContext(failed) as { steps: Record<string, { outcome?: string }> }).steps.requirements!.outcome).toBe("failure");
    expect((templateContext(failed) as { steps: Record<string, { attempt_outcome?: string }> }).steps.requirements!.attempt_outcome).toBe("failure");
    const skipped = newRun({
      id: "run_skipped", playbook: loaded.playbook!, workspaceId: "ws", workspaceDir: path.join(tmpdir(), "ws"),
      projectId: "proj", branch: "playbooks/skipped", managerAgentId: "m", inputs: {}, now: new Date().toISOString(),
    });
    skipped.steps.requirements!.status = "completed";
    expect((templateContext(skipped) as { steps: Record<string, { attempt?: number }> }).steps.requirements!.attempt).toBe(0);
    expect((templateContext(skipped) as { steps: Record<string, { attempt_outcome?: string }> }).steps.requirements!.attempt_outcome).toBe("");
    const running = newRun({
      id: "run_running", playbook: loaded.playbook!, workspaceId: "ws", workspaceDir: path.join(tmpdir(), "ws"),
      projectId: "proj", branch: "playbooks/running", managerAgentId: "m", inputs: {}, now: new Date().toISOString(),
    });
    running.steps.requirements!.attempts.push({ n: 2, outcome: null } as never);
    running.steps.requirements!.status = "running";
    expect((templateContext(running) as { steps: Record<string, { attempt?: number; attempt_outcome?: string }> }).steps.requirements!.attempt).toBe(2);
    expect((templateContext(running) as { steps: Record<string, { attempt?: number; attempt_outcome?: string }> }).steps.requirements!.attempt_outcome).toBe("");
  });

  it("keeps branch outcome separate from the latest attempt outcome (stale branch)", async () => {
    const { dir } = await writePlugin(PLAYBOOK, { "req.sh": "#!/bin/sh\nexit 0\n", "dep.sh": "#!/bin/sh\nexit 0\n" });
    const loaded = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "attempt")!;
    const run = newRun({
      id: "run_branch", playbook: loaded.playbook!, workspaceId: "ws", workspaceDir: path.join(tmpdir(), "ws"),
      projectId: "proj", branch: "playbooks/branch", managerAgentId: "m", inputs: {}, now: new Date().toISOString(),
    });
    run.steps.requirements!.attempts.push({ n: 1, outcome: "success" } as never);
    run.steps.requirements!.attempts.push({ n: 2, outcome: "failure" } as never);
    run.steps.requirements!.branch = "success";
    const context = templateContext(run) as { steps: Record<string, { outcome?: string; attempt?: number; attempt_outcome?: string }> };
    expect(context.steps.requirements!.outcome).toBe("success"); // existing meaning: branch
    expect(context.steps.requirements!.attempt).toBe(2);
    expect(context.steps.requirements!.attempt_outcome).toBe("failure"); // latest attempt, not branch
    const dependent = loaded.playbook!.steps.find((step) => step.id === "dependent")!;
    expect(stepInputs(run, dependent).requirements_outcome!.value).toBe("failure");
  });

  it("rejects an attempt reference in a gate/ask template", async () => {
    const yaml = `
title: Gate
steps:
  - id: req
    script: { run: req.sh }
  - id: g
    needs: [req]
    gate: { question: "attempt {{ steps.req.attempt }}" }
`;
    const { dir } = await writePlugin(yaml, { "req.sh": "#!/bin/sh\nexit 0\n" });
    const entries = await loadPlaybooks(dir);
    const loaded = entries.entries.find((entry) => entry.file.endsWith("gate.yaml")) ?? entries.entries[0]!;
    expect(loaded.errors.length).toBeGreaterThan(0);
  });

  it("does not start the dependent while requirements is running", async () => {
    const yaml = `
title: Running
steps:
  - id: requirements
    script: { run: req.sh }
  - id: dependent
    needs: [requirements]
    script: { run: dep.sh }
    inputs:
      requirements_attempt: "{{ steps.requirements.attempt }}"
`;
    const { dir } = await writePlugin(yaml, {
      "req.sh": "#!/bin/sh\nsleep 0.4\nexit 0\n",
      "dep.sh": "#!/bin/sh\nprintf '%s/%s' \"$PLAYBOOK_INPUT_REQUIREMENTS_ATTEMPT\" \"$PLAYBOOK_ATTEMPT\" > \"$PLAYBOOK_WORKSPACE/attempt.txt\"\nexit 0\n",
    }, "running.yaml");
    const entries = await loadPlaybooks(dir);
    const loaded = entries.entries.find((entry) => entry.file.endsWith("running.yaml")) ?? entries.entries[0]!;
    const store = new RunStore(path.join(dir, "runs"));
    await store.init();
    const fake = fakePaseo();
    fake.workspace.workspaceDirectory = dir;
    const runtime = new Runtime(store, { autoStartAgents: false });
    runtimes.push(runtime);
    await runtime.attach(fake.paseo as never);
    const run = await runtime.startPlaybook({ id: "m", workspaceId: "ws", cwd: "/" }, "running", {}, { playbook: loaded.playbook! });
    await until(() => store.get(run.id)!.steps.requirements!.status === "running");
    expect(store.get(run.id)!.steps.dependent!.status).not.toBe("running");
    await until(() => store.get(run.id)!.steps.dependent!.status === "completed");
    const value = await import("node:fs/promises").then((fs) => fs.readFile(path.join(dir, "attempt.txt"), "utf8"));
    expect(value).toBe("1/1");
  });

  it("actually skips a step and records what the dependent sees", async () => {
    const yaml = `
title: Skip
inputs:
  mode: { type: string }
steps:
  - id: requirements
    when: { mode: go }
    script: { run: req.sh }
  - id: dependent
    needs: [requirements]
    when: { mode: go }
    script: { run: dep.sh }
    inputs:
      requirements_attempt: "{{ steps.requirements.attempt }}"
`;
    const { dir } = await writePlugin(yaml, {
      "req.sh": "#!/bin/sh\nexit 0\n",
      "dep.sh": "#!/bin/sh\nprintf '%s/%s' \"$PLAYBOOK_INPUT_REQUIREMENTS_ATTEMPT\" \"$PLAYBOOK_ATTEMPT\" > \"$PLAYBOOK_WORKSPACE/attempt.txt\"\nexit 0\n",
    }, "skip.yaml");
    const entries = await loadPlaybooks(dir);
    const loaded = entries.entries.find((entry) => entry.file.endsWith("skip.yaml")) ?? entries.entries[0]!;
    const store = new RunStore(path.join(dir, "runs"));
    await store.init();
    const fake = fakePaseo();
    fake.workspace.workspaceDirectory = dir;
    const runtime = new Runtime(store, { autoStartAgents: false });
    runtimes.push(runtime);
    await runtime.attach(fake.paseo as never);
    const run = await runtime.startPlaybook({ id: "m", workspaceId: "ws", cwd: "/" }, "skip", { mode: "stop" }, { playbook: loaded.playbook! });
    await until(() => store.get(run.id)!.steps.requirements!.status === "skipped");
    await new Promise((resolve) => setTimeout(resolve, 80));
    const dependent = store.get(run.id)!.steps.dependent!;
    const value = await import("node:fs/promises").then((fs) => fs.readFile(path.join(dir, "attempt.txt"), "utf8").catch(() => "missing"));
    expect(dependent.status).toBe("skipped");
    expect(value).toBe("missing");
  });

  it("does not start a later dependent after a failed requirements attempt; records the failure", async () => {
    const yaml = `
title: Failure
steps:
  - id: requirements
    script: { run: fail.sh }
  - id: dependent
    needs: [requirements]
    script: { run: dep.sh }
    inputs:
      requirements_attempt: "{{ steps.requirements.attempt }}"
`;
    const { dir } = await writePlugin(yaml, {
      "fail.sh": "#!/bin/sh\nexit 1\n",
      "dep.sh": "#!/bin/sh\nprintf '%s/%s' \"$PLAYBOOK_INPUT_REQUIREMENTS_ATTEMPT\" \"$PLAYBOOK_ATTEMPT\" > \"$PLAYBOOK_WORKSPACE/attempt.txt\"\nexit 0\n",
    }, "failure.yaml");
    const entries = await loadPlaybooks(dir);
    const loaded = entries.entries.find((entry) => entry.file.endsWith("failure.yaml")) ?? entries.entries[0]!;
    const store = new RunStore(path.join(dir, "runs"));
    await store.init();
    const fake = fakePaseo();
    fake.workspace.workspaceDirectory = dir;
    const runtime = new Runtime(store, { autoStartAgents: false });
    runtimes.push(runtime);
    await runtime.attach(fake.paseo as never);
    const run = await runtime.startPlaybook({ id: "m", workspaceId: "ws", cwd: "/" }, "failure", {}, { playbook: loaded.playbook! });
    await until(() => store.get(run.id)!.status === "failed");
    const requirements = store.get(run.id)!.steps.requirements!;
    const dependent = store.get(run.id)!.steps.dependent!;
    const value = await import("node:fs/promises").then((fs) => fs.readFile(path.join(dir, "attempt.txt"), "utf8").catch(() => "missing"));
    expect(requirements.status).toBe("failed");
    expect(requirements.attempts.at(-1)!.outcome).toBe("failure");
    expect(dependent.status).not.toBe("completed");
    expect(dependent.status).not.toBe("running");
    expect(value).toBe("missing");
  });

  it("rejects an attempt reference in an ask transition", async () => {
    const yaml = `
title: Ask
steps:
  - id: req
    script: { run: req.sh }
    on:
      success: { ask: "attempt {{ steps.req.attempt }}" }
`;
    const { dir } = await writePlugin(yaml, { "req.sh": "#!/bin/sh\nexit 0\n" }, "ask.yaml");
    const entries = await loadPlaybooks(dir);
    const loaded = entries.entries.find((entry) => entry.file.endsWith("ask.yaml")) ?? entries.entries[0]!;
    expect(loaded.errors.length).toBeGreaterThan(0);
  });

  it("rejects an attempt_outcome reference in a playbook output", async () => {
    const yaml = `
title: Out
outputs:
  attempt_out: { type: string, value: "{{ steps.req.attempt_outcome }}" }
steps:
  - id: req
    script: { run: req.sh }
`;
    const { dir } = await writePlugin(yaml, { "req.sh": "#!/bin/sh\nexit 0\n" }, "outcome-out.yaml");
    const entries = await loadPlaybooks(dir);
    const loaded = entries.entries.find((entry) => entry.file.endsWith("outcome-out.yaml")) ?? entries.entries[0]!;
    expect(loaded.errors.length).toBeGreaterThan(0);
  });
});