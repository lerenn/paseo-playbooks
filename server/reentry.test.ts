import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RunSchema } from "../shared/types";
import { newRun } from "./engine";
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

async function setup({ reuse, reuseReviewer = false, gate = false }: { reuse?: boolean; reuseReviewer?: boolean; gate?: boolean } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "reentry-"));
  dirs.push(dir);
  const root = path.join(dir, ".paseo/plugins/playbooks");
  await mkdir(root, { recursive: true });
  await cp(path.join(EXAMPLES, "roles"), path.join(root, "roles"), { recursive: true });
  await writeFile(path.join(root, "plan.yaml"), `
inputs:
  request: { type: string, required: true }
steps:
  - id: draft
    role:
      name: implementer
      prompt: "Plan the change for {{ inputs.request }}."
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
  const store = new RunStore(path.join(dir, "runs"));
  await store.init();
  const runId = "run_plan";
  const workspaceId = "workspace";
  const managerId = "manager";
  await store.create(newRun({ id: runId, playbook: entry!.playbook!, workspaceId, workspaceDir: dir, projectId: "p", branch: null, managerAgentId: managerId, inputs: { request: "database change" }, now: new Date().toISOString() }));

  type Session = {
    id: string; workspaceId: string; labels: Record<string, string>; status: string;
    provider: string; model: string | null; currentModeId: string | null; archivedAt: string | null;
  };
  const sessions = new Map<string, Session>();
  const archived: string[] = [];
  const sent = new Map<string, string[]>();
  const refuseSend = new Set<string>();
  const metadata = { "kubernetes-sandbox.execution": { connectionId: "original" } };
  const ref = (id: string) => ({
    id,
    refresh: async () => ({ agent: sessions.get(id) ?? { id, status: "idle", provider: "claude", model: null } }),
    send: async (prompt: string) => {
      if (refuseSend.has(id)) throw new Error("session could not open");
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
    sessions.set(id, { id, workspaceId, labels, provider: provider!, model: model.join("/"), currentModeId: config.modeId ?? null, status: "idle", archivedAt: null });
    return ref(id);
  };
  const workspace = { id: workspaceId, projectId: "p", workspaceDirectory: dir, metadata };
  const runtime = new Runtime(store, { autoStartAgents: false });
  runtimes.push(runtime);
  await runtime.attach({
    agents: { ref, list: async () => ({ entries: [], pageInfo: {} }) },
    workspaces: {
      ref: () => ({ refresh: async () => workspace, agents: { create } }),
      list: async () => ({ entries: [workspace], pageInfo: {} }),
    },
  } as never);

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
  return { runtime, store, runId, managerId, start, submit, finish, draft, getRun, sessions, sent, archived, metadata, refuseSend };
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
    expect(run.sent.get(author)![1]).toContain("database change");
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
    const run = await setup();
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
    expect(run.sent.get(starter.agentId)![0]).toContain("Saved plan");
    expect(run.sent.get(starter.agentId)![0]).toContain("Add tests");
    expect(run.getRun().history).toContainEqual(expect.objectContaining({ type: "step_reentry_fallback", stepId: "draft" }));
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
