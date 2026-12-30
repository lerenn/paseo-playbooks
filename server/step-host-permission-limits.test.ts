import { describe, expect, it, vi } from "vitest";
import { choicesOfGate } from "../shared/gates";
import { openPermissionGate } from "./engine";
import { appliedRule, oneTimeRule, strictestPolicy } from "./permissions";
import { answerLost, block, history, playbook, type PermissionRequest, RESULT, setup } from "../test/step-host-fixture";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const bash = (id: string, command = "make test"): PermissionRequest => ({ id, name: "Bash", kind: "tool", input: { command } });
const PADDED = `echo ${"a".repeat(25_000)}; make deploy`;

async function asking(policy: string | null, source?: string) {
  const ctx = await setup({ source: source ?? playbook(policy ? { head: `permissions: { remote: { on_request: ${policy} } }` } : {}) });
  await ctx.runtime.startStep("m", "run_x", "work", "");
  await vi.waitFor(() => expect(ctx.remote.agents.get("remote-1")!.finish).toHaveLength(1));
  const run = () => ctx.store.get("run_x")!;
  const gate = async () => {
    await vi.waitFor(() => expect(run().gates.filter((entry) => entry.status === "pending")).toHaveLength(1));
    return run().gates.at(-1)!;
  };
  const decide = (gateId: string, decision: string) => ctx.runtime.decideGate("run_x", gateId, { decision, comment: null, by: "Ada", via: "panel", now: new Date().toISOString() });
  return { ...ctx, run, gate, decide };
}

describe("N2: a request too long to be shown whole", () => {
  it("shows its start and its end, says what is missing, and can only be refused", async () => {
    const { remote, gate, decide } = await asking("escalate");
    remote.ask("remote-1", bash("r1", PADDED));
    const opened = await gate();
    expect(opened.details).toContain("Command or target:\necho aaa");
    expect(opened.details).toContain("make deploy");
    expect(opened.details).toMatch(/\[[\d,. ]+ characters not shown\]/);
    expect(opened.details).toMatch(/cannot be allowed here.*on host "srv_gpu"/s);
    expect(opened.details.length).toBeLessThan(21_000);
    expect(choicesOfGate(opened, undefined).map((choice) => choice.id)).toEqual(["deny"]);
    await expect(decide(opened.id, "allow")).rejects.toThrow(/only part of the request/);
    expect(remote.answers).toEqual([]);
    expect((await gate()).status).toBe("pending");
    await decide(opened.id, "deny");
    expect(remote.answers).toMatchObject([{ requestId: "r1", behavior: "deny" }]);
  });

  it("closes when it is answered on its host", async () => {
    const { remote, gate, runtime, run } = await asking("escalate");
    remote.ask("remote-1", bash("r1", PADDED));
    const { id } = await gate();
    remote.agents.get("remote-1")!.pending = [];
    await runtime.watchEvents();
    await vi.waitFor(() => expect(run().gates.find((entry) => entry.id === id)!.status).toBe("dismissed"));
  });

  it("a gate cut by an earlier version of this plugin can only be refused too", async () => {
    const { remote, gate, decide, store } = await asking("escalate");
    remote.ask("remote-1", bash("r1"));
    const { id } = await gate();
    await store.mutate("run_x", (run) => void (run.gates.at(-1)!.details = "x".repeat(20_000)));
    await expect(decide(id, "allow")).rejects.toThrow(/only part of the request/);
  });

  it("is allowed under authorize, where nobody reads it, and a short one is shown whole", async () => {
    const allowed = await asking("authorize");
    allowed.remote.ask("remote-1", bash("r1", PADDED));
    await vi.waitFor(() => expect(allowed.remote.answers).toMatchObject([{ behavior: "allow" }]));
    const short = await asking("escalate");
    short.remote.ask("remote-1", bash("r1"));
    const opened = await short.gate();
    expect(opened.permission).not.toHaveProperty("partial");
    expect(choicesOfGate(opened, undefined).map((choice) => choice.id)).toEqual(["allow", "deny"]);
  });

  it("matches the exceptions against the whole command, never its shown part", () => {
    const options = [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }, { optionId: "reject_once", kind: "reject_once", name: "Deny" }];
    const toolCall = { toolCallId: "shell", title: "Execute shell command", kind: "execute", status: "pending", rawInput: { command: PADDED, commands: ["echo"] } };
    const request = {
      id: "r", provider: "copilot", name: "execute", kind: "tool", detail: { type: "shell", command: PADDED },
      actions: options.map(({ optionId, name }) => ({ id: optionId, label: name, behavior: optionId.startsWith("allow") ? "allow" : "deny" })),
      metadata: { toolCallId: "shell", rawRequest: { sessionId: "session", toolCall, options }, options },
    } as never;
    const rule = (command: string) => [{ provider: "copilot", tool: "execute", command }] as never;
    expect(oneTimeRule(request, rule(PADDED))).toBe(1);
    expect(oneTimeRule(request, rule(PADDED.slice(0, 20_000)))).toBeUndefined();
  });
});

describe("N3: an approval that its host never confirmed", () => {
  /** The host takes the answer; the reads that would confirm it fail. */
  async function unconfirmed() {
    const ctx = await asking("escalate");
    ctx.remote.ask("remote-1", bash("1"));
    const { id } = await ctx.gate();
    ctx.remote.state.onRefresh = async () => {
      if (ctx.remote.answers.length > 0) throw answerLost();
    };
    return { ...ctx, id };
  }

  it("is not worth a later request with the same id and content", async () => {
    const { remote, run, decide, store, id } = await unconfirmed();
    await decide(id, "allow").catch(() => undefined);
    expect(remote.answers).toHaveLength(1);
    // The link is back, and nothing is pending. Later the agent asks again.
    remote.state.onRefresh = null;
    await wait(100);
    remote.ask("remote-1", bash("1"));
    await vi.waitFor(() => expect(run().gates).toHaveLength(2));
    await wait(50);
    expect(run().gates[1]!.status).toBe("pending");
    expect(remote.answers).toHaveLength(1);
    expect(history(store, "permission_authorized")).toHaveLength(1);
  });

  it("nor one of the next turn", async () => {
    const { runtime, remote, run, decide, settled, id } = await unconfirmed();
    await decide(id, "allow").catch(() => undefined);
    remote.state.onRefresh = null;
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    await runtime.nudgeStep("run_x", "work", "More");
    remote.ask("remote-1", bash("1"));
    await vi.waitFor(() => expect(run().gates.filter((gate) => gate.status === "pending")).toHaveLength(1));
    expect(remote.answers).toHaveLength(1);
  });

  it("is given again while the request is still open, and the history says so", async () => {
    const { remote, run, decide, store, id } = await unconfirmed();
    remote.state.dropAnswers = true;
    await decide(id, "allow").catch(() => undefined);
    remote.state.dropAnswers = false;
    remote.state.onRefresh = null;
    await vi.waitFor(() => expect(remote.answers).toHaveLength(2));
    expect(run().gates).toHaveLength(1);
    await vi.waitFor(() => expect(history(store, "permission_answer_repeated")).toEqual([expect.stringMatching(/Bash.*allowed.*again.*not confirmed/)]));
  });
});

describe("N4: an agent of this daemon that an agent on another host started", () => {
  const raise = async (ctx: Awaited<ReturnType<typeof asking>>, parent = "remote-1") => {
    ctx.local.add("kid").pending.push(bash("r1"));
    await ctx.runtime.onPermissionRequested({ id: "kid", parentAgentId: parent }, bash("r1"));
  };

  it("is answered here, by the policy for other hosts", async () => {
    const allowed = await asking("authorize");
    await raise(allowed);
    expect(allowed.local.answers).toEqual([{ agentId: "kid", requestId: "r1", behavior: "allow" }]);
    expect(allowed.remote.answers).toEqual([]);
    expect(history(allowed.store, "permission_authorized")).toEqual([expect.stringMatching(/permissions\.remote\.on_request: authorize/)]);
    const denied = await asking("deny");
    await raise(denied);
    expect(denied.local.answers).toMatchObject([{ behavior: "deny", message: expect.stringContaining("permissions.remote.on_request") }]);
  });

  it("waits for a human unless the policy for other hosts is written, whatever the local one", async () => {
    const ctx = await asking(null, playbook({ head: "permissions: { on_request: authorize }" }));
    await raise(ctx);
    const opened = await ctx.gate();
    expect(ctx.local.answers).toEqual([]);
    await ctx.decide(opened.id, "allow");
    expect(ctx.local.answers).toEqual([{ agentId: "kid", requestId: "r1", behavior: "allow" }]);
    expect(ctx.remote.answers).toEqual([]);
  });

  it("is seen after a restart of the plugin too", async () => {
    const ctx = await asking("authorize");
    await ctx.runtime.dispose();
    const kid = ctx.local.add("kid", { labels: { "paseo.parent-agent-id": "remote-1", "paseo.parent-server-id": "srv_gpu" } });
    kid.pending.push(bash("r1"));
    ctx.local.api.agents.list = (async () => ({ entries: [{ agent: { id: "kid", archivedAt: null, labels: kid.labels, pendingPermissions: kid.pending } }] })) as never;
    await ctx.open();
    await vi.waitFor(() => expect(ctx.local.answers).toHaveLength(1));
  });
});

describe("R9: an agent of this daemon that says an agent on another host started it", () => {
  const rule = { provider: "copilot", tool: "execute", command: "git status" } as const;
  const RANK = ["authorize", "escalate", "deny"] as const;
  const pairs = RANK.flatMap((local) => RANK.map((remote) => [local, remote, RANK[Math.max(RANK.indexOf(local), RANK.indexOf(remote))]!] as const));

  it.each(pairs)("local %s and remote %s: %s", async (local, remote, expected) => {
    const ctx = await asking(null, playbook({ head: `permissions: { on_request: ${local}, remote: { on_request: ${remote} } }` }));
    ctx.local.add("kid").pending.push(bash("r1"));
    await ctx.runtime.onPermissionRequested({ id: "kid", parentAgentId: "remote-1" }, bash("r1"));
    expect(ctx.local.answers.map((answer) => answer.behavior)).toEqual(expected === "escalate" ? [] : [expected === "deny" ? "deny" : "allow"]);
    expect(ctx.run().gates).toHaveLength(expected === "escalate" ? 1 : 0);
    // The setting that decided is the one that is named.
    const by = RANK.indexOf(local) > RANK.indexOf(remote) ? `permissions.on_request: ${local}` : `permissions.remote.on_request: ${remote}`;
    const type = { authorize: "permission_authorized", escalate: "permission_escalated", deny: "permission_denied" }[expected];
    expect(history(ctx.store, type)).toEqual([expect.stringContaining(by)]);
    if (expected === "deny") expect(ctx.local.answers[0]!.message).toContain(by);
    // The agent on the other host itself still follows the policy for hosts only.
    ctx.remote.ask("remote-1", bash("r2"));
    await vi.waitFor(() => expect(remote === "escalate" ? ctx.run().gates.filter((gate) => gate.permission?.agentId === "remote-1") : ctx.remote.answers).toHaveLength(1));
    if (remote !== "escalate") expect(ctx.remote.answers[0]!.behavior).toBe(remote === "deny" ? "deny" : "allow");
  });

  it("needs an exception in every policy that asks a human", () => {
    const options = [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }, { optionId: "reject_once", kind: "reject_once", name: "Deny" }];
    const toolCall = { toolCallId: "shell", title: "Execute shell command", kind: "execute", status: "pending", rawInput: { command: "git status", commands: ["git"] } };
    const request = {
      id: "r1", provider: "copilot", name: "execute", kind: "tool", detail: { type: "shell", command: "git status" },
      actions: options.map(({ optionId, name }) => ({ id: optionId, label: name, behavior: optionId.startsWith("allow") ? "allow" : "deny" })),
      metadata: { toolCallId: "shell", rawRequest: { sessionId: "session", toolCall, options }, options },
    };
    const ruleOf = (permissions: Parameters<typeof strictestPolicy>[0]) => appliedRule(request, strictestPolicy(permissions));
    expect(ruleOf({ onRequest: "escalate", allow: [rule], remote: { onRequest: "escalate", allow: [rule] } })).toBe(1);
    expect(ruleOf({ onRequest: "escalate", remote: { onRequest: "escalate", allow: [rule] } })).toBeUndefined();
    expect(ruleOf({ onRequest: "escalate", allow: [rule], remote: { onRequest: "escalate" } })).toBeUndefined();
    expect(ruleOf({ onRequest: "authorize", remote: { onRequest: "escalate", allow: [rule] } })).toBe(1);
    expect(ruleOf({ onRequest: "escalate", allow: [rule], remote: { onRequest: "authorize" } })).toBe(1);
    expect(ruleOf({ onRequest: "deny", remote: { onRequest: "escalate", allow: [rule] } })).toBeUndefined();
  });

  it("the same when the host is this daemon under its id, whoever sees the request first", async () => {
    const own = "tiers:\n  gpu: { provider: claude, model: remote-only, mode: bypassPermissions, host: { serverId: srv_local, cwd: /home/me/repo } }\n";
    const ctx = await setup({ defaults: own, source: playbook({ head: "permissions: { on_request: deny, remote: { on_request: authorize } }" }) });
    await ctx.runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(ctx.remote.agents.get("remote-1")!.finish).toHaveLength(1));
    const kid = ctx.remote.spawn("kid", "remote-1", { "paseo.parent-server-id": "srv_local" });
    kid.pending.push(bash("r1"));
    await ctx.runtime.onPermissionRequested({ id: "kid", parentAgentId: "remote-1" }, bash("r1"));
    await vi.waitFor(() => expect(ctx.remote.answers).toHaveLength(1));
    kid.pending.push(bash("r2"));
    await vi.waitFor(() => expect(ctx.remote.answers).toHaveLength(2));
    expect(ctx.remote.answers.map((answer) => answer.behavior)).toEqual(["deny", "deny"]);
    ctx.remote.ask("remote-1", bash("r3"));
    await vi.waitFor(() => expect(ctx.remote.answers.at(-1)).toMatchObject({ agentId: "remote-1", behavior: "allow" }));
  });

  it("does not take the agents beside a hosted step for its own", async () => {
    const ctx = await asking("deny", playbook({ head: "permissions: { on_request: authorize, remote: { on_request: deny } }" }));
    await ctx.store.mutate("run_x", (run) => {
      openPermissionGate(run, { stepId: "work", agentId: "other", requestId: "r0", tool: "Bash", summary: "s", details: "" }, new Date().toISOString());
      run.gates.at(-1)!.chatAgentId = "chat";
    });
    for (const id of ["chat", "m"]) {
      ctx.local.add(id).pending.push(bash(`r-${id}`));
      await ctx.runtime.onPermissionRequested({ id, parentAgentId: null }, bash(`r-${id}`));
    }
    expect(ctx.local.answers).toEqual([{ agentId: "chat", requestId: "r-chat", behavior: "allow" }, { agentId: "m", requestId: "r-m", behavior: "allow" }]);
  });
});
