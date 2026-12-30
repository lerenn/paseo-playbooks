import { describe, expect, it, vi } from "vitest";
import { block, history, REPORT, RESULT, setup } from "../test/step-host-fixture";
import { runCompact, runFull } from "./tools";

async function started(branches?: string[]) {
  const ctx = await setup(branches ? { branches } : {});
  await ctx.runtime.startStep("m", "run_x", "work", "");
  const attempt = () => ctx.step().attempts[0]!;
  const agent = ctx.remote.agents.get("remote-1")!;
  const reminded = () => vi.waitFor(() => expect(agent.sent).toHaveLength(2));
  const viewed = () => [runCompact, runFull].map((view) => (view(ctx.store.get("run_x")!) as unknown as { steps: Record<string, unknown> }).steps.work);
  return { ...ctx, attempt, agent, reminded, viewed };
}

describe("the branch a remote step says it pushed", () => {
  it("is asked for in the result block", async () => {
    const { agent } = await started();
    const { systemPrompt } = (agent.options as { config: { systemPrompt: string } }).config;
    expect(systemPrompt).toMatch(/"branch": /);
    expect(systemPrompt).toMatch(/- branch: the branch you pushed, or null if you changed nothing/);
  });

  it("completes the step when origin has it, and is stored with its commit", async () => {
    const { remote, settled, attempt, viewed } = await started(["feat/x"]);
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(attempt()).toMatchObject({ report: REPORT, branch: "feat/x", branchCheck: { result: "found", commit: expect.stringMatching(/^[0-9a-f]{40}$/) } });
    for (const view of viewed()) expect(view).toMatchObject({ branch: "feat/x", branchCheck: { result: "found" } });
  });

  it("is asked for once more when origin does not have it, then found", async () => {
    const { remote, settled, attempt, agent, reminded, push } = await started([]);
    remote.end("remote-1", block(RESULT));
    await reminded();
    expect(agent.sent[1]).toMatch(/branch "feat\/x" is not on `origin`/);
    expect(attempt()).toMatchObject({ report: null, branch: "feat/x", branchCheck: { result: "missing" } });
    await push("feat/x");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(attempt()).toMatchObject({ report: REPORT, branchCheck: { result: "found" } });
  });

  it("goes to the manager when it is still missing", async () => {
    const { remote, local, settled, attempt, reminded } = await started([]);
    remote.end("remote-1", block(RESULT));
    await reminded();
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(attempt()).toMatchObject({ report: null, branchCheck: { result: "missing" } });
    await vi.waitFor(() => expect(local.agents.get("m")!.sent.join("\n")).toMatch(/could not record its result: .*"feat\/x" is not on `origin`/));
  });

  it("does not fail the step when it cannot be checked, and never shows as verified", async () => {
    const { store, remote, local, settled, attempt, viewed } = await started();
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(attempt()).toMatchObject({ report: REPORT, branch: "feat/x", branchCheck: { result: "unverified", detail: expect.stringMatching(/no `origin`/) } });
    expect(history(store, "remote_branch_unverified")).toEqual([expect.stringMatching(/"feat\/x".*no `origin`/)]);
    for (const view of viewed()) expect(view).toMatchObject({ branchCheck: { result: "unverified" } });
    await vi.waitFor(() => expect(local.agents.get("m")!.sent.join("\n")).toMatch(/branch "feat\/x" could not be checked/));
  });

  it("is unverified, even if a branch of that name exists, when the host's checkout is another repository", async () => {
    const { remote, settled, attempt } = await started(["feat/x"]);
    remote.state.originUrl = "git@github.com:someone/else.git";
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(attempt().branchCheck).toMatchObject({ result: "unverified", detail: expect.stringMatching(/another repository/) });
  });

  it("is checked against the host's origin when it is the same repository", async () => {
    const { remote, origin, settled, attempt } = await started(["feat/x"]);
    remote.state.originUrl = origin;
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(attempt().branchCheck).toMatchObject({ result: "found" });
  });

  it("may be null when nothing changed", async () => {
    const { remote, settled, attempt } = await started([]);
    remote.end("remote-1", block({ ...RESULT, branch: null }));
    await settled("reported");
    expect(attempt()).toMatchObject({ report: REPORT, branch: null });
    expect(attempt()).not.toHaveProperty("branchCheck");
  });

  it.each([
    ["left out", REPORT, /no "branch"/],
    ["read as an option by git", { ...RESULT, branch: "--upload-pack=x" }, /branch "--upload-pack=x" starts with/],
    ["a URL", { ...RESULT, branch: "https://evil.example/r.git" }, /branch ".*" contains/],
  ])("is a problem when %s, told with the other problems", async (_name, result, message) => {
    const { remote, agent, reminded, attempt } = await started(["feat/x"]);
    remote.end("remote-1", block({ ...result, outputs: {} }));
    await reminded();
    expect(agent.sent[1]).toMatch(message);
    expect(agent.sent[1]).toMatch(/missing output "branch"/);
    expect(attempt()).not.toHaveProperty("branchCheck");
  });

  it("is not needed for a failure, and a missing one does not hold the failure back", async () => {
    const { remote, settled, attempt } = await started([]);
    remote.end("remote-1", block({ outcome: "failure", summary: "no GPU" }));
    await settled("reported");
    expect(attempt()).toMatchObject({ report: { outcome: "failure", summary: "no GPU" } });
    const other = await started([]);
    other.remote.end("remote-1", block({ outcome: "failure", summary: "half done", branch: "feat/x" }));
    await other.settled("reported");
    expect(other.attempt()).toMatchObject({ report: { outcome: "failure" }, branch: "feat/x", branchCheck: { result: "missing" } });
  });
});
