import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RunStore } from "./store";
import { startAttempt } from "./engine";
import { block, playbook, RESULT, setup } from "../test/step-host-fixture";

const LOCAL = "title: P\nsteps:\n  - id: work\n    role: { name: implementer }\n  - id: after\n    needs: [work]\n    role: { name: implementer }\n";
const onDisk = async (store: { dir: string }) => JSON.parse(await readFile(path.join(store.dir, "run_x.json"), "utf8")) as Record<string, unknown> & { steps: Record<string, { attempts: unknown[] }> };

describe("the version of a run with a step on another host", () => {
  it("is set when the run is created, before any attempt", async () => {
    const { store } = await setup();
    const saved = await onDisk(store);
    expect(saved.steps.work!.attempts).toEqual([]);
    expect(saved.version).toBe(2);
    expect(store.hostedRuns().map((run) => run.id)).toEqual(["run_x"]);
  });

  it("is given at the next write to a run saved without it, which goes on", async () => {
    const { runtime, remote, reopen } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await runtime.dispose();
    const next = await reopen((saved) => void ((saved as unknown as { version: number }).version = 1));
    expect(next.store.hostedRuns()).toHaveLength(1);
    remote.end("remote-1", block(RESULT));
    await vi.waitFor(() => expect(next.store.get("run_x")!.steps.work!.status).toBe("reported"));
    await vi.waitFor(async () => expect((await onDisk(next.store)).version).toBe(2));
  });

  it("stays when the playbook no longer names the host: an attempt still does", async () => {
    const { runtime, store } = await setup();
    await runtime.startStep("m", "run_x", "work", "");
    await store.mutate("run_x", (run) => {
      for (const step of run.playbook.steps) delete step.agent?.host;
    });
    const again = new RunStore(store.dir);
    await again.init();
    expect(again.get("run_x")!.version).toBe(2);
  });

  it("is not given for a host that only a role names: an older plugin would drop the worktree of a run it skips", async () => {
    const { store } = await setup({ source: LOCAL });
    await store.mutate("run_x", (run) => {
      run.playbook.roles.implementer!.agent = { provider: "claude", model: "m", host: { serverId: "srv_gpu", cwd: "/r" } };
      run.name = "changed";
    });
    expect((await onDisk(store)).version).toBe(1);
    expect(store.hostedRuns()).toEqual([]);
  });

  it("fails a script step, and runs nothing else, when the run's refreshed copy of the scripts is gone", async () => {
    const source = `${LOCAL}  - id: check\n    needs: [after]\n    script: { run: check.sh }\n`;
    const { runtime, store } = await setup({ source, scripts: { "check.sh": "#!/bin/sh\ntouch ran\n" } });
    const ran = path.join(store.get("run_x")!.workspaceDir, "ran");
    await store.mutate("run_x", (run) => {
      run.version = 2;
      run.scripts = { sha: "a".repeat(40), dir: path.join(store.dir, "gone"), refreshedAt: new Date().toISOString(), source: "origin" };
      run.steps.work!.status = "completed";
      run.steps.after!.status = "completed";
      run.steps.check!.status = "ready";
    });
    await (runtime as unknown as { tick(): Promise<void> }).tick();
    const check = () => store.get("run_x")!.steps.check!;
    await vi.waitFor(() => expect(check().attempts[0]?.endedAt).toBeTruthy());
    expect(JSON.stringify(check().attempts[0])).toMatch(/refreshed scripts of this run are gone.*refresh_scripts/);
    expect(existsSync(ran)).toBe(false);
  });

  it("is not given to a run without a host, which is saved with main's fields only", async () => {
    const { runtime, store } = await setup({ source: LOCAL });
    await runtime.startStep("m", "run_x", "work", "");
    const saved = await onDisk(store);
    expect(saved.version).toBe(1);
    expect(store.hostedRuns()).toEqual([]);
    expect(JSON.stringify(saved)).not.toMatch(/"(host|branch(Check)?|remoteStops|fingerprint|remote)":(?!null)/);
  });
});

describe("a run that gets a host later", () => {
  const HOSTED = "title: P\nsteps:\n  - id: work\n    role: { name: implementer, agent: { tier: gpu } }\n";
  it("is marked in the write that brings its new definition, or its first agent or decider there", async () => {
    const hosted = (await setup({ source: HOSTED })).store.get("run_x")!;
    const made = await setup({ source: LOCAL });
    await made.store.mutate("run_x", (run) => void (run.playbook = structuredClone(hosted.playbook)));
    expect((await onDisk(made.store)).version).toBe(2);
    expect(made.store.hostedRuns()).toHaveLength(1);

    const attempt = await setup({ source: LOCAL });
    await attempt.store.mutate("run_x", (run) => void startAttempt(run, "work", { agentId: "a", brief: "", now: new Date().toISOString(), readonlySnapshot: null, host: { serverId: "srv_gpu", cwd: "/r" } }));
    expect((await onDisk(attempt.store)).version).toBe(2);
  });
});

describe("what the plugin remembers of the agents of a run", () => {
  it.each([["completed", "success"], ["canceled", null]])("is forgotten once the run is %s and its agents are archived", async (_name, outcome) => {
    const source = playbook({ head: "permissions: { remote: { on_request: authorize } }" });
    const { runtime, store, remote, settled } = await setup({ source });
    await runtime.startStep("m", "run_x", "work", "");
    remote.ask("remote-1", { id: "r1", name: "Bash", kind: "tool", input: { command: "make" } });
    await vi.waitFor(() => expect(remote.answers).toHaveLength(1));
    remote.spawn("kid", "remote-1").pending.push({ id: "r1", name: "Bash", kind: "tool", input: { command: "make kid" } });
    await vi.waitFor(() => expect(remote.answers).toHaveLength(2));
    if (outcome) {
      remote.end("remote-1", block(RESULT));
      await settled("reported");
      await runtime.completeStep("m", "run_x", "work", { outcome });
    } else await runtime.cancelRun("run_x", "stop", null);
    await vi.waitFor(() => expect(remote.agents.get("remote-1")!.archivedAt).toBe("now"));
    await vi.waitFor(() => expect(store.get("run_x")!.remoteStops).toBeUndefined());
    const of = runtime as unknown as Record<string, { size: number }> & { remotePermissions: Record<string, { size: number }> };
    await vi.waitFor(() => expect({
      agents: of.remoteAgents!.size, archived: of.archivedRemote!.size, sends: of.remoteSends!.size,
      ...Object.fromEntries(["handled", "answered", "unconfirmed", "noted", "subagents", "raised"].map((name) => [name, of.remotePermissions[name]!.size])),
    }).toEqual({ agents: 0, archived: 0, sends: 0, handled: 0, answered: 0, unconfirmed: 0, noted: 0, subagents: 0, raised: 0 }));
  });
});
