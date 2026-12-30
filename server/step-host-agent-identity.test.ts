import { describe, expect, it, vi } from "vitest";
import type { Run } from "../shared/types";
import { newRun } from "./engine";
import { block, type PermissionRequest, playbook, REPORT, RESULT, setup } from "../test/step-host-fixture";

// An agent id is unique on its daemon only. Here a daemon of another host and the plugin's own gave the same one, `local-3`, to two agents.

type Ctx = Awaited<ReturnType<typeof setup>>;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const run = (ctx: Pick<Ctx, "store">, id = "run_x"): Run => ctx.store.get(id)!;
const SAME = "local-3";
const DEFAULTS = `tiers:
  gpu: { provider: claude, model: remote-only, mode: bypassPermissions, host: { serverId: local, cwd: /home/me/repo } }
  here: { provider: claude, model: local-only }
`;

/** The host `local` has two agents: the next one it creates is `local-3`. */
const twoDaemons = async (options: Parameters<typeof setup>[0] = {}) => {
  const ctx = await setup({ others: ["local"], defaults: DEFAULTS, ...options });
  const there = ctx.others.local!;
  for (const id of ["a", "b"]) there.add(id);
  return { ...ctx, there };
};
type Two = Awaited<ReturnType<typeof twoDaemons>>;
const startHosted = async (ctx: Two) => {
  await ctx.runtime.startStep("m", "run_x", "work", "");
  expect(ctx.step().attempts[0]!.agentId).toBe(SAME);
  await vi.waitFor(() => expect(ctx.there.agents.get(SAME)!.finish).toHaveLength(1));
};
/** `run_y`, of manager `n`, has no `host` at all. */
const addLocalRun = async (ctx: Two, change: (step: Run["playbook"]["steps"][number]) => object = () => ({})) => {
  const { playbook: hosted, workspaceDir } = run(ctx);
  const here = { ...structuredClone(hosted), permissions: undefined as never };
  const step = here.steps.find((candidate) => candidate.kind === "agent")!;
  here.steps = [{ ...step, agent: { provider: "claude", model: "local-only" }, ...change(step) }];
  await ctx.store.create(newRun({ id: "run_y", playbook: here, workspaceId: "ws-y", workspaceDir, projectId: "p", branch: null, managerAgentId: "n", inputs: {}, now: new Date().toISOString() }));
  expect(run(ctx, "run_y").version).not.toBe(2);
  ctx.local.add("n");
};
const startLocal = async (ctx: Two) => {
  await ctx.runtime.startStep("n", "run_y", "work", "");
  expect(run(ctx, "run_y").steps.work!.attempts[0]!.agentId).toBe(SAME);
};
/** The steps of two runs. */
const twoRuns = async (options: Parameters<typeof setup>[0] = {}, change?: Parameters<typeof addLocalRun>[1]) => {
  const ctx = await twoDaemons(options);
  await startHosted(ctx);
  await addLocalRun(ctx, change);
  await startLocal(ctx);
  return ctx;
};
/** Two steps of one run: `work` on the host, `side` here. */
const SIDE = `
title: Release
steps:
  - id: work
    retries: 1
    role: { name: implementer, agent: { tier: gpu }, prompt: "Work" }
    outputs: { branch: {} }
  - id: side
    role: { name: implementer, agent: { tier: here }, prompt: "Side" }
  - id: last
    needs: [work, side]
    gate: { question: "Done?" }
`;
const oneRun = async (source = SIDE) => {
  const ctx = await twoDaemons({ source });
  await startHosted(ctx);
  ctx.local.add("n");
  await ctx.runtime.startStep("m", "run_x", "side", "");
  expect(run(ctx).steps.side!.attempts[0]!.agentId).toBe(SAME);
  return ctx;
};
const here = (ctx: Two) => ctx.local.agents.get(SAME)!;
const there = (ctx: Two) => ctx.there.agents.get(SAME)!;
const untouched = { archivedAt: null, reloads: 0, status: "running" };

describe("steps of two runs", () => {
  it("the result of the hosted agent goes to its own step", async () => {
    const ctx = await twoRuns();
    ctx.there.end(SAME, block(RESULT));
    await ctx.settled("reported");
    expect(ctx.step().attempts[0]).toMatchObject({ report: REPORT, turnEnd: "completed" });
    expect(run(ctx, "run_y").steps.work).toMatchObject({ status: "running", attempts: [{ report: null }] });
    expect(here(ctx)).toMatchObject(untouched);
  });

  it("also when the other agent is created while that result is being read", async () => {
    const ctx = await twoDaemons();
    await startHosted(ctx);
    await addLocalRun(ctx);
    let started: Promise<void> | undefined;
    // The conversation is read first, then what the agent spent and where it pushed.
    ctx.there.state.onTimeline = async () => void (await (started ??= startLocal(ctx)));
    ctx.there.end(SAME, block(RESULT));
    await ctx.settled("reported");
    expect(ctx.step().attempts[0]).toMatchObject({ report: REPORT });
    expect(run(ctx, "run_y").steps.work).toMatchObject({ status: "running", attempts: [{ report: null }] });
  });

  it("a result without a report has only the hosted agent asked again", async () => {
    const ctx = await twoRuns();
    ctx.there.end(SAME, "I am done.");
    await vi.waitFor(() => expect(there(ctx).sent).toHaveLength(2));
    expect(here(ctx).sent).toHaveLength(1);
    expect(run(ctx, "run_y").steps.work!.attempts[0]!.reminded).toBeFalsy();
  });

  it("the timeout of one is not cleared by the end of the other", async () => {
    const ctx = await twoRuns({ source: playbook().replace("retries: 1", "retries: 1\n    timeout: 1s") }, () => ({ timeoutMs: undefined }));
    await ctx.runtime.report(SAME, { outcome: "success", summary: "Done", outputs: { branch: "feat/y" } });
    await ctx.runtime.onTurnEnded(SAME, "completed");
    expect(run(ctx, "run_y").steps.work!.status).toBe("reported");
    expect(ctx.step().status).toBe("running");
    await vi.waitFor(() => expect(ctx.step()).toMatchObject({ status: "reported", attempts: [{ turnEnd: "timeout" }] }), { timeout: 3000 });
  });
});

describe("steps of one run", () => {
  it("completing the one here stops its own agent only", async () => {
    const ctx = await oneRun();
    await ctx.runtime.completeStep("m", "run_x", "side", { outcome: "success", summary: "Done" });
    // Kept for another pass, but it does not work any more.
    expect(here(ctx)).toMatchObject({ reloads: 1, status: "idle" });
    await wait(30);
    expect(there(ctx)).toMatchObject(untouched);
    expect(run(ctx)).not.toHaveProperty("remoteStops");
    expect(ctx.step().status).toBe("running");
  });

  it("completing the one here archives its own agent only, when it is not kept", async () => {
    const ctx = await oneRun(SIDE.replace("agent: { tier: here }, ", "agent: { tier: here }, reentry: { reuse_agent: false }, "));
    await ctx.runtime.completeStep("m", "run_x", "side", { outcome: "success", summary: "Done" });
    expect(here(ctx).archivedAt).toBe("now");
    await wait(30);
    expect(there(ctx)).toMatchObject(untouched);
    expect(run(ctx)).not.toHaveProperty("remoteStops");
  });

  it("completing the hosted one archives its own agent only", async () => {
    const ctx = await oneRun();
    await ctx.runtime.completeStep("m", "run_x", "work", { outcome: "success", summary: "Done", outputs: { branch: "feat/x" } });
    await vi.waitFor(() => expect(there(ctx).archivedAt).toBe("now"));
    expect(here(ctx)).toMatchObject(untouched);
    expect(run(ctx).steps.side!.status).toBe("running");
  });

  it("each report and each end of a turn goes to its own step", async () => {
    const ctx = await oneRun();
    await ctx.runtime.report(SAME, { outcome: "success", summary: "Side done", outputs: {} });
    await ctx.runtime.onTurnEnded(SAME, "completed");
    expect(run(ctx).steps.side).toMatchObject({ status: "reported", attempts: [{ report: { summary: "Side done" } }] });
    expect(ctx.step()).toMatchObject({ status: "running", attempts: [{ report: null }] });
    ctx.there.end(SAME, block(RESULT));
    await ctx.settled("reported");
    expect(ctx.step().attempts[0]!.report).toEqual(REPORT);
    expect(run(ctx).steps.side!.attempts[0]!.report).toMatchObject({ summary: "Side done" });
  });

  it.each([["", false], [", with a cleanup that is kept until it is done", true]])("a canceled run stops both%s", async (_name, trackCleanup) => {
    const ctx = await oneRun();
    ctx.there.state.down = "Host local is offline";
    await ctx.runtime.cancelRun("run_x", "stop", null, { trackCleanup });
    expect(here(ctx).archivedAt).toBe("now");
    expect(run(ctx).remoteStops).toMatchObject([{ agentId: SAME, host: { serverId: "local" }, archive: true }]);
    await vi.waitFor(() => expect(run(ctx).cancellationCleanup).toBeUndefined());
    ctx.there.state.down = null;
    await vi.waitFor(() => expect(there(ctx).archivedAt).toBe("now"), { timeout: 3000 });
  });

  it("a permission given in a gate goes to the daemon that asked, not to a gate's decider here", async () => {
    const source = `
title: Release
permissions: { on_request: escalate }
steps:
  - id: work
    role: { name: implementer, agent: { tier: gpu }, prompt: "Work" }
    outputs: { branch: {} }
  - id: ship
    gate: { question: "Ship it?", decider: { by: role, role: reviewer, agent: { tier: here } } }
`;
    const ctx = await twoDaemons({ source });
    await startHosted(ctx);
    ctx.local.add("n");
    await ctx.runtime.requestGate("m", "run_x", "ship", "Ship?", "");
    await vi.waitFor(() => expect(run(ctx).gates[0]?.deciderAgentId).toBe(SAME));
    const request: PermissionRequest = { id: "r1", name: "Bash", kind: "tool", input: { command: "ls" } };
    ctx.there.ask(SAME, request);
    await vi.waitFor(() => expect(run(ctx).gates.find((gate) => gate.kind === "permission")?.status).toBe("pending"));
    const gate = run(ctx).gates.find((candidate) => candidate.kind === "permission")!;
    await ctx.runtime.decideGate("run_x", gate.id, { decision: "allow", comment: null, by: "Ada", via: "panel", now: new Date().toISOString() });
    expect(ctx.there.answers).toMatchObject([{ agentId: SAME, requestId: "r1", behavior: "allow" }]);
    expect(ctx.local.answers).toEqual([]);
  });
});

describe("steps on two hosts that gave the same id", () => {
  const source = `
title: Release
steps:
  - id: work
    role: { name: implementer, agent: { tier: one }, prompt: "Work" }
    outputs: { branch: {} }
  - id: side
    role: { name: implementer, agent: { tier: two }, prompt: "Side" }
    outputs: { branch: {} }
  - id: last
    needs: [work, side]
    gate: { question: "Done?" }
`;
  const tier = (serverId: string) => `{ provider: claude, model: remote-only, mode: bypassPermissions, host: { serverId: ${serverId}, cwd: /home/me/repo } }`;
  const twoHosts = async () => {
    // The ids of the first are `remote-1` and so on, and so are those of the host that is named `remote`.
    const ctx = await setup({ source, others: ["remote"], defaults: `tiers:\n  one: ${tier("srv_gpu")}\n  two: ${tier("remote")}\n` });
    const second = ctx.others.remote!;
    for (const stepId of ["work", "side"]) await ctx.runtime.startStep("m", "run_x", stepId, "");
    expect(["work", "side"].map((id) => run(ctx).steps[id]!.attempts.map((attempt) => [attempt.agentId, attempt.turnEnd]))).toEqual([[["remote-1", null]], [["remote-1", null]]]);
    await vi.waitFor(() => expect([ctx.remote, second].map((daemon) => daemon.agents.get("remote-1")!.finish.length)).toEqual([1, 1]));
    return { ...ctx, second };
  };

  it("each result goes to its own step", async () => {
    const ctx = await twoHosts();
    ctx.second.end("remote-1", block({ ...RESULT, summary: "Side done" }));
    await vi.waitFor(() => expect(run(ctx).steps.side).toMatchObject({ status: "reported", attempts: [{ report: { summary: "Side done" } }] }));
    expect(ctx.step()).toMatchObject({ status: "running", attempts: [{ report: null }] });
    ctx.remote.end("remote-1", block(RESULT));
    await ctx.settled("reported");
    expect(ctx.step().attempts[0]!.report).toEqual(REPORT);
  });

  it("the stop of one waits for its own host, and leaves the other alone", async () => {
    const ctx = await twoHosts();
    ctx.second.state.down = "Host remote is offline";
    await ctx.runtime.completeStep("m", "run_x", "side", { outcome: "success", summary: "Done", outputs: { branch: "feat/x" } });
    expect(run(ctx).remoteStops).toMatchObject([{ agentId: "remote-1", host: { serverId: "remote" } }]);
    await ctx.runtime.completeStep("m", "run_x", "work", { outcome: "success", summary: "Done", outputs: { branch: "feat/x" } });
    await vi.waitFor(() => expect(ctx.remote.agents.get("remote-1")!.archivedAt).toBe("now"));
    await vi.waitFor(() => expect(run(ctx).remoteStops).toMatchObject([{ agentId: "remote-1", host: { serverId: "remote" } }]));
    expect(run(ctx).remoteStops).toHaveLength(1);
    ctx.second.state.down = null;
    await vi.waitFor(() => expect(ctx.second.agents.get("remote-1")!.archivedAt).toBe("now"), { timeout: 3000 });
    await vi.waitFor(() => expect(run(ctx)).not.toHaveProperty("remoteStops"));
  });
});

describe("deciders of two gates", () => {
  const source = `
title: Release
steps:
  - id: ok
    gate: { question: "Ship it?", decider: { by: role, role: reviewer, agent: { tier: gpu } } }
  - id: fine
    gate: { question: "Fine?", decider: { by: role, role: reviewer, agent: { tier: here } } }
  - id: work
    role: { name: implementer, agent: { tier: gpu }, prompt: "Work" }
    outputs: { branch: {} }
`;
  const gate = (ctx: Two, stepId: string) => run(ctx).gates.find((candidate) => candidate.stepId === stepId)!;
  const deciders = async () => {
    const ctx = await twoDaemons({ source });
    await ctx.runtime.requestGate("m", "run_x", "ok", "Ship?", "");
    await vi.waitFor(() => expect(there(ctx)?.finish).toHaveLength(1));
    ctx.local.add("n");
    await ctx.runtime.requestGate("m", "run_x", "fine", "Fine?", "");
    await vi.waitFor(() => expect(gate(ctx, "fine")?.deciderAgentId).toBe(SAME));
    expect(gate(ctx, "ok").deciderAgentId).toBe(SAME);
    return ctx;
  };

  it("the one on the host decides its own gate", async () => {
    const ctx = await deciders();
    ctx.there.end(SAME, block({ decision: "approved", comment: "Good" }));
    await vi.waitFor(() => expect(gate(ctx, "ok")).toMatchObject({ status: "approved", decidedVia: "role" }));
    expect(gate(ctx, "fine")).toMatchObject({ status: "pending", escalated: null });
    await vi.waitFor(() => expect(there(ctx).archivedAt).toBe("now"));
    expect(here(ctx)).toMatchObject(untouched);
  });

  it("the one here decides its own gate, and is archived", async () => {
    const ctx = await deciders();
    await ctx.runtime.reportGateDecision(SAME, { decision: "approved", comment: "Fine" });
    await ctx.runtime.onTurnEnded(SAME, "completed");
    expect(gate(ctx, "fine")).toMatchObject({ status: "approved", decidedVia: "role" });
    expect(gate(ctx, "ok")).toMatchObject({ status: "pending", escalated: null });
    expect(here(ctx).archivedAt).toBe("now");
    await wait(30);
    expect(there(ctx)).toMatchObject(untouched);
  });
});

describe("an agent of this daemon that belongs to no run", () => {
  it("cannot report for the step of an agent elsewhere", async () => {
    const ctx = await twoDaemons();
    await startHosted(ctx);
    ctx.local.add(SAME);
    await expect(ctx.runtime.report(SAME, REPORT)).rejects.toThrow("not the current attempt");
    expect(ctx.step().attempts[0]!.report).toBeNull();
  });
});

describe("a canceled run whose receipt an earlier version wrote", () => {
  // It names the agents by their ids alone. 3419803 saved no order beside it, 705efd3 and 1becd42 did.
  it.each([["3419803", false], ["1becd42", true]])("%s: the hosted agent is stopped after the restart", async (_name, ordered) => {
    const ctx = await setup();
    await ctx.runtime.startStep("m", "run_x", "work", "");
    await ctx.runtime.dispose();
    const next = await ctx.reopen((saved) => {
      const file = saved as unknown as Record<string, unknown> & { steps: Record<string, { status: string; attempts: Array<{ host: unknown }> }> };
      file.status = "canceled";
      file.steps.work!.status = "failed";
      file.cancellationCleanup = { cancelAgents: ["remote-1"], archiveAgents: ["remote-1"], childSeq: {} };
      if (ordered) file.remoteStops = [{ agentId: "remote-1", host: file.steps.work!.attempts[0]!.host, archive: true, since: new Date().toISOString() }];
    });
    await vi.waitFor(() => expect(ctx.remote.agents.get("remote-1")!.archivedAt).toBe("now"));
    await vi.waitFor(() => expect(next.store.get("run_x")!.cancellationCleanup).toBeUndefined());
    await vi.waitFor(() => expect(next.store.get("run_x")!).not.toHaveProperty("remoteStops"));
  });
});

describe("an agent of this daemon that another agent started", () => {
  const request: PermissionRequest = { id: "r1", name: "Bash", kind: "tool", input: { command: "ls" } };
  const asks = async (labels: Record<string, string>) => {
    const ctx = await twoRuns({ source: playbook({ head: "permissions: { on_request: escalate }" }) });
    ctx.local.spawn("kid", SAME, labels).pending.push(request);
    await ctx.runtime.onPermissionRequested({ id: "kid", parentAgentId: SAME }, request);
    return ctx;
  };

  it("follows the run of its parent on the host", async () => {
    const ctx = await asks({ "paseo.parent-server-id": "local" });
    expect(run(ctx).gates).toMatchObject([{ kind: "permission", status: "pending", permission: { agentId: "kid", here: true } }]);
    expect(run(ctx, "run_y").gates).toEqual([]);
    expect(ctx.local.answers).toEqual([]);
  });

  it.each([["", {}], [", also when its parent is said to be here", { "paseo.parent-server-id": "srv_local" }]])("follows the run of its parent here%s", async (_name, labels) => {
    const ctx = await asks(labels as Record<string, string>);
    expect(ctx.local.answers).toMatchObject([{ agentId: "kid", behavior: "allow" }]);
    expect(run(ctx).gates).toEqual([]);
  });

  it("follows no run when its parent is on a host no run knows it on", async () => {
    const ctx = await asks({ "paseo.parent-server-id": "elsewhere" });
    expect(ctx.local.answers).toEqual([]);
    expect([...run(ctx).gates, ...run(ctx, "run_y").gates]).toEqual([]);
  });
});

describe("reading a conversation", () => {
  const texts = async (ctx: Two, agentId: string, reader?: string) =>
    (await ctx.runtime.readTimeline(agentId, { limit: 10 }, reader)).entries.map((entry) => (entry as unknown as { item: { text: string } }).item.text);
  const say = (ctx: Two) => {
    here(ctx).entries = [{ item: { type: "assistant_message", text: "I am here" } }];
    there(ctx).entries = [{ item: { type: "assistant_message", text: "I am there" } }];
  };

  it("a manager reads the agent of its own run", async () => {
    const ctx = await twoRuns();
    say(ctx);
    expect(await texts(ctx, SAME, "n")).toEqual(["I am here"]);
    expect(await texts(ctx, SAME, "m")).toEqual(["I am there"]);
  });

  it("anyone else reads the agent of this daemon, or names the host", async () => {
    const ctx = await twoRuns();
    say(ctx);
    expect(await texts(ctx, SAME)).toEqual(["I am here"]);
    expect(await texts(ctx, SAME, "someone")).toEqual(["I am here"]);
    expect(await texts(ctx, `local/${SAME}`)).toEqual(["I am there"]);
  });

  it("two agents of one run are told apart by their host", async () => {
    const ctx = await oneRun();
    say(ctx);
    await expect(texts(ctx, SAME, "m")).rejects.toThrow(`"local/${SAME}"`);
    expect(await texts(ctx, `local/${SAME}`, "m")).toEqual(["I am there"]);
  });

  it("an id that only a host has needs no name of the host", async () => {
    const ctx = await twoDaemons();
    await startHosted(ctx);
    there(ctx).entries = [{ item: { type: "assistant_message", text: "I am there" } }];
    expect(await texts(ctx, SAME)).toEqual(["I am there"]);
    expect(await texts(ctx, SAME, "someone")).toEqual(["I am there"]);
  });
});
