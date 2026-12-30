import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { block, history, playbook, RESULT, setup } from "../test/step-host-fixture";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const onDisk = async (store: { dir: string }) => JSON.parse(await readFile(path.join(store.dir, "run_x.json"), "utf8")).steps.work;

describe("a remote step and a restart of the plugin", () => {
  it("reads a result finished before the deadline even when the deadline passed while the plugin was away", async () => {
    const source = playbook().replace("    retries: 1\n", "    retries: 1\n    timeout: 1h\n");
    const { runtime, remote, reopen } = await setup({ source });
    await runtime.startStep("m", "run_x", "work", "");
    remote.end("remote-1", block(RESULT));
    // The plugin went away before it read the end of the turn.
    await runtime.dispose();
    const next = await reopen((saved) => {
      const work = (saved as unknown as { steps: { work: { status: string; attempts: Array<Record<string, unknown>> } } }).steps.work;
      work.status = "running";
      Object.assign(work.attempts[0]!, { startedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(), endedAt: null, report: null, turnEnd: null });
    });
    // A real host answers in some milliseconds.
    await vi.waitFor(() => expect(next.store.get("run_x")!.steps.work!.status).toBe("reported"));
    expect(next.store.get("run_x")!.steps.work!.attempts[0]!.report).toMatchObject({ outcome: "success" });
  });

  it("does not forget to stop the agent of a canceled run", async () => {
    const { runtime, store, remote, open } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.finish).toHaveLength(1));
    // The host is slow: the stop is on its way when the plugin restarts.
    remote.state.onRefresh = () => new Promise(() => undefined);
    await runtime.cancelRun("run_x", "stop", null);
    await runtime.dispose();
    remote.state.onRefresh = null;
    await open();
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.archivedAt).toBe("now"));
    // The reminder to stop it is gone once the host confirmed.
    await vi.waitFor(() => expect(store.get("run_x")!.remoteStops).toBeUndefined());
  });

  it.each([["idle", 0], ["while a workspace is being archived", 300]])("does not save a failure for a prompt in flight when the plugin stops (%s)", async (_name, archiving) => {
    const { runtime, store, remote, clients } = await setup();
    const create = remote.create.getMockImplementation()!;
    let sending = false;
    remote.create.mockImplementation(async (options) => {
      const agent = await create(options);
      return { ...agent, send: async (text: string) => {
        await agent.send(text);
        sending = true;
        // As the SDK's client: close() rejects every request without an answer.
        await new Promise<void>((_, reject) => clients[0]!.api.dispose.mockImplementation(async () => reject(new Error("Daemon client closed"))));
      } };
    });
    const start = runtime.startStep("m", "run_x", "work", "").catch(() => undefined);
    await vi.waitFor(() => expect(sending).toBe(true));
    if (archiving) (runtime as unknown as { archiveLoop: Promise<void> }).archiveLoop = wait(archiving as number);
    await runtime.dispose();
    await start;
    expect((await onDisk(store)).status).toBe("running");
  });

  it("several restarts in a row read one result once", async () => {
    const { runtime, open, store, remote, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await runtime.dispose();
    for (let n = 0; n < 3; n++) await (await open()).dispose();
    remote.end("remote-1", block(RESULT));
    await open();
    await settled("reported");
    expect(history(store, "step_reported")).toHaveLength(1);
    expect(remote.agents.get("remote-1")!.sent).toHaveLength(1);
  });

  it("a paused run takes the result and goes on when resumed", async () => {
    const { runtime, store, remote, settled } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await runtime.pauseRun("run_x");
    remote.end("remote-1", block(RESULT));
    await settled("reported");
    await runtime.resumeRun("run_x");
    await runtime.completeStep("m", "run_x", "work", { outcome: "success" });
    expect(store.get("run_x")!.status).toBe("completed");
  });
});
