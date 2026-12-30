import { describe, expect, it, vi } from "vitest";
import { answerLost, block, connectionLost, history, HOST, playbook, REPORT, RESULT, setup } from "../test/step-host-fixture";
import { CreationClient } from "../node_modules/@getpaseo/client/dist/creation/index.js";
import { restartRun as engineRestart } from "./engine";
import { runFull } from "./tools";

describe("a step on another host", () => {
  it("creates its agent there, on the cwd, labeled and with no parent", async () => {
    const { runtime, local, remote, client, step } = await setup();
    const started = await runtime.startStep("m", "run_x", "work", "Ship it");
    expect(started).toEqual({ agentId: "remote-1", attempt: 1, target: "claude/claude-opus-5-5" });
    expect(client).toHaveBeenCalledWith("srv_gpu");
    expect(remote.opened).toEqual([{ cwd: HOST.cwd }]);
    expect(local.create).not.toHaveBeenCalled();
    const created = remote.create.mock.calls[0]![0] as { config: { provider: string; modeId: string; options?: unknown; systemPrompt: string }; labels: unknown };
    expect(created).not.toHaveProperty("parent");
    expect(created.labels).toEqual({ "playbooks/run": "run_x", "playbooks/step": "work", "playbooks/attempt": "1" });
    expect(created.config).toMatchObject({ provider: "claude/claude-opus-5-5", modeId: "bypassPermissions" });
    expect(created.config.options).toBeUndefined();
    expect(created.config.systemPrompt).toMatch(/push the branch, and name it/);
    expect(created.config.systemPrompt).toMatch(/fenced\n`json` block/);
    const [prompt] = remote.agents.get("remote-1")!.sent;
    expect(prompt).toContain(`Work in ${HOST.cwd}`);
    expect(prompt).toContain("Ship it");
    expect(prompt).toMatch(/push your branch/);
    expect(step().attempts[0]).toMatchObject({ agentId: "remote-1", host: HOST, target: "claude/claude-opus-5-5", agents: [{ agentId: "remote-1", why: "chain" }] });
  });

  it("completes from the json block of its last message", async () => {
    const { runtime, store, remote, local, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(step().attempts[0]).toMatchObject({ report: REPORT, turnEnd: "completed" });
    await vi.waitFor(() => expect(local.agents.get("m")!.sent.join("\n")).toMatch(/step "work" attempt 1 reported success: Pushed feat\/x/));
    await runtime.completeStep("m", "run_x", "work", { outcome: "success" });
    expect(store.get("run_x")!.status).toBe("completed");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.archivedAt).not.toBeNull());
    expect((runFull(store.get("run_x")!) as { steps: Record<string, unknown> }).steps.work).toMatchObject({ agentId: "remote-1", host: HOST });
  });

  it("keeps waiting while the turn runs", async () => {
    const { runtime, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", null, "timeout");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(step().status).toBe("running");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
  });

  it("asks once for a missing block, then leaves the step to the manager, who can read the conversation", async () => {
    const { runtime, store, remote, local, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    const agent = remote.agents.get("remote-1")!;
    remote.end("remote-1", "All done, see feat/x");
    await vi.waitFor(() => expect(agent.sent).toHaveLength(2));
    expect(agent.sent[1]).toMatch(/without a usable result for step "work": your last message has no fenced `json` block/);
    expect(agent.sent[1]).not.toMatch(/report_step_result/);
    expect(step().status).toBe("running");
    remote.end("remote-1", "I said it is done");
    await settled("reported");
    expect(step().attempts[0]).toMatchObject({ report: null, lastMessage: "I said it is done" });
    await vi.waitFor(() => expect(local.agents.get("m")!.sent.join("\n")).toMatch(/runs on host "srv_gpu" and the plugin could not record its result.*read_agent_conversation/s));
    expect(agent.sent).toHaveLength(2);
    expect((await runtime.readTimeline("remote-1", { limit: 10 })).entries).toHaveLength(4);
    await runtime.completeStep("m", "run_x", "work", { outcome: "success", summary: "read", outputs: { branch: "feat/x" } });
    expect(store.get("run_x")!.status).toBe("completed");
  });

  it("refuses outputs the step does not declare or misses, and says why", async () => {
    const { runtime, store, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    const agent = remote.agents.get("remote-1")!;
    remote.end("remote-1", block({ ...RESULT, outputs: { url: "x" } }));
    await vi.waitFor(() => expect(agent.sent).toHaveLength(2));
    expect(agent.sent[1]).toMatch(/missing output "branch".*unknown output "url"/);
    expect(agent.sent[1]).not.toMatch(/report_step_result/);
    expect(history(store, "remote_result_refused")).toHaveLength(1);
    expect(step().attempts[0]!.report).toBeNull();
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(step().attempts[0]!.report).toEqual(REPORT);
  });

  it("fails the step with a clear message when its turn fails, without moving to another provider", async () => {
    const { runtime, remote, local, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", "You've hit your weekly limit · resets 3pm", "error");
    await settled("reported");
    expect(step().attempts[0]).toMatchObject({ turnEnd: "failed", report: null });
    expect(remote.create).toHaveBeenCalledTimes(1);
    expect(local.create).not.toHaveBeenCalled();
  });
});

describe("a host that cannot take the step", () => {
  it("fails the attempt, names the host and never uses the local daemon", async () => {
    const { runtime, local, step } = await setup({ reachable: false });
    await expect(runtime.startStep("m", "run_x", "work", "")).rejects.toThrow(/step "work" attempt 1 failed: Paseo host "srv_gpu" cannot be reached: Host srv_gpu is offline/);
    expect(step().status).toBe("reported");
    expect(step().attempts[0]).toMatchObject({ agentId: "unstarted:run_x:work:1", host: HOST, report: { outcome: "failure", summary: expect.stringMatching(/"srv_gpu" cannot be reached/) } });
    expect(local.create).not.toHaveBeenCalled();
    await expect(runtime.nudgeStep("run_x", "work", "go")).rejects.toThrow(/no agent to nudge: it could not start on its host/);
    await runtime.completeStep("m", "run_x", "work", { outcome: "failure" });
    expect(step().status).toBe("ready");
  });

  it("fails the attempt when the cwd cannot be opened there", async () => {
    const { runtime, remote, local, step } = await setup();
    remote.state.openError = "no such directory";
    await expect(runtime.startStep("m", "run_x", "work", "")).rejects.toThrow(/host "srv_gpu" could not start an agent in \/home\/me\/repo: no such directory/);
    expect(step().status).toBe("reported");
    expect(local.create).not.toHaveBeenCalled();
  });

  it("applies the step's retries in a run with no manager, then fails the run with the reason", async () => {
    const { runtime, store, local, client, step } = await setup({ reachable: false, source: playbook({ mode: "none", retries: 1 }) });
    await (runtime as unknown as { tick(): Promise<void> }).tick();
    await vi.waitFor(() => expect(store.get("run_x")!.status).toBe("failed"));
    expect(step().attempts).toHaveLength(2);
    expect(client).toHaveBeenCalledTimes(2);
    expect(store.get("run_x")!.failure).toMatch(/"srv_gpu" cannot be reached/);
    expect(local.create).not.toHaveBeenCalled();
  });

  it("starts by itself and wakes the manager with the failure", async () => {
    const { runtime, local, settled } = await setup({ reachable: false, autoStart: true });
    await (runtime as unknown as { tick(): Promise<void> }).tick();
    await settled("reported");
    await vi.waitFor(() => expect(local.agents.get("m")!.sent.join("\n")).toMatch(/reported failure: Paseo host "srv_gpu" cannot be reached/));
  });

  it("fails a running step once its host stays out of reach", async () => {
    const { runtime, remote, local, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    remote.drop("connection lost");
    await settled("reported");
    expect(step().attempts[0]).toMatchObject({ turnEnd: "failed", report: { outcome: "failure", summary: expect.stringMatching(/lost contact with host "srv_gpu".*connection lost/) } });
    expect(local.create).not.toHaveBeenCalled();
  });

  it("survives a short interruption", async () => {
    const { runtime, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    remote.drop("blip");
    remote.state.down = null;
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    expect(step().status).toBe("running");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
  });

  it("treats an agent archived on its host as lost", async () => {
    const { runtime, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    remote.agents.get("remote-1")!.archivedAt = "now";
    remote.end("remote-1", null, "timeout");
    await settled("reported");
    expect(step().attempts[0]!.turnEnd).toBe("lost");
  });
});

describe("a connection lost while the agent is created", () => {
  /** The create call of the real SDK client: on a lost connection it does not reject, it waits for the next one. */
  const realCreate = () => {
    const creations = new CreationClient({
      supports: () => true, requestId: () => "req-1", observe: () => () => undefined,
      request: async () => Promise.reject(connectionLost()),
    } as never);
    return (options: Record<string, unknown>) => creations.createAgent(options as never) as never;
  };
  const tick = (runtime: unknown) => (runtime as { tick(): Promise<void> }).tick();
  const two = (mode = "") => `
title: Release
${mode}
steps:
  - id: work
    role: { name: implementer, agent: { tier: gpu } }
    outputs: { branch: {} }
  - id: side
    role: { name: implementer, agent: { tier: here } }
`;

  it("does not wait forever for a host that never comes back", async () => {
    const { runtime, remote, step } = await setup();
    remote.create.mockImplementation(realCreate());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const start = runtime.startStep("m", "run_x", "work", "").then(() => "started", (error: Error) => error.message);
      // Real time for the files, then the host's.
      for (const until = performance.now() + 5_000; performance.now() < until && remote.create.mock.calls.length === 0;) await new Promise((resolve) => setImmediate(resolve));
      expect(remote.create).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      vi.useRealTimers();
      expect(await start).toMatch(/attempt 1 failed: Paseo host "srv_gpu" cannot be reached: it did not create the agent within 2 min/);
    } finally {
      vi.useRealTimers();
    }
    expect(step().attempts).toHaveLength(1);
  });

  it("archives the agent that is created after the deadline", async () => {
    const { runtime, remote, clients, step } = await setup({ createMs: 20 });
    const open = remote.api.workspaces.open;
    remote.api.workspaces.open = async (input) => {
      const workspace = await open(input);
      clients[0]!.cut();
      return workspace;
    };
    await expect(runtime.startStep("m", "run_x", "work", "")).rejects.toThrow(/did not create the agent within/);
    expect(remote.agents.size).toBe(0);
    clients[0]!.restore();
    await vi.waitFor(() => expect(remote.agents.get("remote-1")?.archivedAt).toBe("now"));
    expect(remote.agents.get("remote-1")!.sent).toEqual([]);
    expect(step().attempts).toMatchObject([{ agentId: "unstarted:run_x:work:1" }]);
  });

  it.each(["create", "connect", "open"].flatMap((at) => [[at, "a manager"], [at, "no manager"]]))("does not hold the plugin's tick (%s, %s): a local step of the run still starts", async (at, who) => {
    const { runtime, store, remote, local, client } = await setup({ source: two() });
    await store.mutate("run_x", (run) => {
      if (who === "no manager") Object.assign(run, { managerAgentId: "", playbook: { ...run.playbook, managerMode: "none" } });
    });
    const never = () => new Promise<never>(() => undefined);
    if (at === "create") remote.create.mockImplementation(realCreate());
    if (at === "connect") client.mockImplementation(never);
    if (at === "open") remote.api.workspaces.open = never;
    (runtime as unknown as { options: { autoStartAgents: boolean } }).options.autoStartAgents = true;
    void tick(runtime);
    await vi.waitFor(() => expect(local.create).toHaveBeenCalled(), { timeout: 1_500 });
    // Later ticks are not held either, and the hosted step is not started twice.
    await tick(runtime);
    expect(client.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("does not hold start_playbook's first local step either", async () => {
    const { runtime, remote, local } = await setup({ source: two(), createMs: 200 });
    remote.create.mockImplementation(() => new Promise<never>(() => undefined));
    const ready = runtime.autoStartReady("m", "run_x");
    await vi.waitFor(() => expect(local.create).toHaveBeenCalled(), { timeout: 150 });
    expect(await ready).toMatchObject({ started: [{ stepId: "side" }], failed: [{ stepId: "work", error: expect.stringMatching(/cannot be reached/) }] });
  });
});

describe("a nudge that meets the end of the turn", () => {
  const again = { ...RESULT, summary: "Second pass" };
  /** A gate a test closes: whoever waits on it goes on once it is opened. */
  const barrier = () => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { wait: vi.fn(() => opened), open };
  };

  it("keeps the step running for the new turn while the old one is being read", async () => {
    const { runtime, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    const reading = barrier();
    remote.state.onTimeline = reading.wait;
    remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(reading.wait).toHaveBeenCalled());
    await runtime.nudgeStep("run_x", "work", "one more thing");
    remote.state.onTimeline = null;
    reading.open();
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    expect(step()).toMatchObject({ status: "running", attempts: [{ report: null }] });
    remote.end("remote-1", block(again));
    await settled("reported");
    expect(step().attempts).toMatchObject([{ report: { summary: "Second pass" } }]);
    // The prompt and the nudge: the old turn was not taken for one without a result.
    expect(remote.agents.get("remote-1")!.sent).toHaveLength(2);
  });

  it("is not answered by the older result when it comes during the branch check", async () => {
    const { runtime, remote, store, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    const checking = barrier();
    remote.state.onRefresh = checking.wait;
    remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(checking.wait).toHaveBeenCalled());
    // The nudge does not wait for the check.
    remote.state.onRefresh = null;
    await runtime.nudgeStep("run_x", "work", "one more thing");
    checking.open();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(step()).toMatchObject({ status: "running", attempts: [{ report: null }] });
    expect(history(store, "step_reported")).toEqual([]);
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    remote.end("remote-1", block(again));
    await settled("reported");
    expect(step().attempts).toMatchObject([{ report: { summary: "Second pass" } }]);
  });

  it("opens the step again when the old turn is being recorded, and records the new one", async () => {
    const { runtime, remote, store, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    const recording = barrier();
    const internals = runtime as unknown as { recordReport(...input: unknown[]): Promise<string> };
    const report = vi.spyOn(internals, "recordReport").mockImplementationOnce(async (...input) => {
      await recording.wait();
      report.mockRestore();
      return internals.recordReport(...input);
    });
    remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(recording.wait).toHaveBeenCalled());
    const nudged = runtime.nudgeStep("run_x", "work", "one more thing");
    recording.open();
    await nudged;
    expect(step().status).toBe("running");
    expect(history(store, "step_reopened")).toHaveLength(1);
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    remote.end("remote-1", block(again));
    await settled("reported");
    expect(step().attempts).toMatchObject([{ report: { summary: "Second pass" } }]);
  });

  it.each(["cancelRun", "pauseRun"] as const)("no reminder is sent once the run changed while the conversation was read (%s)", async (how) => {
    const { runtime, remote } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    const original = remote.api.agents.ref;
    let changed = false;
    remote.api.agents.ref = (id: string) => ({
      ...original(id),
      timeline: { refetch: async (options?: { limit?: number }) => {
        if (options?.limit === 30 && !changed) {
          changed = true;
          await (how === "cancelRun" ? runtime.cancelRun("run_x", "stop", null) : runtime.pauseRun("run_x"));
        }
        return original(id).timeline.refetch();
      } },
    }) as never;
    remote.end("remote-1", "no block here");
    await vi.waitFor(() => expect(changed).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(remote.agents.get("remote-1")!.sent).toHaveLength(1);
  });

  it("a later failure does not keep the branch of the turn before", async () => {
    const { runtime, remote, step, settled } = await setup({ branches: ["feat/x"] });
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(step().attempts[0]!.branchCheck).toMatchObject({ result: "found" });
    await runtime.nudgeStep("run_x", "work", "Redo it");
    remote.end("remote-1", block({ outcome: "failure", summary: "I deleted the branch", outputs: {} }));
    await settled("reported");
    expect(step().attempts[0]!.report!.outcome).toBe("failure");
    expect(step().attempts[0]).not.toHaveProperty("branch");
    expect(step().attempts[0]).not.toHaveProperty("branchCheck");
  });

  it("records the old turn when the nudge could not be sent", async () => {
    const { runtime, remote, clients, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    const reading = barrier();
    remote.state.onTimeline = reading.wait;
    remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(reading.wait).toHaveBeenCalled());
    const ref = clients[0]!.api.agents.ref;
    clients[0]!.api.agents.ref = (id: string) => ({ ...ref(id), send: async () => Promise.reject(new Error("refused")) });
    await expect(runtime.nudgeStep("run_x", "work", "one more thing")).rejects.toThrow("refused");
    remote.state.onTimeline = null;
    reading.open();
    await settled("reported");
    expect(step().attempts).toMatchObject([{ report: REPORT }]);
  });
});

describe("a connection that died while its host came back", () => {
  /** The first attempt ended; the client it used is dead, and the host takes new ones. */
  const afterOutage = async () => {
    const context = await setup({ source: playbook({ retries: 3 }) });
    const { runtime, remote, clients, settled } = context;
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block({ outcome: "failure", summary: "no", outputs: {}, branch: null }));
    await settled("reported");
    await runtime.completeStep("m", "run_x", "work", { outcome: "failure" });
    clients[0]!.cut();
    return context;
  };

  it("does not fail a new step: it starts on a new connection", async () => {
    const { runtime, remote, client, step, settled } = await afterOutage();
    await runtime.startStep("m", "run_x", "work", "");
    expect(client).toHaveBeenCalledTimes(2);
    expect(remote.create).toHaveBeenCalledTimes(2);
    remote.end("remote-2", block(RESULT));
    await settled("reported");
    expect(step().attempts).toHaveLength(2);
    expect(step().attempts[1]).toMatchObject({ agentId: "remote-2", report: REPORT });
  });

  it("nor one whose model is checked on the host first", async () => {
    const { runtime, remote, client } = await afterOutage();
    await runtime.startStep("m", "run_x", "work", "", { target: "claude/remote-only" });
    expect(client).toHaveBeenCalledTimes(2);
    expect(remote.agents.get("remote-2")!.options).toMatchObject({ config: { provider: "claude/remote-only" } });
  });

  it("does not disturb a step that runs on the old one: its wait moves to the new one", async () => {
    const { runtime, store, addRun, remote, client, clients, step, settled } = await setup({ retryMs: 100 });
    await addRun("run_y");
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    clients[0]!.cut();
    await runtime.startStep("m", "run_y", "work", "");
    expect(clients[0]!.api.dispose).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    expect(step().status).toBe("running");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(step().attempts).toHaveLength(1);
    expect(step().attempts[0]).toMatchObject({ agentId: "remote-1", report: REPORT });
    expect(store.get("run_y")!.steps.work!.status).toBe("running");
    expect(client).toHaveBeenCalledTimes(2);
  });

  it("never creates an agent twice, and names the host when the connection is lost meanwhile", async () => {
    const { runtime, remote, client, step } = await setup();
    remote.create.mockImplementation(async () => Promise.reject(connectionLost()));
    await expect(runtime.startStep("m", "run_x", "work", "")).rejects.toThrow(/attempt 1 failed: Paseo host "srv_gpu" cannot be reached: Transport not connected/);
    expect(remote.create).toHaveBeenCalledTimes(1);
    expect(client).toHaveBeenCalledTimes(1);
    expect(step().attempts).toHaveLength(1);
  });

  it("says the host cannot be reached when the new connection dies too", async () => {
    const { runtime, clients, client, local, step } = await afterOutage();
    const open = client.getMockImplementation()!;
    client.mockImplementation(async (serverId) => {
      const api = await open(serverId);
      clients.at(-1)!.cut();
      return api;
    });
    await expect(runtime.startStep("m", "run_x", "work", "")).rejects.toThrow(/attempt 2 failed: Paseo host "srv_gpu" cannot be reached: Transport not connected/);
    // One new connection to stop the agent of the first attempt, one for the start.
    expect(client).toHaveBeenCalledTimes(3);
    expect(step().attempts[1]!.report!.summary).not.toMatch(/could not start an agent/);
    expect(local.create).not.toHaveBeenCalled();
  });

  it("does not keep a running step from moving to another model", async () => {
    const { runtime, clients, client, step } = await setup({ retryMs: 1_000 });
    await runtime.startStep("m", "run_x", "work", "");
    clients[0]!.cut();
    await runtime.nudgeStep("run_x", "work", "go on", false, { target: "claude/remote-only" });
    expect(client).toHaveBeenCalledTimes(2);
    expect(step().attempts.at(-1)!.agentId).toBe("remote-2");
  });
});

describe("a remote step after a plugin restart", () => {
  it("reads a result finished meanwhile, without prompting the agent again", async () => {
    const { runtime, open, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await runtime.dispose();
    expect(step().status).toBe("running");
    remote.end("remote-1", block(RESULT));
    await open();
    await settled("reported");
    expect(step().attempts[0]).toMatchObject({ agentId: "remote-1", host: HOST, report: REPORT });
    expect(remote.agents.get("remote-1")!.sent).toHaveLength(1);
  });

  it("waits for an agent that still works", async () => {
    const { runtime, open, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await runtime.dispose();
    await open();
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    expect(step().status).toBe("running");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
  });
});

describe("controls of a remote step", () => {
  it("nudges the remote agent and reads its new result", async () => {
    const { runtime, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block({ ...RESULT, summary: "first" }));
    await settled("reported");
    await runtime.nudgeStep("run_x", "work", "Also update the docs");
    expect(remote.agents.get("remote-1")!.sent.at(-1)).toMatch(/^Also update the docs\n\n.*`json`/s);
    remote.end("remote-1", block({ ...RESULT, summary: "second" }));
    await settled("reported");
    expect(step().attempts[0]!.report!.summary).toBe("second");
  });

  it("moves to another model of the same host, checked against that host", async () => {
    const { runtime, remote, local, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await expect(runtime.nudgeStep("run_x", "work", "", false, { target: "claude/local-only" })).rejects.toThrow(/has no model "local-only"/);
    await runtime.nudgeStep("run_x", "work", "", false, { target: "claude/remote-only" });
    expect(step().attempts[0]).toMatchObject({ agentId: "remote-2", target: "claude/remote-only", host: HOST });
    expect(local.create).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.archivedAt).not.toBeNull());
    remote.end("remote-2", block(RESULT));
    await settled("reported");
  });

  it("starts on the manager's model without leaving the host", async () => {
    const { runtime, remote, local } = await setup();
    await runtime.startStep("m", "run_x", "work", "", { target: "claude/remote-only" });
    expect((remote.create.mock.calls[0]![0] as { config: { provider: string } }).config.provider).toBe("claude/remote-only");
    expect(local.create).not.toHaveBeenCalled();
  });

  it("stops the remote agent when the run is canceled", async () => {
    const { runtime, store, remote } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await runtime.cancelRun("run_x", "no longer needed", null);
    expect(store.get("run_x")!.status).toBe("canceled");
    await vi.waitFor(() => {
      const agent = remote.agents.get("remote-1")!;
      expect(agent.reloads > 0 || agent.archivedAt !== null).toBe(true);
    });
  });

  it("cancels the run even when the host is gone, and notes the agent left there", async () => {
    const { runtime, store, remote } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.drop("connection lost");
    await runtime.cancelRun("run_x", "no longer needed", null);
    expect(store.get("run_x")!.status).toBe("canceled");
    await vi.waitFor(() => expect(history(store, "remote_agent_left").join()).toMatch(/agent remote-1 on host "srv_gpu".*connection lost/));
  });

  it("gets a new agent for its next attempt", async () => {
    const { runtime, store, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    await runtime.completeStep("m", "run_x", "work", { outcome: "success" });
    await store.mutate("run_x", (run) => void engineRestart(run, "work", { comment: null, by: null, now: new Date().toISOString() }));
    await runtime.startStep("m", "run_x", "work", "");
    expect(step().attempts.at(-1)).toMatchObject({ n: 2, agentId: "remote-2", host: HOST });
  });
});

describe("a run whose definition changed under the loader's checks", () => {
  it("is refused before any agent is created", async () => {
    const { runtime, store, remote, step } = await setup();
    await store.mutate("run_x", (run) => void (run.playbook.roles.implementer!.readonly = true));
    await expect(runtime.startStep("m", "run_x", "work", "")).rejects.toThrow(/cannot run on host "srv_gpu": role "implementer" is readonly/);
    expect(step().status).toBe("ready");
    expect(remote.create).not.toHaveBeenCalled();
  });
});

describe("a local step", () => {
  it("never asks for a host and stores none", async () => {
    const { runtime, store, local, remote, client, step } = await setup({ source: playbook({ tier: "here" }) });
    await runtime.startStep("m", "run_x", "work", "");
    expect(local.create).toHaveBeenCalledTimes(1);
    expect(local.create.mock.calls[0]![0]).toMatchObject({ parent: "m", config: { systemPrompt: expect.stringMatching(/call the report_step_result tool exactly once/) } });
    expect(client).not.toHaveBeenCalled();
    expect(remote.create).not.toHaveBeenCalled();
    expect(step().attempts[0]).not.toHaveProperty("host");
    expect((runFull(store.get("run_x")!) as { steps: Record<string, unknown> }).steps.work).not.toHaveProperty("host");
  });
});

describe("a message whose answer is lost", () => {
  /** The message arrives; its answer does not. The SDK marks that. */
  const loseSendAnswer = (remote: Awaited<ReturnType<typeof setup>>["remote"], which: (text: string) => boolean) => {
    const original = remote.api.agents.ref;
    const wrap = (send: (text: string) => Promise<void>) => async (text: string) => {
      await send(text);
      if (which(text)) throw answerLost();
    };
    remote.api.agents.ref = (id: string) => ({ ...original(id), send: wrap(original(id).send) });
    const create = remote.create.getMockImplementation()!;
    remote.create.mockImplementation(async (options) => {
      const agent = await create(options);
      return { ...agent, send: wrap(agent.send) };
    });
  };

  it("nudge: the reopened step is still followed", async () => {
    const { runtime, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block({ ...RESULT, summary: "first" }));
    await settled("reported");
    loseSendAnswer(remote, (text) => text.startsWith("Also"));
    await expect(runtime.nudgeStep("run_x", "work", "Also the docs")).rejects.toThrow(/"srv_gpu" cannot be reached/);
    expect(remote.agents.get("remote-1")!.sent).toHaveLength(2);
    expect(step().status).toBe("running");
    remote.end("remote-1", block({ ...RESULT, summary: "second" }));
    await vi.waitFor(() => expect(step()).toMatchObject({ status: "reported", attempts: [{ report: { summary: "second" } }] }));
  });

  it("nudge: a message that never left puts the step back as it was, unread", async () => {
    const { runtime, remote, store, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    const before = structuredClone(step());
    const reads = vi.fn(async () => undefined);
    const original = remote.api.agents.ref;
    remote.api.agents.ref = (id: string) => ({ ...original(id), send: async () => Promise.reject(connectionLost()) });
    await expect(runtime.nudgeStep("run_x", "work", "Also the docs")).rejects.toThrow(/"srv_gpu" cannot be reached/);
    expect(step()).toEqual(before);
    expect(history(store, "step_reopen_undone")).toHaveLength(1);
    remote.state.onTimeline = reads;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reads).not.toHaveBeenCalled();
    expect(step()).toEqual(before);
  });

  it("move to another model: the new agent is followed, the old one is archived", async () => {
    const { runtime, remote, step } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    loseSendAnswer(remote, () => true);
    await expect(runtime.nudgeStep("run_x", "work", "", false, { target: "claude/remote-only" })).rejects.toThrow(/cannot be reached/);
    expect(step().attempts[0]!.agentId).toBe("remote-2");
    remote.end("remote-2", block(RESULT));
    await vi.waitFor(() => expect(step().status).toBe("reported"));
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.archivedAt).toBe("now"));
  });

  it("move to another model: a prompt that never left fails the attempt", async () => {
    const { runtime, remote, step } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    const create = remote.create.getMockImplementation()!;
    remote.create.mockImplementation(async (options) => ({ ...(await create(options)), send: async () => Promise.reject(connectionLost()) }));
    await expect(runtime.nudgeStep("run_x", "work", "", false, { target: "claude/remote-only" })).rejects.toThrow(/moved to claude\/remote-only/);
    expect(step()).toMatchObject({ status: "reported", attempts: [{ agentId: "remote-2", report: { outcome: "failure" } }] });
  });

  it("start: the agent that got the prompt is stopped", async () => {
    const { runtime, remote, step } = await setup();
    loseSendAnswer(remote, () => true);
    await expect(runtime.startStep("m", "run_x", "work", "")).rejects.toThrow();
    expect(step().status).toBe("reported");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.status).toBe("idle"));
  });
});

describe("a host that is given up", () => {
  it("has its agent stopped, or the run says that it may still work", async () => {
    const { runtime, store, remote, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    remote.drop("connection lost");
    await settled("reported");
    await vi.waitFor(() => expect(history(store, "remote_agent_left")).toEqual([expect.stringMatching(/could not stop agent remote-1 on host "srv_gpu", which may still be running/)]));
    // Kept, and asked for again: the agent may go on editing the checkout.
    expect(store.get("run_x")!.remoteStops).toMatchObject([{ agentId: "remote-1", left: true }]);
  });

  it("does not cost the step when the SDK restores the link after 22.5 s (its fourth try)", async () => {
    const { runtime, remote, step } = await setup();
    // The real times between two failed reads and before a host is given up.
    const { options } = runtime as unknown as { options: { remoteRetryMs?: number; remoteGiveUpMs?: number } };
    delete options.remoteRetryMs;
    delete options.remoteGiveUpMs;
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const pass = async (ms: number) => {
        for (let at = 0; at < ms; at += 500) {
          await vi.advanceTimersByTimeAsync(500);
          for (let n = 0; n < 5; n++) await new Promise((resolve) => setImmediate(resolve));
        }
      };
      remote.drop("connection lost");
      await pass(22_500);
      remote.state.down = null;
      await pass(10_000);
      expect(step().status).toBe("running");
      // Given up after five minutes, not before.
      remote.drop("connection lost");
      await pass(4.5 * 60_000);
      expect(step().status).toBe("running");
      await pass(60_000);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(step().status).toBe("reported"));
  });

  it("gets a new connection for a running step after a few failed reads", async () => {
    const { runtime, remote, clients, step, settled } = await setup({ giveUpMs: 2_000 });
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    clients[0]!.cut();
    await vi.waitFor(() => expect(clients).toHaveLength(2));
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(step().attempts).toMatchObject([{ report: REPORT }]);
  });

  it("does not have the next attempt start next to its agent on the same checkout", async () => {
    const { runtime, remote, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    remote.drop("connection lost");
    await settled("reported");
    remote.state.down = null;
    remote.agents.get("remote-1")!.status = "running";
    await runtime.completeStep("m", "run_x", "work", { outcome: "failure" });
    let first: string | null = null;
    const create = remote.create.getMockImplementation()!;
    remote.create.mockImplementation(async (options) => {
      const agent = remote.agents.get("remote-1")!;
      first = agent.archivedAt ? "archived" : agent.status;
      return create(options);
    });
    await runtime.startStep("m", "run_x", "work", "");
    expect(first).toBe("idle");
  });

  it("stops an agent that is still starting", async () => {
    // Interrupted, not archived.
    const { runtime, remote } = await setup({ source: playbook().replace("agent: { tier: gpu }", "agent: { tier: gpu }, archive_agents: false") });
    await runtime.startStep("m", "run_x", "work", "");
    remote.agents.get("remote-1")!.status = "initializing";
    await runtime.cancelRun("run_x", "stop", null);
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.reloads).toBe(1));
  });

  it("does not hide the agent of an earlier attempt behind one that never started", async () => {
    const { runtime, remote, settled } = await setup({ source: playbook({ retries: 3 }) });
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block({ outcome: "failure", summary: "no", outputs: {}, branch: null }));
    await settled("reported");
    await runtime.completeStep("m", "run_x", "work", { outcome: "failure" });
    remote.state.openError = "busy";
    await expect(runtime.startStep("m", "run_x", "work", "")).rejects.toThrow();
    remote.state.openError = null;
    await runtime.completeStep("m", "run_x", "work", { outcome: "failure" });
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.archivedAt).not.toBeNull());
  });

  it("does not use up the retries of a run with no manager at once", async () => {
    const { runtime, store, client, step } = await setup({ reachable: false, startPausesMs: [150], source: playbook({ mode: "none", retries: 1 }) });
    await vi.waitFor(() => expect(step().attempts).toHaveLength(1));
    const tick = () => (runtime as unknown as { tick(): Promise<void> }).tick();
    await tick();
    await tick();
    expect(client).toHaveBeenCalledTimes(1);
    expect(store.get("run_x")!.status).toBe("running");
    await vi.waitFor(() => expect(store.get("run_x")!.status).toBe("failed"));
    expect(step().attempts).toHaveLength(2);
  });

  it("uses a retry, and does not stop a run with no manager, when it does not answer the check of a mode", async () => {
    const source = playbook({ mode: "none", retries: 1 }).replace("agent: { tier: gpu }", "route: { provider: claude, model: remote-only, mode: bypassPermissions, require_mode: true, host: { serverId: srv_gpu, cwd: /home/me/repo } }");
    const { runtime, store, remote, step } = await setup({ source, reachable: false, startPausesMs: [60_000] });
    await vi.waitFor(() => expect(step().attempts).toHaveLength(1));
    await runtime.dispose();
    remote.api.providers.listModes = async () => Promise.reject(Object.assign(new Error("No response to list_provider_modes after 60000ms"), { code: "DAEMON_REQUEST_TIMEOUT" }));
    expect(store.get("run_x")!.status).toBe("running");
  });

  it("is not asked in a tight loop when it answers every wait at once", async () => {
    const { runtime, remote } = await setup({ retryMs: 40 });
    await runtime.startStep("m", "run_x", "work", "");
    const wait = vi.fn(async () => ({ status: "timeout" as const }));
    const original = remote.api.agents.ref;
    remote.api.agents.ref = (id: string) => ({ ...original(id), waitForFinish: wait });
    remote.end("remote-1", null, "timeout");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(wait.mock.calls.length).toBeGreaterThan(0);
    expect(wait.mock.calls.length).toBeLessThan(10);
  });

  it("is not needed to end two runs together", async () => {
    const { runtime, store, addRun, remote } = await setup();
    await addRun("run_y");
    await runtime.startStep("m", "run_x", "work", "");
    await runtime.startStep("m", "run_y", "work", "");
    remote.end("remote-1", block({ ...RESULT, summary: "x" }));
    remote.end("remote-2", block({ ...RESULT, summary: "y" }));
    await vi.waitFor(() => expect(["run_x", "run_y"].map((id) => store.get(id)!.steps.work!.attempts[0]!.report?.summary)).toEqual(["x", "y"]));
  });

  it("stops the remote agent when the run's workspace is removed", async () => {
    const { runtime, remote } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await runtime.onWorkspaceArchived("ws");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.archivedAt ?? remote.agents.get("remote-1")!.reloads).toBeTruthy());
  });
});

describe("the end of a turn that cannot be recorded", () => {
  it("is recorded again after one failed write", async () => {
    const { runtime, store, remote, step } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    vi.spyOn(store, "mutate").mockRejectedValueOnce(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }));
    remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(step().status).toBe("reported"));
    expect(step().attempts).toMatchObject([{ report: REPORT }]);
  });

  it("fails the step in the end", async () => {
    const { runtime, remote, step, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    vi.spyOn(runtime as unknown as { onRemoteTurnEnded(): Promise<void> }, "onRemoteTurnEnded").mockRejectedValue(new Error("boom"));
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    expect(step().attempts[0]!.report).toMatchObject({ outcome: "failure", summary: expect.stringMatching(/could not record the result of agent remote-1: boom/) });
  });
});
