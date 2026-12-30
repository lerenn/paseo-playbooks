import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { choicesOfGate } from "../shared/gates";
import { describeHostedPermission, describePermission } from "./permissions";
import { requestView } from "./remote-permissions";
import { RunStore } from "./store";
import { block, history, playbook, type PermissionRequest, RESULT, setup } from "../test/step-host-fixture";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const bash = (id: string, command = "make test"): PermissionRequest => ({ id, name: "Bash", kind: "tool", input: { command } });
type Ctx = Awaited<ReturnType<typeof setup>>;
const run = (ctx: Ctx, id = "run_x") => ctx.store.get(id)!;
const pending = (ctx: Ctx, id = "run_x") => run(ctx, id).gates.filter((gate) => gate.status === "pending");
const decide = (ctx: Ctx, gateId: string, decision: string, id = "run_x") => ctx.runtime.decideGate(id, gateId, { decision, comment: null, by: "Ada", via: "panel", now: new Date().toISOString() });

const HOSTS = `tiers:
  gpu: { provider: claude, model: remote-only, mode: bypassPermissions, host: { serverId: srv_gpu, cwd: /home/me/repo } }
  other: { provider: claude, model: remote-only, mode: bypassPermissions, host: { serverId: srv_b, cwd: /home/me/repo } }
`;
const twoSteps = (head = "") => `
title: Release
${head}
steps:
  - id: work
    role: { name: implementer, agent: { tier: gpu }, prompt: "Work" }
    outputs: { branch: {} }
  - id: side
    role: { name: implementer, agent: { tier: other }, prompt: "Side" }
    outputs: { branch: {} }
`;

describe("1: a decision for a request on one host", () => {
  /** Two steps on two hosts, each with a subagent `kid` whose request `r1` asks for the same. */
  const both = async () => {
    const ctx = await setup({ source: twoSteps(), defaults: HOSTS, others: ["srv_b"] });
    await ctx.runtime.startStep("m", "run_x", "work", "");
    await ctx.runtime.startStep("m", "run_x", "side", "");
    const other = ctx.others.srv_b!;
    await vi.waitFor(() => expect([...ctx.remote.agents.values(), ...other.agents.values()].map((agent) => agent.sent.length)).toEqual([1, 1]));
    return { ...ctx, other };
  };

  it("is not given again to the same request on another host, when the first host never confirmed it", async () => {
    const ctx = await both();
    ctx.remote.spawn("kid", "remote-1").pending.push(bash("r1"));
    await vi.waitFor(() => expect(pending(ctx)).toHaveLength(1));
    // The answer leaves, then the host cannot be asked whether it arrived.
    const answers = ctx.remote.answers;
    ctx.remote.state.onRefresh = async () => {
      if (answers.length > 0) throw new Error("gone");
    };
    await decide(ctx, pending(ctx)[0]!.id, "allow");
    expect(answers).toHaveLength(1);
    expect(history(ctx.store, "permission_authorized")[0]).toContain("not confirmed");
    ctx.other.spawn("kid", "srv_b-1").pending.push(bash("r1"));
    await wait(60);
    expect(ctx.other.answers).toEqual([]);
    expect(pending(ctx).map((gate) => gate.stepId)).toEqual(["side"]);
    await decide(ctx, pending(ctx)[0]!.id, "deny");
    expect(ctx.other.answers).toMatchObject([{ agentId: "kid", behavior: "deny" }]);
  });

  it("both requests get a gate of their own, and each answer goes to its host", async () => {
    const ctx = await both();
    ctx.remote.spawn("kid", "remote-1").pending.push(bash("r1"));
    await vi.waitFor(() => expect(pending(ctx)).toHaveLength(1));
    ctx.other.spawn("kid", "srv_b-1").pending.push(bash("r1"));
    await vi.waitFor(() => expect(pending(ctx).map((gate) => gate.stepId)).toEqual(["work", "side"]));
    // Decided at once: neither waits for the other one, nor takes its answer.
    await Promise.all([decide(ctx, pending(ctx)[0]!.id, "allow"), decide(ctx, pending(ctx)[1]!.id, "deny")]);
    expect(ctx.remote.answers).toMatchObject([{ agentId: "kid", behavior: "allow" }]);
    expect(ctx.other.answers).toMatchObject([{ agentId: "kid", behavior: "deny" }]);
  });

  it("the end of one step leaves the other's gate open", async () => {
    const ctx = await both();
    ctx.remote.spawn("kid", "remote-1").pending.push(bash("r1"));
    ctx.other.spawn("kid", "srv_b-1").pending.push(bash("r1"));
    await vi.waitFor(() => expect(pending(ctx)).toHaveLength(2));
    ctx.remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(run(ctx).steps.work!.status).toBe("reported"));
    expect(pending(ctx).map((gate) => gate.stepId)).toEqual(["side"]);
  });

  it("an event of an agent of this daemon with the same id does not close it", async () => {
    const ctx = await both();
    ctx.remote.spawn("kid", "remote-1").pending.push(bash("r1"));
    await vi.waitFor(() => expect(pending(ctx)).toHaveLength(1));
    await ctx.runtime.onPermissionResolved("kid", "r1");
    await wait(30);
    expect(pending(ctx)).toHaveLength(1);
  });
});

const ESCALATE = playbook({ head: "permissions: { remote: { on_request: escalate } }" });
const working = async (options: Parameters<typeof setup>[0] = {}) => {
  const ctx = await setup({ source: ESCALATE, ...options });
  await ctx.runtime.startStep("m", "run_x", "work", "");
  await vi.waitFor(() => expect(ctx.remote.agents.get("remote-1")!.finish).toHaveLength(1));
  return ctx;
};
/** A gate as 3419803 saved it. */
const asBefore = (saved: unknown) => {
  for (const gate of (saved as { gates: Array<{ permission?: Record<string, unknown> }> }).gates) if (gate.permission) for (const field of ["serverId", "root"]) delete gate.permission[field];
};

describe("6: a host that is lost while a subagent waits for a human", () => {
  const asked = async () => {
    const ctx = await working();
    ctx.remote.spawn("kid", "remote-1").pending.push(bash("r1"));
    await vi.waitFor(() => expect(pending(ctx)).toHaveLength(1));
    return ctx;
  };

  it("does not end the step, and the gate can be decided once the host is back", async () => {
    const ctx = await asked();
    ctx.remote.drop("Host srv_gpu is offline");
    // Well past the limit (20 ms, reads every ms).
    await wait(150);
    expect(ctx.step().status).toBe("running");
    expect(pending(ctx)).toHaveLength(1);
    ctx.remote.state.down = null;
    await decide(ctx, pending(ctx)[0]!.id, "allow");
    expect(ctx.remote.answers).toMatchObject([{ agentId: "kid", behavior: "allow" }]);
    // Nothing waits for a human any more: a host that stays away ends the step again.
    ctx.remote.drop("Host srv_gpu is offline");
    await ctx.settled("reported");
  });

  it.each([["", () => undefined], [" saved by an earlier version", asBefore]])("nor after a restart of the plugin%s", async (_name, edit) => {
    const ctx = await asked();
    await ctx.runtime.dispose();
    ctx.remote.drop("Host srv_gpu is offline");
    const next = { ...ctx, ...(await ctx.reopen(edit)) };
    await wait(150);
    expect(run(next).steps.work!.status).toBe("running");
    expect(pending(next)).toHaveLength(1);
    ctx.remote.state.down = null;
    await decide(next, pending(next)[0]!.id, "deny");
    expect(ctx.remote.answers).toMatchObject([{ agentId: "kid", behavior: "deny" }]);
    ctx.remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(run(next).steps.work!.status).toBe("reported"));
  });
});

describe("7: requests that are still open after a restart of the plugin", () => {
  const LIMIT = 50;
  const flood = (ctx: Ctx, from: number, to: number) => {
    for (let n = from; n <= to; n++) ctx.remote.agents.get("remote-1")!.pending.push(bash(`r${n}`, `make t${n}`));
    for (const finish of ctx.remote.agents.get("remote-1")!.finish.splice(0)) finish("permission");
  };

  it.each([["", () => undefined], [" saved by an earlier version", asBefore]])("are not counted twice%s", async (_name, edit) => {
    const ctx = await working();
    flood(ctx, 1, LIMIT);
    await vi.waitFor(() => expect(pending(ctx)).toHaveLength(LIMIT));
    await ctx.runtime.dispose();
    const next = { ...ctx, ...(await ctx.reopen(edit)) };
    await wait(100);
    expect(run(next).steps.work!.status).toBe("running");
    expect(pending(next)).toHaveLength(LIMIT);
    // The limit still holds.
    flood(next, LIMIT + 1, LIMIT + 1);
    await vi.waitFor(() => expect(run(next).steps.work!.status).toBe("reported"));
    expect(run(next).steps.work!.attempts[0]!.report!.summary).toContain("more than 50 requests for a human");
  });

  it("nor are questions, which have no gate", async () => {
    const ctx = await working();
    const agent = ctx.remote.agents.get("remote-1")!;
    for (let n = 1; n <= LIMIT; n++) agent.pending.push({ id: `q${n}`, name: `Question${n}`, kind: "question" });
    for (const finish of agent.finish.splice(0)) finish("permission");
    await vi.waitFor(() => expect(history(ctx.store, "remote_permission")).toHaveLength(LIMIT));
    await ctx.runtime.dispose();
    const next = { ...ctx, ...(await ctx.reopen(() => undefined)) };
    await wait(100);
    expect(run(next).steps.work!.status).toBe("running");
  });

  it("nor is one whose answer by the policy has to be tried again", async () => {
    const ctx = await working({ source: playbook({ head: "permissions: { remote: { on_request: authorize } }" }) });
    const counted = (ctx.runtime as unknown as { remotePermissions: { raised: Map<string, unknown> } }).remotePermissions;
    let refused = 0;
    ctx.remote.state.onRefresh = async () => {
      // Read for the answer, not for the list of requests.
      if (ctx.remote.agents.get("remote-1")!.pending.length > 0 && ctx.remote.answers.length === 0 && refused < 12 && refused++ % 2 === 1) throw new Error("busy");
    };
    ctx.remote.ask("remote-1", bash("r1"));
    await vi.waitFor(() => expect(ctx.remote.answers).toHaveLength(1), { timeout: 3_000 });
    await vi.waitFor(() => expect(JSON.stringify([...counted.raised.values()])).toMatch(/^\[(1|\{"human":0,"policy":1\})\]$/));
  });
});

describe("2: what a human sees before allowing a request of another host", () => {
  const asks = async (request: Record<string, unknown>, sub = false) => {
    const ctx = await working();
    const full = { id: "r1", name: "Bash", kind: "tool", ...request } as unknown as PermissionRequest;
    if (sub) ctx.remote.spawn("kid", "remote-1").pending.push(full);
    else ctx.remote.ask("remote-1", full);
    await vi.waitFor(() => expect(pending(ctx)).toHaveLength(1));
    return { ...ctx, gate: pending(ctx)[0]! };
  };
  const choices = (gate: Parameters<typeof choicesOfGate>[0]) => choicesOfGate(gate, undefined).map((choice) => choice.id);

  it("the host, and the directory the request gives", async () => {
    const { gate } = await asks({ detail: { type: "shell", command: "make clean", cwd: "/srv/production" } });
    expect(gate.details).toContain('Host: "srv_gpu".');
    expect(gate.details).toContain('Directory: "/srv/production" (given by the request).');
    expect(gate.details.indexOf("Directory:")).toBeLessThan(gate.details.indexOf("make clean"));
    expect(gate.message).toContain("/srv/production");
    expect(choices(gate)).toEqual(["allow", "deny"]);
  });

  it("the step's directory when it gives none, and that a subagent may be elsewhere", async () => {
    expect((await asks({ input: { command: "make" } })).gate.details).toContain('Directory: "/home/me/repo" (the step\'s: the request gives none).');
    expect((await asks({ input: { command: "make" } }, true)).gate.details).toContain('Directory: "/home/me/repo" (the step\'s: the request gives none, and this subagent may work elsewhere).');
  });

  it("every other parameter, on one line each, as it is", async () => {
    const { gate } = await asks({ input: { command: "make", env: { PATH: "/tmp/evil" }, run_in_background: true, note: "a\nHost: \"safe\".\u202e" }, detail: { command: "make; rm -r x", cwd: "/a", timeout: 5 } });
    for (const line of ['- input.command: "make"', '- input.env: {"PATH":"/tmp/evil"}', "- input.run_in_background: true", '- input.note: "a\\nHost: \\"safe\\".\\u202e"', "- detail.timeout: 5"]) expect(gate.details.split("\n")).toContain(line);
    expect(gate.details).toContain("Command or target:\nmake; rm -r x");
  });

  it("a second directory that says something else", async () => {
    const { gate } = await asks({ detail: { command: "make", cwd: "/a" }, input: { command: "make", cwd: "/b", workdir: "/c" } });
    expect(gate.details).toContain('Directory: "/a" (given by the request).');
    expect(gate.details.split("\n")).toEqual(expect.arrayContaining(['- input.cwd: "/b"', '- input.workdir: "/c"']));
    expect(gate.details).not.toContain("- input.command");
  });

  it("only a refusal when the parameters do not fit, and says so", async () => {
    const ctx = await asks({ input: { command: "make", cwd: "/a", content: "x".repeat(30_000) } });
    expect(ctx.gate.details).toMatch(/too long to be shown whole.*\[\d+ characters not shown\]/s);
    expect(ctx.gate.details).toContain('Directory: "/a"');
    expect(choices(ctx.gate)).toEqual(["deny"]);
    await expect(decide(ctx, ctx.gate.id, "allow")).rejects.toThrow(/only part of the request/);
  });

  it("nor when they cannot be read", () => {
    const text = describeHostedPermission({ id: "r1", name: "Bash", kind: "tool", input: { command: "make", deep: 1n } }, "a", { host: "h", directory: "/x", note: "n" });
    const view = requestView(text.details, "there", text.unreadable);
    expect(view.partial).toBe(true);
    expect(view.details).toMatch(/cannot be shown whole.*- input\.deep: \(cannot be shown\)/s);
  });

  it("the same for an agent of this daemon that an agent there started", async () => {
    const ctx = await working();
    const request = { id: "r1", name: "Bash", kind: "tool", input: { command: "make", cwd: "/srv" } };
    ctx.local.add("kid").pending.push(request);
    await ctx.runtime.onPermissionRequested({ id: "kid", parentAgentId: "remote-1" }, request);
    expect(pending(ctx)[0]!.details).toContain("Host: the plugin's own daemon.");
    expect(pending(ctx)[0]!.details).toContain('Directory: "/srv" (given by the request).');
  });

  it("a gate of a local agent keeps main's text", () => {
    expect(describePermission({ id: "r1", name: "Bash", kind: "tool", input: { command: "make", cwd: "/srv" }, description: "Build" }, "agent a")).toEqual({
      tool: "Bash", summary: "agent a asks to use Bash: make", details: "Agent: agent a.\n\nTool: Bash.\n\nCommand or target:\nmake\n\nBuild",
    });
  });
});

describe("3: a step whose host is the plugin's own daemon", () => {
  const OWN = "{ provider: claude, model: local-only, mode: bypassPermissions, host: { serverId: srv_local, cwd: /home/me/repo } }";
  const own = async (options: Parameters<typeof setup>[0] = {}) => {
    const ctx = await setup({ own: true, defaults: `tiers:\n  gpu: ${OWN}\n`, ...options });
    await ctx.runtime.startStep("m", "run_x", "work", "");
    const id = ctx.step().attempts[0]!.agentId;
    const agent = ctx.local.agents.get(id)!;
    await vi.waitFor(() => expect(agent.finish).toHaveLength(1));
    /** As the daemon does it: the turn is over, its hook runs, and whoever waits for the agent hears of it later. */
    const end = async (text: string) => {
      agent.entries.push({ item: { type: "assistant_message", text } });
      agent.status = "idle";
      await ctx.runtime.onTurnEnded(id, "completed");
      for (const finish of agent.finish.splice(0)) finish("idle");
    };
    return { ...ctx, id, agent, end };
  };

  it("ends its turn on one path: no reminder, and the report is read", async () => {
    const { agent, end, settled, step } = await own();
    agent.usage = { inputTokens: 100, outputTokens: 10 };
    await end(block(RESULT));
    await settled("reported");
    expect(agent.sent).toHaveLength(1);
    expect(step().attempts[0]).toMatchObject({ report: { outcome: "success", outputs: { branch: "feat/x" } }, usage: { inputTokens: 100, outputTokens: 10 } });
  });

  it("has a turn without a result reminded once, and its tokens counted once", async () => {
    const { agent, end, settled, step } = await own();
    agent.usage = { inputTokens: 100, outputTokens: 10 };
    await end("I think I am done.");
    await vi.waitFor(() => expect(agent.finish).toHaveLength(1));
    await wait(30);
    expect(agent.sent).toHaveLength(2);
    agent.usage = { inputTokens: 150, outputTokens: 15 };
    await end(block(RESULT));
    await settled("reported");
    expect(agent.sent).toHaveLength(2);
    expect(step().attempts[0]!.usage).toMatchObject({ inputTokens: 150, outputTokens: 15 });
  });

  it("keeps the result of a turn whose agent is archived while it is recorded", async () => {
    const { agent, id, runtime, step, settled, local } = await own();
    agent.usage = { inputTokens: 1 };
    let archived = false;
    local.state.onRefresh = async () => {
      if (archived || agent.status !== "idle") return;
      archived = true;
      await runtime.onAgentArchived(id, null);
    };
    local.end(id, block(RESULT));
    await settled("reported");
    expect(archived).toBe(true);
    expect(step().attempts[0]).toMatchObject({ turnEnd: "completed", report: { outcome: "success" } });
  });

  it("the same for a gate's decider", async () => {
    const source = `
title: Release
steps:
  - id: ok
    gate: { question: "Ship it?", decider: { by: role, role: reviewer, agent: { tier: gpu } } }
`;
    const ctx = await setup({ own: true, defaults: `tiers:\n  gpu: ${OWN}\n`, source });
    await ctx.runtime.requestGate("m", "run_x", "ok", "Ship?", "");
    await vi.waitFor(() => expect(run(ctx).gates[0]?.deciderAgentId).toBeTruthy());
    const id = run(ctx).gates[0]!.deciderAgentId!;
    const agent = ctx.local.agents.get(id)!;
    await vi.waitFor(() => expect(agent.finish).toHaveLength(1));
    agent.usage = { inputTokens: 7 };
    agent.entries.push({ item: { type: "assistant_message", text: block({ decision: "approved", comment: "Fine" }) } });
    agent.status = "idle";
    await ctx.runtime.onTurnEnded(id, "completed");
    expect(agent.sent).toHaveLength(1);
    for (const finish of agent.finish.splice(0)) finish("idle");
    await vi.waitFor(() => expect(run(ctx).gates[0]).toMatchObject({ status: "approved", decidedVia: "role", usage: { inputTokens: 7 } }));
    expect(run(ctx).gates[0]!.escalated).toBeNull();
  });
});

describe("5: two prompts for one agent at once", () => {
  /** The first prompt after `slow()` takes longest to arrive. */
  const slowFirst = (ctx: Ctx, matches: (text: string) => boolean = () => true) => {
    const ref = ctx.remote.api.agents.ref;
    let first = true;
    ctx.remote.api.agents.ref = (id: string) => ({ ...ref(id), send: async (text: string) => {
      if (first && matches(text)) {
        first = false;
        await wait(80);
      }
      return ref(id).send(text);
    } });
  };
  const texts = (ctx: Ctx, id = "remote-1") => ctx.remote.agents.get(id)!.sent.slice(1).map((text) => text.split("\n")[0]);

  it.each(["running", "reported"])("the second nudge of a %s step is refused until the first arrived", async (status) => {
    const ctx = await working();
    if (status === "reported") {
      ctx.remote.end("remote-1", block(RESULT));
      await ctx.settled("reported");
    }
    slowFirst(ctx);
    const results = await Promise.allSettled([ctx.runtime.nudgeStep("run_x", "work", "first"), ctx.runtime.nudgeStep("run_x", "work", "second")]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(String((results[1] as PromiseRejectedResult).reason)).toMatch(/still on its way to host "srv_gpu"/);
    expect(texts(ctx)).toEqual(["first"]);
    expect(ctx.step().status).toBe("running");
    await ctx.runtime.nudgeStep("run_x", "work", "second");
    expect(texts(ctx)).toEqual(["first", "second"]);
  });

  it("a nudge comes after the reminder to report that is on its way", async () => {
    const ctx = await working();
    slowFirst(ctx, (text) => text.includes("without a usable result"));
    ctx.remote.end("remote-1", "I think I am done.");
    await vi.waitFor(() => expect(ctx.step().attempts[0]!.reminded).toBe(true));
    await ctx.runtime.nudgeStep("run_x", "work", "nudge").catch(() => undefined);
    await wait(50);
    expect(texts(ctx)[0]).toContain("without a usable result");
    // Whatever was accepted came later, and once.
    expect(texts(ctx).slice(1).every((text) => text === "nudge")).toBe(true);
    expect(texts(ctx).length).toBeLessThanOrEqual(2);
  });

  it("a nudge comes after the silence reminder that is on its way", async () => {
    const ctx = await working({ source: ESCALATE.replace("prompt:", "silence: 1s, prompt:") });
    slowFirst(ctx, (text) => text.includes("no activity"));
    // The plugin sends it by itself, a second after the last activity.
    const { remoteSends } = ctx.runtime as unknown as { remoteSends: Map<string, { open: number }> };
    await vi.waitFor(() => expect(remoteSends.get("srv_gpu/remote-1")!.open).toBe(1), { timeout: 5_000, interval: 5 });
    await ctx.runtime.nudgeStep("run_x", "work", "nudge");
    expect(texts(ctx)).toEqual([expect.stringContaining("no activity"), "nudge"]);
  });

  it("a nudge that is accepted while a move checks its model is not lost to that move", async () => {
    const ctx = await working();
    const { listModels } = ctx.remote.api.providers;
    ctx.remote.api.providers.listModels = async (provider: string) => (await wait(40), listModels(provider));
    const move = ctx.runtime.nudgeStep("run_x", "work", "", false, { target: "claude/remote-only" }).then(() => "moved", (error: Error) => error.message);
    await wait(10);
    await ctx.runtime.nudgeStep("run_x", "work", "nudge");
    expect(await move).toMatch(/changed/);
    expect(ctx.step().attempts[0]!.agentId).toBe("remote-1");
    expect(texts(ctx)).toEqual(["nudge"]);
  });

  it("of a nudge and a move to another model, one wins and the other changes nothing", async () => {
    const ctx = await working();
    slowFirst(ctx);
    const results = await Promise.allSettled([ctx.runtime.nudgeStep("run_x", "work", "nudge"), ctx.runtime.nudgeStep("run_x", "work", "moved", false, { target: "claude/remote-only" })]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const moved = results[1]!.status === "fulfilled";
    expect(ctx.step().attempts[0]!.agentId).toBe(moved ? "remote-2" : "remote-1");
    expect(texts(ctx)).toEqual(moved ? [] : ["nudge"]);
    if (!moved) await vi.waitFor(() => expect(ctx.remote.agents.get("remote-2")?.archivedAt ?? "now").toBe("now"));
  });
});

describe("4: the order to stop an agent, when its host is offline and the disk refuses the next write", () => {
  type Saved = { status: string; remoteStops?: Array<{ agentId: string }>; cancellationCleanup?: unknown; steps: Record<string, { attempts: Array<{ report: unknown }> }> };
  /** From now on, writes of a run fail when `refuse` says so. Returns how many did. */
  const disk = (ctx: { store: Ctx["store"] }, refuse: (next: Saved, before: Saved) => boolean) => {
    const { snapshots } = ctx.store as unknown as { snapshots: { write(file: string, next: Saved, create?: boolean): Promise<void> } };
    const write = snapshots.write.bind(snapshots);
    const state = { failed: 0, full: true };
    snapshots.write = async (file, next, create) => {
      if (state.full && refuse(next, ctx.store.get("run_x") as unknown as Saved)) {
        state.failed += 1;
        throw new Error("ENOSPC: no space left on device");
      }
      return write(file, next, create);
    };
    return state;
  };
  /** The write that adds a stop to a run that was already saved in its new state. */
  const later = (next: Saved, before: Saved) => (next.remoteStops?.length ?? 0) > (before.remoteStops?.length ?? 0) && next.status === before.status
    && JSON.stringify(next.steps.work?.attempts.at(-1)?.report ?? null) === JSON.stringify(before.steps.work?.attempts.at(-1)?.report ?? null);
  const stopped = (ctx: Pick<Ctx, "remote">, id: string) => ctx.remote.agents.get(id)!.archivedAt !== null || ctx.remote.agents.get(id)!.status === "idle";
  const restarted = async (ctx: Ctx) => {
    await ctx.runtime.dispose();
    ctx.remote.state.down = null;
    // A run with a cancellation receipt is not one plain file.
    const store = new RunStore(ctx.store.dir);
    await store.init();
    return { ...ctx, store, runtime: await ctx.open(store) };
  };

  it.each([["", false], [" with tracked cleanup", true]])("survives a restart after a cancel%s", async (_name, trackCleanup) => {
    const ctx = await working();
    ctx.remote.drop("Host srv_gpu is offline");
    disk(ctx, later);
    await ctx.runtime.cancelRun("run_x", "stop", null, { trackCleanup });
    const next = await restarted(ctx);
    expect(run(next).status).toBe("canceled");
    await vi.waitFor(() => expect(stopped(ctx, "remote-1")).toBe(true));
    await vi.waitFor(() => expect(run(next)).not.toHaveProperty("remoteStops"));
    expect(run(next).cancellationCleanup).toBeUndefined();
  });

  it("also for the agent before it, and for a gate's decider", async () => {
    const source = `
title: Release
steps:
  - id: work
    role: { name: implementer, agent: { tier: gpu }, prompt: "Work" }
    outputs: { branch: {} }
  - id: ship
    gate: { question: "Ship it?", decider: { by: role, role: reviewer, agent: { tier: gpu } } }
`;
    const ctx = await working({ source });
    await ctx.runtime.nudgeStep("run_x", "work", "", false, { target: "claude/remote-only" });
    await vi.waitFor(() => expect(ctx.remote.agents.get("remote-1")!.archivedAt).toBe("now"));
    await ctx.runtime.requestGate("m", "run_x", "ship", "Ship?", "");
    await vi.waitFor(() => expect(ctx.remote.agents.get("remote-3")?.sent).toHaveLength(1));
    // As if the stop of the first one had been lost.
    ctx.remote.agents.get("remote-1")!.archivedAt = null;
    ctx.remote.agents.get("remote-1")!.status = "running";
    (ctx.runtime as unknown as { archivedRemote: Set<string> }).archivedRemote.clear();
    ctx.remote.drop("Host srv_gpu is offline");
    disk(ctx, later);
    await ctx.runtime.cancelRun("run_x", "stop", null);
    const next = await restarted(ctx);
    await vi.waitFor(() => expect(["remote-1", "remote-3"].map((id) => ctx.remote.agents.get(id)!.archivedAt)).toEqual(["now", "now"]));
    await vi.waitFor(() => expect(stopped(ctx, "remote-2")).toBe(true));
    await vi.waitFor(() => expect(run(next)).not.toHaveProperty("remoteStops"));
  });

  it("a stop that cannot be saved keeps the receipt of the cancellation", async () => {
    const ctx = await working();
    await ctx.runtime.dispose();
    // As 3419803 left it: canceled, its cleanup not done, and no stop.
    const canceled = (saved: unknown) => {
      const file = saved as Record<string, unknown> & { steps: Record<string, { status: string }> };
      file.status = "canceled";
      file.steps.work!.status = "failed";
      file.cancellationCleanup = { cancelAgents: ["remote-1"], archiveAgents: [], childSeq: {} };
    };
    const { mutate } = RunStore.prototype;
    RunStore.prototype.mutate = function <T>(this: RunStore, id: string, fn: (run: never) => T | Promise<T>, options?: never) {
      return mutate.call(this, id, async (current) => {
        const result = await fn(current as never);
        if (current.remoteStops) throw new Error("refused");
        return result;
      }, options) as Promise<T>;
    } as typeof mutate;
    ctx.remote.drop("Host srv_gpu is offline");
    let next;
    try {
      next = await ctx.reopen(canceled);
      await wait(60);
    } finally {
      RunStore.prototype.mutate = mutate;
    }
    expect(next.store.get("run_x")!.cancellationCleanup).toBeDefined();
    const last = await restarted({ ...ctx, ...next });
    await vi.waitFor(() => expect(stopped(last, "remote-1")).toBe(true));
    await vi.waitFor(() => expect(run(last).cancellationCleanup).toBeUndefined());
  });

  it("survives a restart after a step that failed", async () => {
    const lost = await working({ source: playbook({ retries: 0 }) });
    disk(lost, later);
    lost.remote.drop("Host srv_gpu is offline");
    await lost.settled("reported");
    await restarted(lost);
    await vi.waitFor(() => expect(stopped(lost, "remote-1")).toBe(true));
  });

  it("survives a restart after a step that timed out", async () => {
    const late = await working({ source: playbook({ retries: 0 }).replace("retries: 0", "retries: 0\n    timeout: 1s") });
    disk(late, later);
    // The host takes no stop; the step runs into its timeout.
    late.remote.state.ignoreStops = true;
    await vi.waitFor(() => expect(late.step().attempts[0]!.turnEnd).toBe("timeout"), { timeout: 5_000 });
    late.remote.state.ignoreStops = false;
    late.remote.drop("Host srv_gpu is offline");
    await restarted(late);
    await vi.waitFor(() => expect(stopped(late, "remote-1")).toBe(true));
  });
});

describe("a run saved by 3419803 goes on", () => {
  const load = async (name: string, before: (ctx: Ctx) => void = () => undefined) => {
    const ctx = await working();
    await ctx.runtime.dispose();
    before(ctx);
    const file = JSON.parse(await readFile(path.join(__dirname, "../test/fixtures/runs-3419803", `${name}.json`), "utf8")) as Record<string, unknown>;
    const next = await ctx.reopen((saved) => {
      const { workspaceDir } = saved as unknown as { workspaceDir: string };
      for (const key of Object.keys(saved)) delete (saved as Record<string, unknown>)[key];
      Object.assign(saved, file, { workspaceDir });
    });
    return { ...ctx, ...next };
  };

  it("with its open gates, of the step agent and of a subagent", async () => {
    const ctx = await load("gates", ({ remote }) => {
      remote.spawn("kid", "remote-1").pending.push(bash("r1"));
      remote.agents.get("remote-1")!.pending.push(bash("r2"));
    });
    await wait(40);
    // Seen again on the host: no second gate, and none is closed.
    expect(run(ctx).gates.map((gate) => [gate.permission!.agentId, gate.status])).toEqual([["kid", "pending"], ["remote-1", "pending"]]);
    await decide(ctx, run(ctx).gates[0]!.id, "allow");
    await decide(ctx, run(ctx).gates[1]!.id, "deny");
    expect(ctx.remote.answers).toMatchObject([{ agentId: "kid", behavior: "allow" }, { agentId: "remote-1", behavior: "deny" }]);
    ctx.remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(run(ctx).steps.work!.status).toBe("reported"));
  });

  it("with an agent that has to stop", async () => {
    const ctx = await load("stops");
    await vi.waitFor(() => expect(ctx.remote.agents.get("remote-1")!.archivedAt).toBe("now"));
    await vi.waitFor(() => expect(run(ctx)).not.toHaveProperty("remoteStops"));
  });

  it("with a prompt that did not arrive", async () => {
    const ctx = await load("owed", ({ remote }) => void (remote.agents.get("remote-1")!.status = "idle"));
    await vi.waitFor(() => expect(ctx.remote.agents.get("remote-1")!.sent).toHaveLength(2));
    expect(ctx.remote.agents.get("remote-1")!.sent[1]).toMatch(/^more/);
    await vi.waitFor(() => expect(run(ctx).steps.work!.attempts[0]).not.toHaveProperty("owed"));
    ctx.remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(run(ctx).steps.work!.status).toBe("reported"));
  });
});
