import { execFileSync } from "node:child_process";
import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunSchema } from "../shared/types";
import { newRun } from "./engine";
import { checkoutSnapshot } from "./git";
import { loadPlaybooks } from "./loader";
import { Runtime } from "./runtime";
import { RunStore } from "./store";
import { stepTool } from "./tools";

const EXAMPLES = path.resolve(__dirname, "../examples/.paseo/plugins/playbooks");
const dirs: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup({ reuse, reuseReviewer = false, gate = false, isolated = false, immediate = false, draftPrompt = "Plan the change for {{ inputs.request }}." }: {
  reuse?: boolean; reuseReviewer?: boolean; gate?: boolean; isolated?: boolean; immediate?: boolean; draftPrompt?: string;
} = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "reentry-"));
  dirs.push(dataDir);
  const dir = path.join(dataDir, "checkout");
  const root = path.join(dir, ".paseo/plugins/playbooks");
  await mkdir(root, { recursive: true });
  await cp(path.join(EXAMPLES, "roles"), path.join(root, "roles"), { recursive: true });
  await writeFile(path.join(root, "plan.yaml"), immediate ? `
manager: { mode: none }
steps:
  - id: draft
    role: { name: reviewer, prompt: "Keep the worktree read-only. Current visit: {{ attempt }}" }
    outcomes: [again, success]
    on:
      again: { goto: draft, max_loops: 2 }
      success: end
` : `
inputs:
  request: { type: string, required: true }
steps:
  - id: draft
    role:
      name: implementer
      prompt: ${JSON.stringify(draftPrompt)}
      ${reuse === undefined ? "" : `reentry: { reuse_agent: ${reuse} }`}
    retries: 1
    inputs: [request]
    outputs:
      plan: { type: string }
  - id: review
    needs: [draft]
${gate ? `    gate: { question: "Approve?", choices: { approved: { label: Approve }, changes: { label: Changes, comment: required } } }`
    : `    role: { name: reviewer${reuseReviewer ? "" : ", reentry: { reuse_agent: false }"} }
    outcomes: [approved, changes]`}
    on:
      changes: { goto: draft }
`);
  const [entry] = (await loadPlaybooks(dir)).entries;
  expect(entry!.errors).toEqual([]);
  let store = new RunStore(path.join(dataDir, "runs"));
  await store.init();
  const runId = "run_plan";
  const workspaceId = "workspace";
  const managerId = immediate ? "" : "manager";
  const run = newRun({ id: runId, playbook: entry!.playbook!, workspaceId, workspaceDir: dir, projectId: "p", branch: null, managerAgentId: managerId, inputs: immediate ? {} : { request: "database change" }, now: new Date().toISOString() });
  if (isolated) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    git("init", "-b", "main");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "canary");
    const worktreePath = path.join(dataDir, "worktrees", runId);
    git("worktree", "add", "-b", "step-canary", worktreePath);
    run.worktree = { path: worktreePath, base: "main", branch: "step-canary", baseSha: git("rev-parse", "HEAD"), linked: [], state: "active", workspaceSnapshot: await checkoutSnapshot(dir) };
  }
  await store.create(run);

  type Session = {
    id: string; workspaceId: string; labels: Record<string, string>; status: string;
    provider: string; model: string | null; currentModeId: string | null; archivedAt: string | null;
    runtimeInfo: { sessionId: string | null };
  };
  const sessions = new Map<string, Session>();
  const archived: string[] = [];
  const sent = new Map<string, string[]>();
  const refuseSend = new Set<string>();
  const refusedPrompts: string[] = [];
  const metadata = { "kubernetes-sandbox.execution": { connectionId: "original", pool: "stack", privileged: false } };
  const ref = (id: string) => ({
    id,
    refresh: async () => ({ agent: sessions.get(id) ?? { id, status: "idle", provider: "claude", model: null } }),
    send: async (prompt: string) => {
      if (refuseSend.has(id)) {
        refusedPrompts.push(prompt);
        throw new Error("session could not open");
      }
      await runtime.sessions.noteOpened(id);
      sent.set(id, [...(sent.get(id) ?? []), prompt]);
    },
    archive: async () => {
      archived.push(id);
      sessions.get(id)!.archivedAt = new Date().toISOString();
    },
    reload: async () => undefined,
    timeline: { refetch: async () => ({ entries: [] }) },
  });
  const create = async ({ config, labels }: { config: { provider: string; modeId?: string }; labels: Record<string, string> }) => {
    const id = `agent-${sessions.size + 1}`;
    const [provider, ...model] = config.provider.split("/");
    sessions.set(id, { id, workspaceId, labels, provider: provider!, model: model.join("/"), currentModeId: config.modeId ?? null, status: "idle", archivedAt: null, runtimeInfo: { sessionId: `thread-${id}` } });
    return ref(id);
  };
  const workspace = { id: workspaceId, projectId: "p", workspaceDirectory: dir, metadata };
  let runtime = new Runtime(store, { autoStartAgents: false });
  runtimes.push(runtime);
  const paseo = {
    agents: { ref, list: async () => ({ entries: [], pageInfo: {} }) },
    workspaces: {
      ref: () => ({
        refresh: async () => workspace,
        agents: { create },
        terminals: {
          create: async ({ args }: { args: string[] }) => ({
            capture: async () => ({ lines: [args.at(-1)!] }),
            kill: async () => undefined,
          }),
        },
      }),
      list: async () => ({ entries: [workspace], pageInfo: {} }),
    },
  } as never;
  await runtime.attach(paseo);
  const reopen = async () => {
    await runtime.dispose();
    runtimes.splice(runtimes.indexOf(runtime), 1);
    store = new RunStore(store.dir);
    await store.init();
    runtime = new Runtime(store, { autoStartAgents: false });
    runtimes.push(runtime);
    await runtime.attach(paseo);
  };

  const getRun = () => store.get(runId)!;
  const draft = () => getRun().steps.draft!.attempts.at(-1)!;
  const start = (stepId: string) => runtime.startStep(managerId, runId, stepId, "");
  const submit = (agentId: string, attemptToken?: string) => {
    const tool = stepTool(runtime);
    const input = { outcome: "success", summary: "Plan submitted", outputs: { plan: "Original plan" }, attemptToken };
    return tool.execute(input as never, { agent: { id: agentId } } as never);
  };
  const finish = async (stepId: string, agentId: string, outcome: string, summary: string, outputs: Record<string, unknown> = {}) => {
    await runtime.report(agentId, { outcome, summary, outputs }, null, getRun().steps[stepId]!.attempts.at(-1)!.reportToken);
    await runtime.onTurnEnded(agentId, "completed");
    await runtime.completeStep(managerId, runId, stepId, { outcome, ...(stepId === "draft" ? { outputs: { plan: "Saved plan" } } : {}) });
  };
  return { runtime, store, runId, managerId, start, submit, finish, draft, getRun, sessions, sent, archived, metadata, refuseSend, refusedPrompts, reopen };
}

describe("agent step re-entry", () => {
  it.each([false, true])("reuses the author on a reviewer loopback (reviewer reuse: %s)", async (reuseReviewer) => {
    const run = await setup({ reuseReviewer });
    const author = (await run.start("draft")).agentId;
    expect(run.draft().reportToken).toBeUndefined();
    expect(await run.submit(author)).toMatchObject({ text: expect.stringContaining("recorded") });
    await run.runtime.onTurnEnded(author, "completed");
    await run.runtime.completeStep(run.managerId, run.runId, "draft", { outcome: "success", outputs: { plan: "Saved plan" } });
    expect(run.archived).toEqual([]);
    const reviewer = (await run.start("review")).agentId;
    expect(reviewer).not.toBe(author);
    await run.finish("review", reviewer, "changes", "Add a rollback test");

    expect(await run.start("draft")).toMatchObject({ agentId: author, attempt: 2 });
    expect(run.sent.get(author)![1]).not.toContain("database change");
    expect(run.draft().prompt).toContain("Plan the change for database change.");
    expect(run.sent.get(author)![1]).toContain("Saved plan");
    expect(run.sent.get(author)![1]).toContain("Add a rollback test");
    expect(run.draft()).toMatchObject({ n: 2, endedAt: null, report: null, turnEnd: null });
    expect(run.sent.get(author)![1]).toContain(run.draft().reportToken!);
    expect(await run.submit(author, "stale-token")).toMatchObject({ isError: true });
    expect(await run.submit(author)).toMatchObject({ isError: true });
    expect(run.draft().report).toBeNull();

    await run.finish("draft", author, "success", "Added the rollback test", { plan: "Revised plan" });
    expect(RunSchema.parse(run.getRun()).steps.draft!.attempts).toMatchObject([
      { n: 1, endedAt: expect.any(String), report: { outputs: { plan: "Original plan" } }, savedOutputs: { plan: "Saved plan" } },
      { n: 2, endedAt: expect.any(String), report: { outputs: { plan: "Revised plan" } } },
    ]);
    const { agentId: nextReviewer, attempt } = await run.start("review");
    expect(attempt).toBe(2);
    expect(nextReviewer).not.toBe(author);
    if (reuseReviewer) {
      expect(nextReviewer).toBe(reviewer);
      expect(run.getRun().history).toContainEqual(expect.objectContaining({ type: "step_reentry_resumed", stepId: "review" }));
    } else {
      expect(nextReviewer).not.toBe(reviewer);
    }
    await run.finish("review", nextReviewer, "approved", "Accepted");
    expect(run.getRun().status).toBe("completed");
    expect(run.archived.filter((id) => id === author)).toHaveLength(1);
    expect(run.getRun().history).toContainEqual(expect.objectContaining({ type: "step_reentry_resumed", stepId: "draft" }));
  });

  it("resumes the same session on a failure retry after a normal turn", async () => {
    const run = await setup();
    const author = (await run.start("draft")).agentId;
    await run.finish("draft", author, "failure", "Retry needed");
    expect(await run.start("draft")).toMatchObject({ agentId: author, attempt: 2 });
    expect(run.draft().reportToken).toBeDefined();
    expect(await run.submit(author)).toMatchObject({ isError: true });
    expect(await run.submit(author, run.draft().reportToken)).toMatchObject({ text: expect.stringContaining("recorded") });
  });

  it("passes a gate answer back to the same author", async () => {
    const run = await setup({ gate: true });
    const author = (await run.start("draft")).agentId;
    await run.finish("draft", author, "success", "Drafted", { plan: "Plan" });
    const gate = await run.runtime.requestGate(run.managerId, run.runId, "review", "Review", "");
    await run.runtime.decideGate(run.runId, gate.id, { decision: "changes", comment: "Explain recovery", by: "human", via: "panel", now: new Date().toISOString() });
    expect(await run.start("draft")).toMatchObject({ agentId: author, attempt: 2 });
    expect(run.sent.get(author)![1]).toContain("Explain recovery");
    expect(run.sent.get(author)![1]).toContain("Saved plan");
  });

  it.each(["busy", "archived", "workspace moved", "sandbox changed", "send refused"])("falls back with the saved outputs when the session is %s", async (reason) => {
    const run = await setup({ isolated: true });
    const author = (await run.start("draft")).agentId;
    await run.finish("draft", author, "success", "Drafted", { plan: "Plan" });
    const reviewer = (await run.start("review")).agentId;
    await run.finish("review", reviewer, "changes", "Add tests");
    const session = run.sessions.get(author)!;
    if (reason === "busy") session.status = "running";
    if (reason === "archived") session.archivedAt = new Date().toISOString();
    if (reason === "workspace moved") session.workspaceId = "other-workspace";
    if (reason === "sandbox changed") run.metadata["kubernetes-sandbox.execution"].connectionId = "replacement";
    if (reason === "send refused") run.refuseSend.add(author);

    const starter = await run.start("draft");
    expect(starter.attempt).toBe(2);
    expect(starter.agentId).not.toBe(author);
    expect(run.sent.get(author)).toHaveLength(1);
    if (reason === "send refused") {
      expect(run.refusedPrompts).toHaveLength(1);
      expect(run.refusedPrompts[0]).not.toContain("Plan the change for");
      expect(run.refusedPrompts[0]).not.toContain("ISOLATED RUN");
      expect(run.refusedPrompts[0]).toContain("Add tests");
    }
    expect(run.sent.get(starter.agentId)![0]).toContain("ISOLATED RUN");
    expect(run.sent.get(starter.agentId)![0]).toContain("Plan the change for database change.");
    expect(run.sent.get(starter.agentId)![0]).toContain(run.draft().prompt);
    expect(run.sent.get(starter.agentId)![0]).toContain("Saved plan");
    expect(run.sent.get(starter.agentId)![0]).toContain("Add tests");
    expect(run.getRun().history).toContainEqual(expect.objectContaining({ type: "step_reentry_fallback", stepId: "draft" }));
  });

  it("sends successive deltas, preserving changing bindings and naming duplicate feedback once", async () => {
    const run = await setup({ reuseReviewer: true });
    const author = (await run.start("draft")).agentId;
    const feedback = "Add a rollback test";
    await run.runtime.report(author, { outcome: "success", summary: "Drafted", outputs: { plan: feedback } });
    await run.runtime.onTurnEnded(author, "completed");
    await run.runtime.completeStep(run.managerId, run.runId, "draft", { outcome: "success", outputs: { plan: feedback } });
    const reviewer = (await run.start("review")).agentId;
    await run.finish("review", reviewer, "changes", feedback);
    await run.store.mutate(run.runId, (current) => { current.inputs.request = feedback; });

    expect(await run.start("draft")).toMatchObject({ agentId: author, attempt: 2 });
    const second = run.sent.get(author)![1]!;
    const secondToken = run.draft().reportToken!;
    expect(second).toContain(secondToken);
    expect(second).not.toContain("Plan the change for");
    expect(second).toContain(`inputs.request: ${feedback}`);
    expect(second).toContain("saved output plan: (same text as inputs.request)");
    expect(second).toContain("Feedback to address (from the previous round):\n(same text as inputs.request)");
    expect(second.split(feedback)).toHaveLength(2);
    expect(run.draft().prompt).toContain(`Plan the change for ${feedback}.`);

    await run.runtime.report(author, { outcome: "success", summary: "Revised", outputs: { plan: feedback } }, null, secondToken);
    await run.runtime.onTurnEnded(author, "completed");
    await run.runtime.completeStep(run.managerId, run.runId, "draft", { outcome: "success", outputs: { plan: feedback } });
    expect((await run.start("review")).agentId).toBe(reviewer);
    await run.finish("review", reviewer, "changes", "Confirm timing");
    expect(await run.start("draft")).toMatchObject({ agentId: author, attempt: 3 });
    const third = run.sent.get(author)![2]!;
    expect(third).toContain("Confirm timing");
    expect(third).toContain(run.draft().reportToken!);
    expect(third).not.toContain(secondToken);
    expect(third).not.toContain(feedback);
    expect(third).not.toContain("Plan the change for");
    expect(await run.submit(author, secondToken)).toMatchObject({ isError: true });
  });

  it("omits the unchanged preamble on immediate managerless loopbacks in one conversation", async () => {
    const run = await setup({ isolated: true, immediate: true });
    await vi.waitFor(() => expect(run.getRun().steps.draft!.status).toBe("running"));
    const author = run.draft().agentId;
    const tokens = [];
    for (const visit of [1, 2, 3]) {
      // The completed turn drives the next attempt itself, like the live managerless canary.
      await vi.waitFor(() => expect(run.sent.get(author)).toHaveLength(visit));
      const prompt = run.sent.get(author)![visit - 1]!;
      expect(run.draft()).toMatchObject({ n: visit, agentId: author });
      if (visit === 1) {
        expect(prompt).toContain("ISOLATED RUN");
        expect(prompt).toContain("Keep the worktree read-only. Current visit: 1");
      } else {
        expect(prompt).not.toContain("ISOLATED RUN");
        expect(prompt).not.toContain("Keep the worktree read-only");
        expect(prompt).toContain(`attempt: ${visit}`);
        expect(prompt).toContain(run.draft().reportToken!);
        tokens.push(run.draft().reportToken);
      }
      await run.runtime.report(author, { outcome: visit === 3 ? "success" : "again", summary: `Visit ${visit}`, outputs: {} }, null, run.draft().reportToken);
      await run.runtime.onTurnEnded(author, "completed");
    }
    expect(new Set(tokens).size).toBe(2);
    expect(run.getRun().status).toBe("completed");
  });

  it("sends full instructions if the isolation preamble changes on the same thread", async () => {
    const run = await setup({ isolated: true });
    const author = (await run.start("draft")).agentId;
    await run.finish("draft", author, "success", "Drafted", { plan: "Plan" });
    const reviewer = (await run.start("review")).agentId;
    await run.finish("review", reviewer, "changes", "Add tests");
    await run.store.mutate(run.runId, (current) => { current.worktree!.linked = ["new-submodule"]; });

    expect(await run.start("draft")).toMatchObject({ agentId: author, attempt: 2 });
    expect(run.sent.get(author)![1]).toContain("ISOLATED RUN");
    expect(run.sent.get(author)![1]).toContain("Submodules linked there: new-submodule.");
    expect(run.sent.get(author)![1]).toContain("Plan the change for database change.");
  });

  it.each(["ready", "in flight"])("includes isolation in the full payload after a reload when the next visit is %s", async (phase) => {
    const run = await setup({ isolated: true });
    const author = (await run.start("draft")).agentId;
    await run.finish("draft", author, "success", "Drafted", { plan: "Plan" });
    const reviewer = (await run.start("review")).agentId;
    await run.finish("review", reviewer, "changes", "Add tests");
    if (phase === "in flight") {
      await run.start("draft");
      expect(run.sent.get(author)![1]).not.toContain("ISOLATED RUN");
    }

    await run.reopen();
    if (phase === "ready") expect(await run.start("draft")).toMatchObject({ agentId: author, attempt: 2 });
    const latest = run.sent.get(author)!.at(-1)!;
    expect(run.draft()).toMatchObject({ n: 2, agentId: author });
    expect(latest).toContain("ISOLATED RUN");
    expect(latest).toContain(run.draft().prompt);
    expect(latest).toContain(run.draft().reportToken!);
  });

  it("rerenders a changed binding inside a command", async () => {
    const run = await setup({ draftPrompt: "Run `review {{ inputs.request }}` now." });
    const author = (await run.start("draft")).agentId;
    await run.finish("draft", author, "success", "Drafted", { plan: "Plan" });
    const reviewer = (await run.start("review")).agentId;
    await run.finish("review", reviewer, "changes", "Repeat the check");
    await run.store.mutate(run.runId, (current) => { current.inputs.request = "new-target"; });

    expect(await run.start("draft")).toMatchObject({ agentId: author, attempt: 2 });
    expect(run.sent.get(author)![1]).toContain("Run `review new-target` now.");
    expect(run.sent.get(author)![1]).not.toContain("review database change");
  });

  it.each(["new thread", "unknown thread"])("uses a full prompt when the same agent handle has a %s", async (reason) => {
    const run = await setup();
    const author = (await run.start("draft")).agentId;
    await run.finish("draft", author, "success", "Drafted", { plan: "Plan" });
    const reviewer = (await run.start("review")).agentId;
    await run.finish("review", reviewer, "changes", "Add tests");
    run.sessions.get(author)!.runtimeInfo.sessionId = reason === "new thread" ? "replacement-thread" : null;

    expect(await run.start("draft")).toMatchObject({ agentId: author, attempt: 2 });
    expect(run.sent.get(author)![1]).toContain(run.draft().prompt);
    expect(run.sent.get(author)![1]).toContain("Plan the change for database change.");
  });

  it("keeps the existing archive, fresh start and report contract with the explicit opt-out", async () => {
    const run = await setup({ reuse: false });
    const author = (await run.start("draft")).agentId;
    expect(run.draft().reportToken).toBeUndefined();
    await run.finish("draft", author, "success", "Drafted", { plan: "Plan" });
    expect(run.archived).toContain(author);
    const reviewer = (await run.start("review")).agentId;
    await run.finish("review", reviewer, "changes", "Add tests");

    const next = await run.start("draft");
    expect(next).toMatchObject({ attempt: 2 });
    expect(next.agentId).not.toBe(author);
    expect(run.sent.get(next.agentId)![0]).toContain("Add tests");
    expect(run.sent.get(next.agentId)![0]).not.toContain("Saved plan");
    expect(run.getRun().history.some(({ type }) => type.startsWith("step_reentry"))).toBe(false);
  });
});
