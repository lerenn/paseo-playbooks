import { describe, expect, it, vi } from "vitest";
import { isHostedRun } from "../shared/types";
import { block, connectionLost, history, HOST, setup } from "../test/step-host-fixture";

const GATE = `
title: Release
steps:
  - id: ship
    gate: { question: "Ship it?", decider: { by: role, role: reviewer, agent: { tier: gpu } } }
`;
type Fixture = Awaited<ReturnType<typeof setup>>;
const gateOf = ({ store }: Pick<Fixture, "store">) => store.get("run_x")!.gates[0]!;
/** The gate is open and the decider on the host has its question. */
async function asked(options: Parameters<typeof setup>[0] = {}) {
  const made = await setup({ source: GATE, ...options });
  await made.runtime.requestGate("m", "run_x", "ship", "Ship 1.2?", "Changes: feat/x");
  await vi.waitFor(() => expect(made.remote.agents.get("remote-1")?.sent).toHaveLength(1));
  return { ...made, decider: made.remote.agents.get("remote-1")! };
}
const human = async (made: Pick<Fixture, "store">, reason: RegExp) => {
  await vi.waitFor(() => expect(gateOf(made).escalated).toMatch(reason));
  expect(gateOf(made)).toMatchObject({ status: "pending", decidedVia: null });
  expect(made.store.get("run_x")!.status).not.toBe("completed");
};

describe("a gate's role decider on another host", () => {
  it("decides with the json block that ends its message", async () => {
    const made = await asked();
    const { decider, remote, local, store } = made;
    const { config, labels } = decider.options as { config: { systemPrompt: string }; labels: Record<string, string> };
    expect(remote.opened).toEqual([{ cwd: HOST.cwd }]);
    expect(labels).toEqual({ "playbooks/run": "run_x", "playbooks/gate": gateOf(made).id });
    expect(config.systemPrompt).toMatch(/READONLY/);
    expect(config.systemPrompt).toContain('"approved"');
    expect(config.systemPrompt + decider.sent[0]).not.toContain("call the report_gate_decision");
    expect(decider.sent[0]).toContain("Ship 1.2?");
    remote.end("remote-1", block({ decision: "approved", comment: "All checks pass" }));
    await vi.waitFor(() => expect(gateOf(made)).toMatchObject({ status: "approved", decidedVia: "role", comment: "All checks pass" }));
    await vi.waitFor(() => expect(decider.archivedAt).toBe("now"));
    expect(local.create).not.toHaveBeenCalled();
    expect(store.get("run_x")!.version).toBe(2);
  });

  it("leaves the gate to a human when it says so", async () => {
    const made = await asked();
    made.remote.end("remote-1", block({ decision: "escalate", comment: "Not mine to decide" }));
    await human(made, /Not mine to decide/);
    await vi.waitFor(() => expect(made.decider.archivedAt).toBe("now"));
  });

  it.each([
    ["no block", "Approved, looks good."],
    ["no message", null],
    ["an unknown decision", block({ decision: "yes", comment: "ok" })],
    ["another case", block({ decision: "Approved", comment: "ok" })],
    ["no reason", block({ decision: "approved", comment: "  " })],
    ["a list", block([{ decision: "approved", comment: "ok" }])],
    ["broken JSON", "```json\n{ decision: approved }\n```"],
    ["two decisions", `${block({ decision: "rejected", comment: "no" })}\nOr rather:\n${block({ decision: "approved", comment: "ok" })}`],
    ["two blocks, the last of another kind", `${block({ decision: "approved", comment: "ok" })}\n${block({ outcome: "success" })}`],
    ["a block that was only quoted", `${block({ decision: "approved", comment: "ok" })}\nThis is what I would write, but I am not sure.`],
  ])("asks once more after %s, then leaves the gate to a human", async (_name, text) => {
    const made = await asked();
    made.remote.end("remote-1", text);
    await vi.waitFor(() => expect(made.decider.sent).toHaveLength(2));
    expect(gateOf(made)).toMatchObject({ status: "pending", escalated: null });
    expect(made.decider.sent[1]).toMatch(/json/);
    made.remote.end("remote-1", text);
    await human(made, /without a usable decision/);
    expect(made.decider.sent).toHaveLength(2);
  });

  it("takes the decision given after the reminder", async () => {
    const made = await asked();
    made.remote.end("remote-1", "Looks good.");
    await vi.waitFor(() => expect(made.decider.sent).toHaveLength(2));
    made.remote.end("remote-1", block({ decision: "approved", comment: "Fine" }));
    await vi.waitFor(() => expect(gateOf(made).status).toBe("approved"));
  });

  it("leaves the gate to a human when its host cannot be reached", async () => {
    const made = await setup({ source: GATE, reachable: false });
    await made.runtime.requestGate("m", "run_x", "ship", "Ship?", "");
    await human(made, /could not start.*"srv_gpu" cannot be reached/);
    expect(made.local.create).not.toHaveBeenCalled();
  });

  it("leaves the gate to a human when its host is lost, or its turn fails, or it is archived", async () => {
    const lost = await asked();
    lost.remote.drop("connection lost");
    await human(lost, /lost contact with host "srv_gpu"/);
    const failed = await asked();
    failed.remote.end("remote-1", block({ decision: "approved", comment: "ok" }), "error");
    await human(failed, /turn failed/);
    const archived = await asked();
    archived.decider.archivedAt = "now";
    archived.remote.end("remote-1", block({ decision: "approved", comment: "ok" }), "timeout");
    await human(archived, /no longer there/);
  });

  it("leaves the gate to a human when it asks for a permission", async () => {
    const made = await asked();
    made.remote.ask("remote-1", { id: "p1", name: "Bash", kind: "tool" });
    await human(made, /asks for permission to use Bash/);
    expect(made.remote.answers).toEqual([]);
  });

  it("leaves the gate to a human when it takes too long", async () => {
    const made = await asked({ deciderMs: 30 });
    await vi.waitFor(() => made.remote.end("remote-1", null, "timeout"));
    await new Promise((resolve) => setTimeout(resolve, 40));
    made.remote.end("remote-1", null, "timeout");
    await human(made, /no decision within/);
    await vi.waitFor(() => expect(made.decider.archivedAt).toBe("now"));
  });

  it("does not decide a gate a human decided first, and is stopped", async () => {
    const made = await asked();
    await made.runtime.decideGate("run_x", gateOf(made).id, { decision: "rejected", comment: "no", by: "someone", via: "panel", now: new Date().toISOString() });
    made.remote.end("remote-1", block({ decision: "approved", comment: "ok" }));
    await vi.waitFor(() => expect(made.decider.archivedAt).toBe("now"));
    expect(gateOf(made)).toMatchObject({ status: "rejected", decidedVia: "panel" });
  });

  it("reads after a restart what the decider wrote meanwhile", async () => {
    const made = await asked();
    await made.runtime.dispose();
    made.remote.end("remote-1", block({ decision: "approved", comment: "Fine" }));
    const next = await made.reopen(() => undefined);
    await vi.waitFor(() => expect(gateOf(next).status).toBe("approved"));
    expect(made.remote.create).toHaveBeenCalledTimes(1);
  });

  it("records what it spent on the gate, and can be read with read_agent_conversation", async () => {
    const made = await asked();
    made.decider.usage = { inputTokens: 5, outputTokens: 7 };
    made.remote.end("remote-1", block({ decision: "approved", comment: "Fine" }));
    await vi.waitFor(() => expect(gateOf(made).usage).toMatchObject({ inputTokens: 5, outputTokens: 7 }));
    expect((await made.runtime.readTimeline("remote-1", { limit: 10 })).entries.length).toBeGreaterThan(0);
  });

  it("never names the tool it does not have", async () => {
    const made = await asked();
    made.remote.end("remote-1", "Fine by me.");
    await vi.waitFor(() => expect(made.decider.sent).toHaveLength(2));
    const { systemPrompt } = (made.decider.options as { config: { systemPrompt: string } }).config;
    expect(systemPrompt).toContain("You do not have the report_gate_decision tool");
    expect(systemPrompt.match(/report_gate_decision/g)).toHaveLength(1);
    for (const prompt of made.decider.sent) {
      expect(prompt).not.toContain("report_gate_decision");
      expect(prompt).toMatch(/end your message with the fenced `json` block/);
    }
  });

  it("leaves its mark for older plugins in the write that records it", async () => {
    const made = await setup({ source: GATE });
    // A playbook that does not name the host any more: only the gate tells.
    const writes: Array<{ version: number; decider: string | null }> = [];
    made.store.onChange((_before, after) => void writes.push({ version: after.version, decider: after.gates[0]?.deciderAgentId ?? null }));
    await made.runtime.requestGate("m", "run_x", "ship", "Ship?", "");
    await vi.waitFor(() => expect(writes.some((write) => write.decider === "remote-1")).toBe(true));
    expect(writes.every((write) => write.version === 2)).toBe(true);
    const bare = structuredClone(made.store.get("run_x")!);
    for (const step of bare.playbook.steps) delete step.decider;
    bare.gates[0]!.decider = { by: "role", role: "reviewer" };
    expect(isHostedRun(bare)).toBe(true);
    delete bare.gates[0]!.remoteDecider;
    expect(isHostedRun(bare)).toBe(false);
  });

  it("decides nothing once the gate was left to a human, given to another agent, or its run ended", async () => {
    const decision = block({ decision: "approved", comment: "ok" });
    const change = async (edit: (made: Awaited<ReturnType<typeof asked>>) => Promise<unknown>) => {
      const made = await asked();
      // It changes while the host is asked what the agent spent, after the decision was read.
      let reads = 0;
      made.remote.state.onRefresh = async () => {
        reads += 1;
        if (made.decider.entries.some((entry) => entry.item.text === decision) && reads > 0) {
          made.remote.state.onRefresh = null;
          await edit(made);
        }
      };
      made.remote.end("remote-1", decision);
      await vi.waitFor(() => expect(made.remote.state.onRefresh).toBeNull());
      await vi.waitFor(() => expect(made.decider.archivedAt).toBe("now"));
      return gateOf(made);
    };
    expect(await change(({ store }) => store.mutate("run_x", (run) => void (run.gates[0]!.escalated = "a human asked for it")))).toMatchObject({ status: "pending", decidedVia: null });
    expect((await change(({ runtime }) => runtime.cancelRun("run_x", "stop", null))).decidedVia).not.toBe("role");
  });

  it.each([
    ["canceled", (made: Fixture) => made.runtime.cancelRun("run_x", "stop", null)],
    ["canceled while the plugin restarts", async (made: Fixture) => {
      await made.runtime.cancelRun("run_x", "stop", null);
      await made.runtime.dispose();
      await made.open();
    }],
  ])("is stopped when its run is %s", async (_name, end) => {
    const made = await asked();
    await end(made);
    await vi.waitFor(() => expect(made.decider.archivedAt).toBe("now"));
    expect(gateOf(made).decidedVia).not.toBe("role");
  });

  it("is stopped when the run is started over, and decides nothing in it", async () => {
    const made = await asked();
    const first = gateOf(made).id;
    await made.runtime.cancelRun("run_x", "stop", null);
    await made.runtime.restartRun("run_x", "ship", null, null);
    expect(made.store.get("run_x")!.status).not.toBe("canceled");
    made.remote.end("remote-1", block({ decision: "approved", comment: "ok" }));
    await vi.waitFor(() => expect(made.decider.archivedAt).toBe("now"));
    await made.runtime.requestGate("m", "run_x", "ship", "Ship again?", "").catch(() => undefined);
    await vi.waitFor(() => expect(made.remote.agents.get("remote-2")?.sent).toHaveLength(1));
    const { gates } = made.store.get("run_x")!;
    expect(gates.find((gate) => gate.id === first)?.decidedVia ?? null).not.toBe("role");
    expect(gates.at(-1)).toMatchObject({ status: "pending", deciderAgentId: "remote-2" });
  });

  it("is stopped when the run is archived", async () => {
    const made = await asked();
    await made.runtime.cancelRun("run_x", "stop", null);
    await made.runtime.archiveRun("run_x");
    await vi.waitFor(() => expect(made.decider.archivedAt).toBe("now"));
  });

  it("creates no second agent and approves nothing when the prompt is lost on the way", async () => {
    const made = await setup({ source: GATE });
    const create = made.remote.create.getMockImplementation()!;
    made.remote.create.mockImplementation(async (options) => ({ ...(await create(options)), send: async () => Promise.reject(connectionLost()) }));
    await made.runtime.requestGate("m", "run_x", "ship", "Ship?", "");
    await human(made, /did not take the question|cannot be reached/);
    expect(made.remote.create).toHaveBeenCalledTimes(1);
    expect(history(made.store, "gate_decider_started")).toHaveLength(1);
    await vi.waitFor(() => expect(made.remote.agents.get("remote-1")!.archivedAt).toBe("now"));
  });
});
