import { describe, expect, it, vi } from "vitest";
import { block, history, RESULT, setup } from "../test/step-host-fixture";

async function started() {
  const ctx = await setup();
  await ctx.runtime.startStep("m", "run_x", "work", "");
  return { ...ctx, agent: ctx.remote.agents.get("remote-1")!, manager: () => ctx.local.agents.get("m")!.sent.join("\n") };
}

describe("what a host may send", () => {
  it("deep nesting ends the step like any bad output", async () => {
    const { remote, agent } = await started();
    const deep = "[".repeat(100_000) + "]".repeat(100_000);
    remote.end("remote-1", "```json\n{\"outcome\":\"success\",\"branch\":null,\"outputs\":{\"branch\":" + deep + "}}\n```");
    await vi.waitFor(() => expect(agent.sent).toHaveLength(2));
  });

  it("a refused result of megabytes is not repeated in the history, the reminder and the manager's message", async () => {
    const { store, remote, agent, manager, settled } = await started();
    const huge = block({ ...RESULT, outcome: "x".repeat(2_000_000) });
    remote.end("remote-1", huge);
    await vi.waitFor(() => expect(agent.sent).toHaveLength(2));
    remote.end("remote-1", huge);
    await settled("reported");
    await vi.waitFor(() => expect(manager()).toMatch(/could not record its result/));
    expect({ reminder: agent.sent[1]!.length > 20_000, history: history(store, "remote_result_refused").join("").length > 20_000, manager: manager().length > 20_000 }).toEqual({ reminder: false, history: false, manager: false });
  });

  it("nor one with a hundred thousand unknown outputs", async () => {
    const { remote, agent } = await started();
    remote.end("remote-1", block({ ...RESULT, outputs: Object.fromEntries(Array.from({ length: 100_000 }, (_, n) => [`o${n}`, 1])) }));
    await vi.waitFor(() => expect(agent.sent).toHaveLength(2), { timeout: 5_000 });
    expect(agent.sent[1]!.length).toBeLessThan(20_000);
  });

  it("an accepted summary of megabytes is cut before it is stored and sent to the manager", async () => {
    const { store, remote, manager, settled } = await started();
    remote.end("remote-1", block({ ...RESULT, summary: "s".repeat(5_000_000) }));
    await settled("reported");
    await vi.waitFor(() => expect(manager()).toMatch(/attempt 1 reported success/));
    expect({ run: JSON.stringify(store.get("run_x")).length > 200_000, manager: manager().length > 200_000 }).toEqual({ run: false, manager: false });
  });

  it("a long last message is read whole from a host that pages it by entries", async () => {
    const { remote, agent, step, settled } = await started() as Awaited<ReturnType<typeof started>>;
    remote.state.pageEntries = 3;
    const text = block({ ...RESULT, summary: "read whole" });
    const size = Math.ceil(text.length / 20);
    for (let at = 0; at < text.length; at += size) agent.entries.push({ item: { type: "assistant_message", text: text.slice(at, at + size) } });
    remote.end("remote-1", null);
    await settled("reported");
    expect(step().attempts[0]!.report).toMatchObject({ outcome: "success", summary: "read whole" });
    expect(agent.sent).toHaveLength(1);
  });

  it("an error text of megabytes from the host is cut", async () => {
    const { runtime, store, remote } = await setup();
    remote.state.openError = "e".repeat(5_000_000);
    await runtime.startStep("m", "run_x", "work", "").catch(() => undefined);
    expect(JSON.stringify(store.get("run_x")).length).toBeLessThan(200_000);
  });
});

describe("an id the host chooses", () => {
  it("cannot be the id of an agent another run already has", async () => {
    const { runtime, store, addRun, remote } = await setup();
    await addRun("run_y");
    await runtime.startStep("m", "run_x", "work", "");
    remote.create.mockImplementation(async () => ({ id: "remote-1", send: remote.api.agents.ref("remote-1").send }));
    await runtime.startStep("m", "run_y", "work", "").catch(() => undefined);
    expect(["run_x", "run_y"].filter((id) => store.get(id)!.steps.work!.status === "running")).toEqual(["run_x"]);
  });

  it("cannot look like an attempt without an agent", async () => {
    const { runtime, store, remote } = await setup();
    const id = "script:run_x:work:1";
    remote.create.mockImplementation(async () => {
      remote.add(id);
      return { id, send: remote.api.agents.ref(id).send };
    });
    await runtime.startStep("m", "run_x", "work", "").catch(() => undefined);
    await runtime.cancelRun("run_x", "stop", null);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const agent = remote.agents.get(id)!;
    expect(agent.status !== "running" || agent.archivedAt !== null || history(store, "remote_agent_left").length > 0).toBe(true);
  });
});
