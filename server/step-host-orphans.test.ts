import { describe, expect, it, vi } from "vitest";
import { block, history, playbook, RESULT, setup } from "../test/step-host-fixture";

const labels = (change: Record<string, string | undefined> = {}) => Object.fromEntries(Object.entries({ "playbooks/run": "run_x", "playbooks/step": "work", "playbooks/attempt": "1", ...change }).filter((entry): entry is [string, string] => entry[1] !== undefined));
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

describe("an agent on another host that no attempt knows", () => {
  it("is archived when its step starts: the plugin stopped before it could save the attempt", async () => {
    const { runtime, store, remote, step } = await setup();
    const orphan = remote.add("orphan", { labels: labels() });
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(orphan.archivedAt).toBe("now"));
    expect(step().attempts).toMatchObject([{ agentId: "remote-2" }]);
    expect(remote.agents.get("remote-2")!.archivedAt).toBeNull();
    expect(history(store, "remote_agent_orphan")).toEqual([expect.stringMatching(/orphan.*srv_gpu.*attempt 1.*never saved/)]);
  });

  it("is archived when the plugin comes back to the run", async () => {
    const { runtime, remote, reopen } = await setup({ autoStart: false });
    await runtime.dispose();
    const orphan = remote.add("orphan", { labels: labels() });
    await reopen(() => undefined);
    await vi.waitFor(() => expect(orphan.archivedAt).toBe("now"));
  });

  it("is found after the connection was lost while it was created", async () => {
    const { runtime, remote, settled } = await setup({ createMs: 20 });
    const create = remote.create.getMockImplementation()!;
    // Created, but the answer never comes.
    remote.create.mockImplementationOnce(async (options) => {
      await create(options);
      return new Promise(() => undefined);
    });
    await expect(runtime.startStep("m", "run_x", "work", "")).rejects.toThrow(/create the agent/);
    await settled("reported");
    await runtime.completeStep("m", "run_x", "work", { outcome: "failure" });
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.archivedAt).toBe("now"));
    expect(remote.agents.get("remote-2")!.archivedAt).toBeNull();
  });

  it.each([
    ["of a run this plugin does not have", labels({ "playbooks/run": "run_other" })],
    ["of another step", labels({ "playbooks/step": "other" })],
    ["with no step", labels({ "playbooks/step": undefined })],
    ["with no attempt number", labels({ "playbooks/attempt": undefined })],
    ["with an attempt that is no number", labels({ "playbooks/attempt": "1; x" })],
    ["with no labels", {}],
    ["that another agent started", labels({ "paseo.parent-agent-id": "someone" })],
  ])("is left alone when it is one %s", async (_name, its) => {
    const { runtime, store, remote } = await setup();
    const other = remote.add("other", { labels: its });
    // A host that does not filter gives every agent it has.
    remote.list.mockImplementation(async () => ({ entries: [...remote.agents.values()].map((agent) => ({ agent: { id: agent.id, status: agent.status, archivedAt: agent.archivedAt, labels: agent.labels } as never, project: { projectKey: "proj" } })), pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } }));
    await runtime.startStep("m", "run_x", "work", "");
    await settle();
    expect(other.archivedAt).toBeNull();
    expect(other.reloads).toBe(0);
    expect(history(store, "remote_agent_orphan")).toEqual([]);
  });

  it("is never one that an attempt knows, whatever became of the attempt", async () => {
    const { runtime, remote, settled } = await setup({ source: playbook().replace("prompt:", "archive_agents: false, prompt:") });
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block({ ...RESULT, outcome: "failure" }));
    await settled("reported");
    await runtime.completeStep("m", "run_x", "work", { outcome: "failure" });
    await runtime.startStep("m", "run_x", "work", "");
    await settle();
    expect(remote.agents.get("remote-1")!.archivedAt).toBeNull();
    expect(remote.agents.get("remote-2")!.archivedAt).toBeNull();
  });

  it("does not keep the step from starting when the host cannot list its agents", async () => {
    const { runtime, remote, step } = await setup();
    remote.list.mockRejectedValue(new Error("unknown request"));
    await runtime.startStep("m", "run_x", "work", "");
    expect(step().status).toBe("running");
  });

  it("is archived when the decider of a gate starts", async () => {
    const source = '\ntitle: Release\nsteps:\n  - id: ship\n    gate: { question: "Ship it?", decider: { by: role, role: reviewer, agent: { tier: gpu } } }\n';
    const { runtime, store, remote } = await setup({ source });
    const list = remote.list.getMockImplementation()!;
    remote.list.mockImplementationOnce(async (input) => {
      const gate = store.get("run_x")!.gates[0]!.id;
      remote.add("orphan", { labels: { "playbooks/run": "run_x", "playbooks/gate": gate } });
      remote.add("other", { labels: { "playbooks/run": "run_x", "playbooks/gate": "another" } });
      return list(input);
    });
    await runtime.requestGate("m", "run_x", "ship", "Ship?", "");
    await vi.waitFor(() => expect(remote.agents.get("orphan")?.archivedAt).toBe("now"));
    const decider = await vi.waitFor(() => {
      const id = store.get("run_x")!.gates[0]!.deciderAgentId;
      expect(id).toBeTruthy();
      return remote.agents.get(id!)!;
    });
    await settle();
    expect(decider.archivedAt).toBeNull();
    expect(remote.agents.get("other")!.archivedAt).toBeNull();
  });
});
