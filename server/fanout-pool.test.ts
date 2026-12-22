import { chmod, cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseList, renderTemplate } from "../shared/vars";
import { fanoutAttemptId, FanoutChildSchema, PoolStateSchema, summarizeRun, type Run } from "../shared/types";
import { startRun } from "../shared/contracts";
import * as engine from "./engine";
import { loadPlaybooks } from "./loader";
import { runTools } from "./tools";
import { Runtime } from "./runtime";
import { RunStore } from "./store";

const EXAMPLES = path.resolve(__dirname, "..", "examples");
const temps: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Just enough of the daemon API: idle agents, a workspace per `workspaces.create`, a manager per workspace. */
function fakePaseo(dir: string) {
  const sent: Array<{ agentId: string; text: string }> = [];
  const created: Array<{ title: string; source: unknown }> = [];
  let agents = 0;
  const ref = (agentId: string) => ({
    refresh: async () => ({ agent: { id: agentId, status: "idle", provider: "claude", model: null, archivedAt: null, pendingPermissions: [] } }),
    send: async (text: string) => void sent.push({ agentId, text }),
    reload: async () => undefined,
    archive: async () => undefined,
  });
  const createAgent = async () => {
    const id = `mgr${++agents}`;
    return { id, send: async (text: string) => void sent.push({ agentId: id, text }) };
  };
  const workspace = (id: string) => ({ id, projectId: "p", workspaceDirectory: dir });
  const paseo = {
    agents: { ref, list: async () => ({ entries: [] }) },
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => workspace(id),
        agents: { create: createAgent },
        archive: async () => undefined,
        setMetadata: async () => undefined,
        terminals: {
          create: async ({ args }: { args: string[] }) => ({
            capture: async () => ({ lines: [args.at(-1)!] }),
            kill: async () => undefined,
          }),
        },
      }),
      create: async (input: { title: string; source: unknown }) => {
        created.push(input);
        return { id: `wt${created.length}`, agents: { create: createAgent } };
      },
    },
  };
  return { paseo, sent, created };
}

const PLAN_SH = `#!/bin/sh
echo '{"summary": "planned", "outputs": {"ready": ["a", "b"], "base": "main"}}'
`;

const CHILD = `
title: Child
manager: { mode: dedicated }
inputs:
  item: { type: string, required: true }
  base: { type: string }
outputs:
  result: { type: string, value: "{{ steps.work.outputs.result }}" }
steps:
  - id: work
    role: { name: implementer }
    outputs: { result: {} }
`;

function parent(spawn: string): string {
  return `
title: Parent
steps:
  - id: plan
    script: { run: plan.sh }
    outputs: { ready: { type: list }, base: {} }
  - id: spawn
    needs: [plan]
    inputs: [ready, base]
${spawn}
  - id: after
    needs: [spawn]
    role: { name: implementer }
`;
}

async function setup(files: Record<string, string>, pollMs = 40) {
  const dir = await mkdtemp(path.join(tmpdir(), "fanout-"));
  temps.push(dir);
  const root = path.join(dir, ".paseo/plugins/playbooks");
  await mkdir(path.join(root, "scripts"), { recursive: true });
  await cp(path.join(EXAMPLES, ".paseo/plugins/playbooks/roles"), path.join(root, "roles"), { recursive: true });
  await writeFile(path.join(root, "scripts", "plan.sh"), PLAN_SH);
  await chmod(path.join(root, "scripts", "plan.sh"), 0o755);
  for (const [name, body] of Object.entries(files)) await writeFile(path.join(root, name), body);
  const store = new RunStore(path.join(dir, "runs"));
  await store.init();
  const fake = fakePaseo(dir);
  const boot = async () => {
    const runtime = new Runtime(store, { autoStartAgents: false, pollMs });
    runtimes.push(runtime);
    await runtime.attach(fake.paseo as never);
    return runtime;
  };
  return { dir, store, boot, runtime: await boot(), ...fake };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function errorsOf(files: Record<string, string>, id = "parent"): Promise<string> {
  const { dir } = await setup(files);
  return ((await loadPlaybooks(dir)).entries.find((entry) => entry.id === id)?.errors ?? []).join("\n");
}

async function startParent(ctx: Ctx, name = "parent") {
  const loaded = (await loadPlaybooks(ctx.dir)).entries.find((entry) => entry.id === name)!;
  expect(loaded.errors).toEqual([]);
  return ctx.runtime.startPlaybook({ id: "mgr0", workspaceId: "ws0", cwd: ctx.dir }, name, {}, { playbook: loaded.playbook! });
}

/** The child's manager creates its run, as it does with start_playbook. */
async function createChild(ctx: Ctx, n: number, item: string) {
  return ctx.runtime.startPlaybook({ id: `mgr${n}`, workspaceId: `wt${n}`, cwd: ctx.dir }, "child", { item, base: "main" });
}
const end = (ctx: Ctx, runId: string, status: "completed" | "failed", outputs: Record<string, string> = {}) =>
  ctx.store.mutate(runId, (run) => {
    run.status = status;
    run.outputs = status === "completed" ? outputs : null;
    run.failure = status === "failed" ? "boom" : null;
  });

const REFILL = `
title: Refill
manager: { mode: dedicated }
inputs:
  done: { type: string }
outputs:
  items: { type: list, value: "{{ steps.pick.outputs.items }}" }
steps:
  - id: pick
    role: { name: implementer }
    outputs: { items: { type: list } }
`;

const POOL = (extra = "", refill = "") => `    fanout:
      playbook: child
      items: "{{ inputs.ready }}"
      inputs: { item: "{{ item }}", base: "{{ inputs.base }}" }
      workspace_name: "Work on {{ item }}"
      max_active: 2
      pool:
        refill:
          playbook: refill
          inputs: { done: "{{ pool.done }}" }
          max_refills: 5${refill}${extra}
    on: { some_failed: complete }`;

const FILES = (spawn = POOL()) => ({ "parent.yaml": parent(spawn), "child.yaml": CHILD, "refill.yaml": REFILL });
const stepOf = (ctx: Ctx, runId: string, stepId = "spawn") => ctx.store.get(runId)!.steps[stepId]!;
const pool = (ctx: Ctx, runId: string) => stepOf(ctx, runId).fanout!.pool!;
const kids = (ctx: Ctx, runId: string) => stepOf(ctx, runId).fanout!.children;
const kid = (ctx: Ctx, runId: string, key: string) => kids(ctx, runId).find((child) => child.key === key)!;

/** The manager of a refill pass's workspace creates its run. */
async function createPass(ctx: Ctx, n: number, done = "") {
  return ctx.runtime.startPlaybook({ id: `mgr${n}`, workspaceId: `wt${n}`, cwd: ctx.dir }, "refill", done ? { done } : {});
}
const endPass = (ctx: Ctx, runId: string, items: string[]) => end(ctx, runId, "completed", { items: JSON.stringify(items) });

/** a and b started; b is running, a ended. */
async function twoStarted(files = FILES()) {
  const ctx = await setup(files);
  const run = await startParent(ctx);
  await until(() => ctx.created.length === 2);
  const a = await createChild(ctx, 1, "a");
  const b = await createChild(ctx, 2, "b");
  await until(() => kids(ctx, run.id).every((child) => child.status === "running"));
  return { ctx, run, a, b };
}

describe("work pool loading", () => {
  it("loads a pool with its outcome, outputs and defaults", async () => {
    const { dir } = await setup(FILES());
    const loaded = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "parent")!;
    expect(loaded.errors).toEqual([]);
    const step = loaded.playbook!.steps.find((candidate) => candidate.id === "spawn")!;
    expect(step.outcomes).toEqual(["all_completed", "some_failed", "failure", "refill_stopped"]);
    expect(Object.keys(step.outputs)).toContain("refills");
    expect(step.fanout!.pool).toMatchObject({ playbook: "refill", itemsOutput: "items", after: "completed", maxRefills: 5, debounceMs: 0 });
    expect(step.timeoutMs).toBe(12 * 3600 * 1000);
  });

  it("refuses a pool whose refill playbook is missing, recursive, lacks the items output or receives no finished keys", async () => {
    const bad = (spawn: string, refill = REFILL) => errorsOf({ ...FILES(spawn), "refill.yaml": refill });
    expect(await bad(POOL().replace("playbook: refill", "playbook: nope"))).toMatch(/fanout.pool.refill.playbook: playbook "nope" not found/);
    expect(await bad(POOL().replace("playbook: refill", "playbook: parent"))).toMatch(/must not start its own playbook/);
    expect(await bad(POOL(), REFILL.replace("items: {", "other: {"))).toMatch(/has no output "items"/);
    expect(await bad(POOL().replace('"{{ pool.done }}"', '"x"'))).toMatch(/no input receives the finished keys/);
    expect(await bad(POOL().replace("{{ pool.done }}", "{{ pool.nope }}"))).toMatch(/may use pool.done/);
    expect(await bad(POOL().replace("done:", "nothing:"))).toMatch(/has no input "nothing"/);
    expect(await bad(POOL().replace("max_refills: 5", "max_refills: 0"))).toMatch(/max_refills/);
    expect(await bad(POOL().replace("max_refills: 5", "max_refills: 5\n          debounce: soon"))).toMatch(/debounce: expected a duration/);
    expect(await bad(POOL().replace("      pool:", "      pool:\n        extra: 1"))).toMatch(/extra/);
    expect(await bad(POOL().replace("some_failed", "refill_stopped"))).toBe("");
    expect(await bad(POOL("", "").replace(/      pool:[\s\S]*?max_refills: 5/, "").replace("some_failed", "refill_stopped"))).toMatch(/not an outcome of a fan-out step/);
  });
});

describe("work pool runs", () => {
  it("starts a ticket unlocked by an early finisher while a slow sibling still runs, ignoring items already present", async () => {
    const { ctx, run, a, b } = await twoStarted(FILES(POOL().replace("max_active: 2", "max_active: 2\n      background: true")));
    await end(ctx, a.id, "completed", { result: "ra" });
    await until(() => ctx.created.length === 3);
    expect(ctx.created[2]!.title).toBe("Refill #1");
    const pass1 = await createPass(ctx, 3, '["a"]');
    expect(pass1.parent).toEqual({ runId: run.id, stepId: "spawn", key: "refill:1" });
    expect(ctx.store.get(pass1.id)!.inputs.done).toBe('["a"]');
    await until(() => pool(ctx, run.id).passes[0]!.status === "running");
    await endPass(ctx, pass1.id, ["a", "d"]);
    await until(() => ctx.created.length === 4);
    expect(ctx.created[3]!.title).toBe("Work on d");
    expect(ctx.created).toEqual(Array.from({ length: 4 }, () => expect.objectContaining({ background: true })));
    // b is still running: the fan-out did not wait for it.
    expect(kid(ctx, run.id, "b").status).toBe("running");
    expect(kids(ctx, run.id).map((child) => child.key)).toEqual(["a", "b", "d"]);
    expect(pool(ctx, run.id)).toMatchObject({ refills: 1, added: 1, status: "open" });
    expect(pool(ctx, run.id).passes[0]).toMatchObject({ n: 1, status: "completed", keys: ["a"], added: ["d"], skipped: 1, output: '["a","d"]' });
    expect(ctx.store.get(run.id)!.history.map((entry) => entry.type)).toEqual(expect.arrayContaining(["fanout_refill_started", "fanout_refill_ended"]));
    expect(summarizeRun(ctx.store.get(run.id)!).fanouts.spawn!.pool).toMatchObject({ refills: 1, added: 1, status: "open", passes: [{ n: 1, added: ["d"] }] });
    expect(b.id).toBeDefined();
  });

  it("coalesces completions during a pass into exactly one follow-up pass, and ends when nothing runs and nothing is added", async () => {
    const { ctx, run, a, b } = await twoStarted();
    await end(ctx, a.id, "completed", { result: "ra" });
    await until(() => ctx.created.length === 3);
    const pass1 = await createPass(ctx, 3, '["a"]');
    await until(() => pool(ctx, run.id).passes[0]!.status === "running");
    // A completion while the pass runs: no second pass yet.
    await end(ctx, b.id, "completed", { result: "rb" });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(pool(ctx, run.id).passes).toHaveLength(1);
    expect(ctx.created).toHaveLength(3);
    await endPass(ctx, pass1.id, ["d"]);
    // Pass 1 added d; b's ending makes exactly one follow-up pass due, started in the same tick as d.
    await until(() => ctx.created.length === 5);
    const at = (title: string) => ctx.created.findIndex((workspace) => workspace.title === title) + 1;
    expect(pool(ctx, run.id).passes).toHaveLength(2);
    expect(pool(ctx, run.id).passes[1]!.keys.sort()).toEqual(["a", "b"]);
    const d = await createChild(ctx, at("Work on d"), "d");
    const pass2 = await createPass(ctx, at("Refill #2"), '["a","b"]');
    // d ends while pass 2 runs (a second completion during a pass): it waits for pass 2, then one more pass follows.
    await end(ctx, d.id, "completed", { result: "rd" });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(pool(ctx, run.id).passes).toHaveLength(2);
    await endPass(ctx, pass2.id, ["d"]);
    await until(() => pool(ctx, run.id).passes.length === 3);
    expect(pool(ctx, run.id).passes[2]!.keys.sort()).toEqual(["a", "b", "d"]);
    await until(() => ctx.created.length === 6);
    await endPass(ctx, (await createPass(ctx, at("Refill #3"), '["a","b","d"]')).id, []);
    await until(() => stepOf(ctx, run.id).status === "completed");
    expect(stepOf(ctx, run.id).attempts.at(-1)!.outcome).toBe("all_completed");
    expect(stepOf(ctx, run.id).outputs).toMatchObject({ total: 3, completed: 3, refills: 3, added: 1 });
    expect(pool(ctx, run.id).passes.map((pass) => pass.added)).toEqual([["d"], [], []]);
  });

  it("queues items beyond max_active and starts them as slots free up", async () => {
    const { ctx, run, a } = await twoStarted();
    await end(ctx, a.id, "completed", { result: "ra" });
    await until(() => ctx.created.length === 3);
    const pass = await createPass(ctx, 3, '["a"]');
    await endPass(ctx, pass.id, ["c", "d", "e"]);
    await until(() => ctx.created.length === 4);
    // b + c active (cap 2); d and e wait, queued.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(ctx.created).toHaveLength(4);
    expect(kids(ctx, run.id).filter((child) => child.status === "pending").map((child) => child.key)).toEqual(["d", "e"]);
    expect(engine.fanoutCounts(stepOf(ctx, run.id).fanout!)).toMatchObject({ active: 2, pending: 2 });
  });

  it("stops refilling when a pass fails: running children go on, then the step ends refill_stopped", async () => {
    const { ctx, run, a, b } = await twoStarted();
    await end(ctx, a.id, "completed", { result: "ra" });
    await until(() => ctx.created.length === 3);
    const pass = await createPass(ctx, 3, '["a"]');
    await end(ctx, pass.id, "failed");
    await until(() => pool(ctx, run.id).status === "stopped");
    expect(pool(ctx, run.id).stopReason).toMatch(/refill #1 failed/);
    expect(ctx.store.get(b.id)!.status).not.toBe("canceled");
    expect(stepOf(ctx, run.id).status).toBe("running");
    await end(ctx, b.id, "completed", { result: "rb" });
    await until(() => stepOf(ctx, run.id).attempts.at(-1)?.outcome === "refill_stopped");
    expect(stepOf(ctx, run.id).attempts.at(-1)!.outcome).toBe("refill_stopped");
    expect(ctx.created).toHaveLength(3);
  });

  it("fails the pass on an unusable list or clashing keys, never adding children", async () => {
    const { ctx, run, a } = await twoStarted();
    await end(ctx, a.id, "completed", { result: "ra" });
    await until(() => ctx.created.length === 3);
    const pass = await createPass(ctx, 3, '["a"]');
    await endPass(ctx, pass.id, ["x", "x"]);
    await until(() => pool(ctx, run.id).status === "stopped");
    expect(pool(ctx, run.id).passes[0]!.error).toMatch(/same key "x"/);
    expect(kids(ctx, run.id).map((child) => child.key)).toEqual(["a", "b"]);
  });

  it("stops at max_refills with children still finishing", async () => {
    const ctx = await setup(FILES(POOL().replace("max_refills: 5", "max_refills: 1")));
    const run = await startParent(ctx);
    await until(() => ctx.created.length === 2);
    const a = await createChild(ctx, 1, "a");
    const b = await createChild(ctx, 2, "b");
    await until(() => kids(ctx, run.id).every((child) => child.status === "running"));
    await end(ctx, a.id, "completed", { result: "ra" });
    await until(() => ctx.created.length === 3);
    await endPass(ctx, (await createPass(ctx, 3, '["a"]')).id, []);
    await end(ctx, b.id, "completed", { result: "rb" });
    await until(() => stepOf(ctx, run.id).attempts.at(-1)?.outcome === "refill_stopped");
    expect(stepOf(ctx, run.id).attempts.at(-1)!.outcome).toBe("refill_stopped");
    expect(pool(ctx, run.id).stopReason).toMatch(/max_refills \(1\)/);
    expect(ctx.created).toHaveLength(3);
  });

  it("with `after: ended` a failed child also triggers a pass; with the default it does not", async () => {
    const { ctx, run, a } = await twoStarted();
    await end(ctx, a.id, "failed");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(pool(ctx, run.id).passes).toHaveLength(0);
    const ended = await setup(FILES(POOL("", "\n          after: ended")));
    const run2 = await startParent(ended);
    await until(() => ended.created.length === 2);
    const a2 = await createChild(ended, 1, "a");
    await createChild(ended, 2, "b");
    await end(ended, a2.id, "failed");
    await until(() => ended.created.length === 3);
    expect(pool(ended, run2.id).passes[0]!.keys).toEqual(["a"]);
    expect(run.id).toBeDefined();
  });

  it("a restart while a pass runs follows it; a pass whose creation was cut is run again", async () => {
    const { ctx, run, a } = await twoStarted();
    await end(ctx, a.id, "completed", { result: "ra" });
    await until(() => ctx.created.length === 3);
    // The pass is still `starting` when the daemon restarts: its reservation is gone.
    await ctx.runtime.dispose();
    // Let the old process's tick in flight finish (a real restart has none).
    await new Promise((resolve) => setTimeout(resolve, 200));
    ctx.runtime = await ctx.boot();
    await until(() => pool(ctx, run.id).passes.some((pass) => pass.status === "lost"));
    await until(() => ctx.created.length === 4);
    expect(pool(ctx, run.id).refills).toBe(1);
    const pass = await createPass(ctx, 4, '["a"]');
    await until(() => pool(ctx, run.id).passes.at(-1)!.status === "running");
    // A restart with the pass running: the new daemon follows its run and applies its items.
    await ctx.runtime.dispose();
    ctx.runtime = await ctx.boot();
    await endPass(ctx, pass.id, ["e"]);
    await until(() => kids(ctx, run.id).some((child) => child.key === "e"));
    expect(pool(ctx, run.id).passes.map((entry) => entry.status)).toEqual(["lost", "completed"]);
    expect(pool(ctx, run.id)).toMatchObject({ refills: 1, added: 1 });
  });

  it("replace_child during a pass keeps the item open; its next ending triggers a new pass", async () => {
    const { ctx, run, a, b } = await twoStarted();
    await end(ctx, a.id, "completed", { result: "ra" });
    await until(() => ctx.created.length === 3);
    const pass = await createPass(ctx, 3, '["a"]');
    await until(() => pool(ctx, run.id).passes[0]!.status === "running");
    await ctx.runtime.cancelRun(b.id, "restarting", "by agent mgr2");
    const b2 = await ctx.runtime.startPlaybook({ id: "mgr9", workspaceId: "wt9", cwd: ctx.dir }, "child", { item: "b", base: "main" });
    await ctx.runtime.replaceChild({ runId: b.id, newRunId: b2.id, reason: "restart", by: "mgr2", cancelBy: null });
    await endPass(ctx, pass.id, []);
    await until(() => pool(ctx, run.id).passes[0]!.status === "completed");
    await new Promise((resolve) => setTimeout(resolve, 200));
    // b was replaced, never "done": no pass, and the step waits for b2.
    expect(pool(ctx, run.id).passes).toHaveLength(1);
    expect(stepOf(ctx, run.id).status).toBe("running");
    await end(ctx, b2.id, "completed", { result: "rb" });
    await until(() => ctx.created.length === 4);
    expect(pool(ctx, run.id).passes[1]!.keys.sort()).toEqual(["a", "b"]);
  });

  it("cancels an in-flight pass with the run", async () => {
    const { ctx, run, a } = await twoStarted();
    await end(ctx, a.id, "completed", { result: "ra" });
    await until(() => ctx.created.length === 3);
    const pass = await createPass(ctx, 3, '["a"]');
    await until(() => pool(ctx, run.id).passes[0]!.status === "running");
    await ctx.runtime.cancelRun(run.id, "stop", "by test");
    await until(() => ctx.store.get(pass.id)!.status === "canceled");
  });

  it("emits fanout.refill with the added keys", async () => {
    const { ctx, run, a } = await twoStarted();
    const events: Array<Record<string, unknown>> = [];
    const emit = (ctx.runtime as unknown as { bus: { emit: (type: string, payload: Record<string, unknown>) => Promise<unknown> } }).bus;
    const original = emit.emit.bind(emit);
    emit.emit = async (type, payload, ...rest) => {
      if (type === "fanout.refill") events.push(payload);
      return (original as (...args: unknown[]) => Promise<unknown>)(type, payload, ...rest);
    };
    await end(ctx, a.id, "completed", { result: "ra" });
    await until(() => ctx.created.length === 3);
    await endPass(ctx, (await createPass(ctx, 3, '["a"]')).id, ["d"]);
    await until(() => events.some((event) => event.phase === "ended"));
    expect(events.map((event) => event.phase)).toEqual(["started", "ended"]);
    expect(events[1]).toMatchObject({ runId: run.id, n: 1, status: "completed", added: ["d"], doneKeys: ["a"] });
  });
});

describe("work pool engine", () => {
  it("is due only with an unhandled trigger, the cap left, no pass running and the debounce passed", () => {
    const base = Date.parse("2026-01-01T00:00:10Z");
    const child = (key: string, status: engine.FanoutChildStatus) => ({ key, index: 0, item: "1", inputs: {}, workspaceName: "", status, runId: null, workspaceId: null, error: null, startedAt: null, endedAt: "2026-01-01T00:00:00Z", outputs: {}, previous: [] });
    const state = { attempt: 1, loop: 0, startedAt: "", children: [child("a", "completed"), child("b", "failed")], pool: { refills: 0, lastRefillAt: null, added: 0, handled: [] as string[], wakeAt: null, status: "open" as const, stopReason: null, passes: [] } };
    const config = { playbook: "p", inputs: {}, itemsOutput: "items", after: "completed" as const, maxRefills: 2, debounceMs: 5000 };
    expect(engine.poolTriggers(state, config).map((entry) => entry.key)).toEqual(["a"]);
    expect(engine.poolPassDue(state, config, base)).toBe(true);
    expect(engine.poolPassDue(state, { ...config, debounceMs: 20_000 }, base)).toBe(false);
    expect(engine.poolPassDue(state, { ...config, after: "ended" }, base)).toBe(true);
    state.pool.handled = ["a"];
    expect(engine.poolPassDue(state, config, base)).toBe(false);
    expect(engine.fanoutJoined(state, config)).toBe(true);
    state.pool.handled = [];
    expect(engine.fanoutJoined(state, config)).toBe(false);
    expect(engine.fanoutJoined(state)).toBe(true);
  });
});

describe("inputs read by strict fan-out templates", () => {
  const withScope = (declare: string, refill = '{ done: "{{ pool.done }}", scope: "{{ inputs.scope }}" }') => {
    const spawn = POOL().replace('inputs: { done: "{{ pool.done }}" }', `inputs: ${refill}`);
    return {
      ...FILES(spawn),
      "parent.yaml": parent(spawn)
        .replace("title: Parent\n", `title: Parent\ninputs:\n  scope: ${declare}\n`)
        .replace("inputs: [ready, base]", 'inputs: { ready: ~, base: ~, scope: "{{ playbook.inputs.scope }}" }'),
      "refill.yaml": REFILL.replace("done: { type: string }", "done: { type: string }\n  scope: { type: string }"),
    };
  };

  it("refuses to start when an optional input read by the refill block is not given, naming input and location", async () => {
    const ctx = await setup(withScope("{ type: string }"));
    const loaded = (await loadPlaybooks(ctx.dir)).entries.find((entry) => entry.id === "parent")!;
    expect(loaded.errors).toEqual([]);
    await expect(ctx.runtime.startPlaybook({ id: "mgr0", workspaceId: "ws0", cwd: ctx.dir }, "parent", {}, { playbook: loaded.playbook! })).rejects.toThrow(
      /input "scope" is not set, but step "spawn" fanout\.pool\.refill\.inputs\.scope reads \{\{ inputs\.scope \}\}.*provide "scope".*default/,
    );
    expect(ctx.store.list()).toHaveLength(0);
  });

  it("starts when the input is given or has a default", async () => {
    for (const [declare, given] of [["{ type: string }", { scope: "x" }], ['{ type: string, default: "all" }', {}]] as const) {
      const ctx = await setup(withScope(declare));
      const loaded = (await loadPlaybooks(ctx.dir)).entries.find((entry) => entry.id === "parent")!;
      const run = await ctx.runtime.startPlaybook({ id: "mgr0", workspaceId: "ws0", cwd: ctx.dir }, "parent", given, { playbook: loaded.playbook! });
      expect(ctx.store.get(run.id)).toBeDefined();
    }
  });

  it("a required input is still refused by the existing rule, and an unread optional input is not checked", async () => {
    const playbook = (await loadPlaybooks((await setup(withScope("{ type: string, required: true }"))).dir)).entries.find((entry) => entry.id === "parent")!.playbook!;
    expect(engine.resolveRunInputs(playbook, {})).toEqual({ ok: false, errors: ['input "scope" is required'] });
    const plain = (await loadPlaybooks((await setup(FILES())).dir)).entries.find((entry) => entry.id === "parent")!.playbook!;
    expect(engine.unsetStrictInputs(plain, {})).toEqual([]);
  });

  it("refuses at load a refill template reading an input the step does not declare", async () => {
    expect(await errorsOf(withScope("{ type: string }", '{ done: "{{ pool.done }}", scope: "{{ inputs.other }}" }'))).toMatch(
      /fanout\.pool\.refill\.inputs\.scope uses "\{\{ inputs\.other \}\}" but the step declares no such input/,
    );
  });

  it("a refill pass that meets an unset input says how to fix it", async () => {
    const ctx = await setup(withScope("{ type: string }"));
    const playbook = (await loadPlaybooks(ctx.dir)).entries.find((entry) => entry.id === "parent")!.playbook!;
    const run = engine.newRun({ id: "run_x", playbook, workspaceId: "w", workspaceDir: ctx.dir, projectId: "p", branch: "main", managerAgentId: "m", inputs: { scope: "x" }, now: new Date().toISOString() });
    delete run.inputs.scope;
    run.steps.spawn!.fanout = { attempt: 1, loop: 0, startedAt: run.createdAt, children: [], pool: null } as never;
    const result = engine.poolPassInputs(run, "spawn", playbook.steps.find((step) => step.id === "spawn")!.fanout!.pool!, 1);
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toMatch(/fanout\.pool\.refill\.inputs\.scope reads "\{\{ inputs\.scope \}\}", which is not set; input "scope" is not set: provide it, or declare a non-empty default/);
  });
});

describe("add_fanout_item (ADR 2026-11-18-add-fanout-item)", () => {
  const add = (ctx: Ctx, runId: string, item: unknown, by: string | null = "mgr0", stepId = "spawn") => ctx.runtime.addFanoutItem({ runId, stepId, item, by });

  it("adds an item that waits for a slot, shows in pool.known / pending and is not proposed again by a refill", async () => {
    const { ctx, run, a } = await twoStarted();
    const added = await add(ctx, run.id, "x");
    expect(added).toEqual({ key: "x", status: "pending" });
    expect(kid(ctx, run.id, "x")).toMatchObject({ status: "pending", index: 2, item: '"x"', inputs: { item: "x", base: "main" }, workspaceName: "Work on x" });
    // max_active is 2 and both slots are taken: x waits.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(ctx.created).toHaveLength(2);
    expect(engine.poolContext(stepOf(ctx, run.id).fanout!, 1)).toMatchObject({ known: '["a","b","x"]', pending: '["x"]', active: '["a","b"]' });
    const events = ctx.store.get(run.id)!.history.filter((entry) => entry.type === "fanout_item_added");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ stepId: "spawn" });
    expect(events[0]!.detail).toContain("x: added by agent mgr0");
    // A slot frees: x starts like any pending item; the refill pass that lists it again adds nothing.
    await end(ctx, a.id, "completed", { result: "ra" });
    await until(() => ctx.created.length === 4);
    expect(ctx.created.map((workspace) => workspace.title)).toContain("Work on x");
    const pass = await createPass(ctx, ctx.created.findIndex((workspace) => workspace.title === "Refill #1") + 1, '["a"]');
    await until(() => pool(ctx, run.id).passes[0]!.status === "running");
    await endPass(ctx, pass.id, ["a", "x", "y"]);
    await until(() => pool(ctx, run.id).passes[0]!.status === "completed");
    expect(pool(ctx, run.id).passes[0]).toMatchObject({ added: ["y"], skipped: 2 });
    expect(kids(ctx, run.id).map((child) => child.key)).toEqual(["a", "b", "x", "y"]);
  });

  it("starts at once when a slot is free", async () => {
    const ctx = await setup(FILES(POOL().replace("max_active: 2", "max_active: 3")));
    const run = await startParent(ctx);
    await until(() => ctx.created.length === 2);
    await add(ctx, run.id, "x");
    await until(() => ctx.created.length === 3);
    expect(ctx.created[2]!.title).toBe("Work on x");
    expect(kid(ctx, run.id, "x").status).toBe("starting");
  });

  it("refuses a duplicate key (known, active, done), a bad item, a step that is not a fan-out or not running, and a caller that does not manage the run", async () => {
    const { ctx, run, a } = await twoStarted();
    await end(ctx, a.id, "completed", { result: "ra" });
    await until(() => kid(ctx, run.id, "a").status === "completed");
    await expect(add(ctx, run.id, "a")).rejects.toThrow(/key "a" is already in fan-out step "spawn" \(completed\)/);
    await expect(add(ctx, run.id, "b")).rejects.toThrow(/key "b" is already .*running/);
    await expect(add(ctx, run.id, "  ")).rejects.toThrow(/empty key/);
    await expect(add(ctx, run.id, ["x"])).rejects.toThrow(/not usable/);
    await expect(add(ctx, run.id, { id: 1 })).rejects.toThrow(/is an object: set `fanout.key`/);
    await expect(add(ctx, run.id, "x", "plan-agent")).rejects.toThrow(/only the manager of run/);
    await expect(add(ctx, run.id, "x", "mgr0", "plan")).rejects.toThrow(/not a fan-out step/);
    await expect(add(ctx, run.id, "x", "mgr0", "after")).rejects.toThrow(/not a fan-out step/);
    await expect(add(ctx, "nope", "x")).rejects.toThrow(/unknown run/);
    expect(kids(ctx, run.id).map((child) => child.key)).toEqual(["a", "b"]);
    // Human (panel) path: no manager check.
    await expect(add(ctx, run.id, "h", null)).resolves.toMatchObject({ key: "h" });
    expect(ctx.store.get(run.id)!.history.findLast((entry) => entry.type === "fanout_item_added")!.detail).toContain("added by the panel");
  });

  it("refuses when the fan-out step is not running yet or has ended", async () => {
    const ctx = await setup(FILES());
    const run = await startParent(ctx);
    await until(() => ctx.created.length === 2);
    await ctx.store.mutate(run.id, (current) => void (current.steps.spawn!.status = "completed"));
    await expect(add(ctx, run.id, "x")).rejects.toThrow(/not running \(completed\)/);
    await ctx.store.mutate(run.id, (current) => void (current.steps.spawn!.status = "pending"));
    await expect(add(ctx, run.id, "x")).rejects.toThrow(/not running/);
  });

  it("takes an object item through the key template, and refuses one the template cannot key", async () => {
    const spawn = POOL().replace('items: "{{ inputs.ready }}"', 'items: "{{ inputs.ready }}"\n      key: "{{ item.id }}"').replace('item: "{{ item }}"', 'item: "{{ item.id }}"').replace("Work on {{ item }}", "Work on {{ item.id }}");
    const ctx = await setup(FILES(spawn));
    await writeFile(path.join(ctx.dir, ".paseo/plugins/playbooks/scripts/plan.sh"), `#!/bin/sh\necho '{"summary": "planned", "outputs": {"ready": [{"id": "a"}], "base": "main"}}'\n`);
    const run = await startParent(ctx);
    await until(() => ctx.created.length === 1);
    await expect(add(ctx, run.id, { id: "t-9", title: "New" })).resolves.toMatchObject({ key: "t-9" });
    expect(kid(ctx, run.id, "t-9")).toMatchObject({ inputs: { item: "t-9" }, item: '{"id":"t-9","title":"New"}' });
    await expect(add(ctx, run.id, { id: "a" })).rejects.toThrow(/key "a" is already/);
    await expect(add(ctx, run.id, { name: "no id" })).rejects.toThrow(/"{{ item.id }}" is not set/);
    await expect(add(ctx, run.id, "plain")).rejects.toThrow(/"{{ item.id }}" is not set/);
  });
});

describe("a pool that waits on blockers accepts items (ADR 2026-11-18-pool-wait-accepts-items)", () => {
  const REFILL_WAIT = REFILL.replace("outputs:\n  items:", 'outputs:\n  waiting: { type: string, value: "{{ steps.pick.outputs.waiting }}" }\n  items:').replace("outputs: { items: { type: list } }", "outputs: { items: { type: list }, waiting: {} }");
  const idleFiles = (debounce = "", poll = "1h") => ({
    "parent.yaml": parent(POOL(`\n        idle: { output: waiting, poll: ${poll} }`, debounce ? `\n          debounce: ${debounce}` : "")),
    "child.yaml": CHILD,
    "refill.yaml": REFILL_WAIT,
  });
  const add = (ctx: Ctx, runId: string, item: unknown, by: string | null = "mgr0") => ctx.runtime.addFanoutItem({ runId, stepId: "spawn", item, by });
  const waitingPass = (ctx: Ctx, runId: string, items: string[] = []) => end(ctx, runId, "completed", { items: JSON.stringify(items), waiting: "true" });
  const refillWs = (ctx: Ctx, n: number) => ctx.created.findIndex((workspace) => workspace.title === `Refill #${n}`) + 1;

  /** a ended, b running; pass 1 found nothing ready and said blocked items remain. */
  async function waiting(debounce?: string, opts: { endB?: boolean } = {}) {
    const ctx = await setup(idleFiles(debounce));
    const run = await startParent(ctx);
    await until(() => ctx.created.length === 2);
    const a = await createChild(ctx, 1, "a");
    const b = await createChild(ctx, 2, "b");
    await until(() => kids(ctx, run.id).every((child) => child.status === "running"));
    await end(ctx, a.id, "completed", { result: "ra" });
    if (opts.endB) await end(ctx, b.id, "completed", { result: "rb" });
    await until(() => refillWs(ctx, 1) > 0);
    const pass1 = await createPass(ctx, refillWs(ctx, 1), opts.endB ? '["a","b"]' : '["a"]');
    await until(() => pool(ctx, run.id).passes[0]!.status === "running");
    await waitingPass(ctx, pass1.id);
    await until(() => pool(ctx, run.id).passes[0]!.status === "completed");
    return { ctx, run, a, b };
  }

  it("loads the idle block, and refuses an output the pass playbook lacks or a bad poll", async () => {
    const { dir } = await setup(idleFiles("", "30m"));
    const loaded = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "parent")!;
    expect(loaded.errors).toEqual([]);
    expect(loaded.playbook!.steps.find((step) => step.id === "spawn")!.fanout!.pool!.idle).toEqual({ output: "waiting", pollMs: 30 * 60_000 });
    expect(await errorsOf({ ...idleFiles(), "refill.yaml": REFILL })).toMatch(/fanout\.pool\.idle\.output: playbook "refill" has no output "waiting"/);
    expect(await errorsOf(idleFiles("", "soon"))).toMatch(/fanout\.pool\.idle\.poll: expected a duration/);
  });

  it("stays open while the pass says items are blocked, and accepts an item (known/pending, never listed again), re-planning at once", async () => {
    const { ctx, run, b } = await waiting();
    expect(stepOf(ctx, run.id).status).toBe("running");
    expect(pool(ctx, run.id).passes[0]).toMatchObject({ waiting: true, counted: true });
    expect(engine.poolWaiting(stepOf(ctx, run.id).fanout!, engine.stepDef(ctx.store.get(run.id)!, "spawn").fanout!.pool)).toBe(true);
    expect(await add(ctx, run.id, "x")).toMatchObject({ key: "x" });
    // Re-plan: one pass, started because of the add, not counted against max_refills; x starts under max_active.
    await until(() => pool(ctx, run.id).passes.length === 2);
    expect(pool(ctx, run.id).passes[1]).toMatchObject({ n: 2, counted: false });
    expect(pool(ctx, run.id).refills).toBe(1);
    expect(pool(ctx, run.id).wakeAt).toBeNull();
    expect(engine.poolContext(stepOf(ctx, run.id).fanout!, 2).known).toBe('["a","b","x"]');
    expect(ctx.store.get(run.id)!.history.find((entry) => entry.type === "fanout_refill_started" && entry.detail.includes("refill #2"))!.detail).toContain("an item was added while the pool waited on blockers");
    expect(ctx.store.get(run.id)!.history.map((entry) => entry.type)).toContain("fanout_pool_waiting");
    await until(() => refillWs(ctx, 2) > 0);
    const pass2 = await createPass(ctx, refillWs(ctx, 2), '["a"]');
    await until(() => pool(ctx, run.id).passes[1]!.status === "running");
    await endPass(ctx, pass2.id, ["x", "y"]);
    await until(() => pool(ctx, run.id).passes[1]!.status === "completed");
    expect(pool(ctx, run.id).passes[1]).toMatchObject({ added: ["y"], skipped: 1, waiting: false });
    expect(b.id).toBeDefined();
  });

  it("ends when a pass no longer says blocked items remain", async () => {
    const { ctx, run, b } = await waiting();
    await end(ctx, b.id, "completed", { result: "rb" });
    await until(() => refillWs(ctx, 2) > 0);
    const pass2 = await createPass(ctx, refillWs(ctx, 2), '["a","b"]');
    await until(() => pool(ctx, run.id).passes[1]!.status === "running");
    await endPass(ctx, pass2.id, []);
    await until(() => stepOf(ctx, run.id).status === "completed");
    expect(pool(ctx, run.id).refills).toBe(2);
  });

  it("coalesces several adds in a short time into one re-plan", async () => {
    const { ctx, run } = await waiting("1s");
    await add(ctx, run.id, "x");
    await add(ctx, run.id, "y");
    await add(ctx, run.id, "z");
    expect(pool(ctx, run.id).passes).toHaveLength(1);
    await until(() => pool(ctx, run.id).passes.length === 2, 6000);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(pool(ctx, run.id).passes).toHaveLength(2);
    expect(JSON.parse(engine.poolContext(stepOf(ctx, run.id).fanout!, 2).known)).toEqual(["a", "b", "x", "y", "z"]);
  });

  it("refuses a duplicate key while waiting, and refuses once the step has ended or the run was canceled", async () => {
    const { ctx, run } = await waiting();
    await expect(add(ctx, run.id, "a")).rejects.toThrow(/key "a" is already in fan-out step "spawn"/);
    await expect(add(ctx, run.id, "x", "plan-agent")).rejects.toThrow(/only the manager of run/);
    await ctx.store.mutate(run.id, (current) => void (current.steps.spawn!.status = "completed"));
    await expect(add(ctx, run.id, "x")).rejects.toThrow(/not running \(completed\)/);
    await ctx.store.mutate(run.id, (current) => void (current.steps.spawn!.status = "running"));
    await ctx.store.mutate(run.id, (current) => void (current.status = "canceled"));
    await expect(add(ctx, run.id, "x")).rejects.toThrow(/has ended/);
  });

  it("re-plans on the poll interval without counting against max_refills", async () => {
    const { ctx, run } = await waiting();
    const state = stepOf(ctx, run.id).fanout!;
    const config = engine.stepDef(ctx.store.get(run.id)!, "spawn").fanout!.pool!;
    const endedAt = Date.parse(pool(ctx, run.id).passes[0]!.endedAt!);
    expect(engine.poolPassDue(state, config, endedAt + 59 * 60_000)).toBe(false);
    expect(engine.poolPassDue(state, config, endedAt + 60 * 60_000)).toBe(true);
    // Even at the cap, a waiting pool keeps re-planning.
    pool(ctx, run.id).refills = config.maxRefills;
    expect(engine.poolPassDue(state, config, endedAt + 60 * 60_000)).toBe(true);
  });

  it("an item added while a child ends at the same moment: one pass at a time, and the ending is accounted by exactly one follow-up", async () => {
    const { ctx, run, b } = await waiting();
    await Promise.all([add(ctx, run.id, "x"), end(ctx, b.id, "completed", { result: "rb" })]);
    await until(() => refillWs(ctx, 2) > 0);
    // Never two passes at once: b's ending is covered by this pass or waits for the next.
    expect(pool(ctx, run.id).passes.filter((pass) => pass.status === "starting" || pass.status === "running")).toHaveLength(1);
    const pass2 = await createPass(ctx, refillWs(ctx, 2), '["a"]');
    await until(() => pool(ctx, run.id).passes[1]!.status === "running");
    await endPass(ctx, pass2.id, ["x"]);
    await until(() => pool(ctx, run.id).passes.length === 3 || (pool(ctx, run.id).passes.length === 2 && pool(ctx, run.id).handled.includes("b")));
    const keys = pool(ctx, run.id).passes.flatMap((pass) => pass.keys);
    expect(keys).toContain("b");
    expect(JSON.parse(engine.poolContext(stepOf(ctx, run.id).fanout!, 3).known)).toEqual(["a", "b", "x"]);
    expect(pool(ctx, run.id).passes.length).toBeLessThanOrEqual(3);
  });

  it("a pool without idle still ends when nothing is ready, and a pass saying waiting is ignored", async () => {
    const ctx = await setup({ "parent.yaml": parent(POOL()), "child.yaml": CHILD, "refill.yaml": REFILL_WAIT });
    const run = await startParent(ctx);
    await until(() => ctx.created.length === 2);
    const a = await createChild(ctx, 1, "a");
    const b = await createChild(ctx, 2, "b");
    await until(() => kids(ctx, run.id).every((child) => child.status === "running"));
    await end(ctx, a.id, "completed", { result: "ra" });
    await end(ctx, b.id, "completed", { result: "rb" });
    // The first refill can start before the second child finishes. In that case
    // the pool needs a second pass to see both results before it can drain.
    for (const n of [1, 2]) {
      await until(() => refillWs(ctx, n) > 0);
      const keys = pool(ctx, run.id).passes[n - 1]!.keys;
      const pass = await createPass(ctx, refillWs(ctx, n), JSON.stringify(keys));
      await until(() => pool(ctx, run.id).passes[n - 1]!.status === "running");
      await waitingPass(ctx, pass.id);
      if (keys.length === 2) break;
    }
    await until(() => stepOf(ctx, run.id).status === "completed");
  });
});

describe("restart in a shared fan-out workspace", () => {
  const files = (items: string[], work: string) => ({
    "parent.yaml": `
manager: { mode: none }
permissions: { on_request: deny }
steps:
  - id: spawn
    inputs: { ready: '${JSON.stringify(items)}' }
    fanout:
      playbook: child
      workspace: { mode: parent }
      items: "{{ inputs.ready }}"
      inputs: { item: "{{ item }}" }
`,
    "child.yaml": `
manager: { mode: none }
permissions: { on_request: deny }
inputs: { item: { required: true } }
steps:
  - id: prepare
    script: { run: plan.sh }
    outputs: { base: {} }
  - id: work
    needs: [prepare]
    ${work}
`,
  });

  function restart(ctx: Ctx, runId: string) {
    const tool = runTools(ctx.runtime).find(t => t.name === "restart_run")!;
    return tool.execute(tool.input.parse({ runId, stepId: "work" }), { agent: { id: "operator" } } as never);
  }

  it("retries the failed script in place without repeating preparation", async () => {
    const ctx = await setup(files(["a"], "inputs: [base]\n    script: { run: work.sh }"));
    const scripts = path.join(ctx.dir, ".paseo/plugins/playbooks/scripts");
    await writeFile(path.join(scripts, "plan.sh"), `#!/bin/sh
echo prepare >> trace
echo '{"outputs":{"base":"saved"}}'
`);
    await writeFile(path.join(scripts, "work.sh"), `#!/bin/sh
echo "work-$PLAYBOOK_INPUT_BASE" >> trace
if mkdir once 2>/dev/null; then echo '{"outcome":"failure","summary":"retry me"}'; exit 1; fi
echo '{}'
`, { mode: 0o755 });
    // Restart at failure, before the parent's next tick can join the fan-out.
    let result: ReturnType<typeof restart> | undefined;
    ctx.store.onChange((before, after) => {
      if (!result && after.parent && before.status !== "failed" && after.status === "failed") result = restart(ctx, after.id);
    });
    const input = startRun.input.parse({ workspaceId: "ws0", playbook: "parent", inputs: {}, sameWorkspace: true });
    const started = startRun.output.parse(await ctx.runtime.startFromDialog(input));
    if (started.status !== "started") throw new Error(started.status);
    await until(() => !!result, 10_000);
    expect(await result).toMatchObject({ text: expect.stringContaining('restarted from "work"') });
    await until(() => ctx.store.get(started.runId)?.status === "completed", 10_000);
    expect(ctx.store.list().filter(run => run.parent)).toMatchObject([{ status: "completed", workspaceId: "ws0" }]);
    expect(ctx.created).toHaveLength(0);
    expect(await readFile(path.join(ctx.dir, "trace"), "utf8")).toBe("prepare\nwork-saved\nwork-saved\n");
  }, 25_000);

  // Freeze the parent between visits. A gate keeps the winning restart active for conflict checks.
  async function failedVisits() {
    const ctx = await setup(files(["a", "b"], "gate: { question: Continue? }"), 60_000);
    const { entries } = await loadPlaybooks(ctx.dir);
    expect(entries.flatMap(entry => entry.errors)).toEqual([]);
    const playbook = (id: string) => entries.find(entry => entry.id === id)!.playbook!;
    const now = new Date().toISOString();
    const home = { workspaceId: "ws0", workspaceDir: ctx.dir, projectId: "p", managerAgentId: "", branch: null, now };
    const owner = engine.newRun({ ...home, id: "parent", playbook: playbook("parent"), inputs: {} });
    expect(engine.startFanout(owner, "spawn", { agentId: fanoutAttemptId(owner.id, "spawn", 1), now }).error).toBeNull();
    for (const item of owner.steps.spawn!.fanout!.children) {
      const parent = { runId: owner.id, stepId: "spawn", key: item.key };
      const child = engine.newRun({ ...home, id: item.key, playbook: playbook("child"), inputs: item.inputs, parent });
      Object.assign(child.steps.prepare!, { status: "completed", outputs: { base: "saved" } });
      engine.failRun(child, "interrupted before work", now);
      Object.assign(item, { runId: child.id, workspaceId: home.workspaceId, status: "failed", endedAt: now });
      await ctx.store.create(child);
    }
    await ctx.store.create(owner);
    return { ...ctx, restart: (runId: string) => restart(ctx, runId) };
  }

  it.each(["running", "failed"] as const)("resumes at work when the parent sees the visit as %s", async status => {
    const ctx = await failedVisits();
    await ctx.store.mutate("parent", owner => {
      const item = owner.steps.spawn!.fanout!.children[0]!;
      item.status = status;
      if (status === "running") item.endedAt = null;
    });
    expect(await ctx.restart("a")).toMatchObject({ text: expect.stringContaining('restarted from "work"') });
    const run = ctx.store.get("a")!;
    expect(run.steps.prepare).toMatchObject({ status: "completed", outputs: { base: "saved" }, attempts: [] });
    expect(run.status).toBe("waiting_gate");
    expect(run.gates).toMatchObject([{ stepId: "work", status: "pending" }]);
    expect(kids(ctx, "parent")[0]).toMatchObject({ runId: "a", status: "running" });
    expect(ctx.created).toHaveLength(0);
  });

  it("admits just one parallel restart and keeps the sibling excluded", async () => {
    const ctx = await failedVisits();
    const results = await Promise.all([ctx.restart("a"), ctx.restart("b")]);
    expect(results.filter(result => result.isError)).toHaveLength(1);
    const [winner, loser] = results[0]!.isError ? ["b", "a"] : ["a", "b"];
    expect(ctx.store.get(winner)!.status).toBe("waiting_gate");
    expect(await ctx.restart(loser)).toMatchObject({ isError: true });
    expect(ctx.store.get(loser)!.status).toBe("failed");
    expect(await ctx.restart(winner)).toMatchObject({ isError: true, text: expect.stringContaining("only a finished run") });
  });

  it("still sees an unrelated active run behind the waiting parent", async () => {
    const ctx = await failedVisits();
    const other = structuredClone(ctx.store.get("b")!);
    Object.assign(other, { id: "other", parent: null, status: "running" });
    await ctx.store.create(other);
    expect(await ctx.restart("a")).toMatchObject({ isError: true, text: expect.stringContaining("active run (other)") });
    expect(ctx.store.get("a")!.status).toBe("failed");
  });

  it("checks the live checkout even when both saved directories agree", async () => {
    const ctx = await failedVisits();
    for (const id of ["parent", "a"]) await ctx.store.mutate(id, run => { run.workspaceDir += "/stale"; });
    expect(await ctx.restart("a")).toMatchObject({ isError: true, text: expect.stringContaining("no longer matches") });
  });

  it("still requires completed prerequisites", async () => {
    const ctx = await failedVisits();
    await ctx.store.mutate("a", run => { run.steps.prepare!.status = "pending"; });
    expect(await ctx.restart("a")).toMatchObject({ isError: true, text: expect.stringContaining("needs prepare") });
  });

  const invalid: Record<string, (owner: Run) => void> = {
    "no opt-in": owner => { delete engine.stepDef(owner, "spawn").fanout!.workspace; },
    "different directory": owner => { owner.workspaceDir += "/other"; },
    "different project": owner => { owner.projectId = "other"; },
    "wrong key": owner => { owner.steps.spawn!.fanout!.children[0]!.key = "other"; },
    "wrong playbook": owner => { engine.stepDef(owner, "spawn").fanout!.playbook = "other"; },
    "different policy": owner => { owner.playbook.permissions.onRequest = "escalate"; },
    "paused parent": owner => { owner.pausedAt = new Date().toISOString(); },
    "stale link": owner => { owner.steps.spawn!.fanout!.children[0]!.runId = "replacement"; },
    "wrong workspace receipt": owner => { owner.steps.spawn!.fanout!.children[0]!.workspaceId = "other"; },
    "refill in flight": owner => {
      owner.steps.spawn!.fanout!.pool = PoolStateSchema.parse({ passes: [{ n: 1, status: "starting", startedAt: owner.createdAt }] });
    },
    "starting sibling": owner => { owner.steps.spawn!.fanout!.children[1]!.status = "starting"; },
  };
  it.each(Object.keys(invalid))("refuses a shared restart with %s", async reason => {
    const ctx = await failedVisits();
    await ctx.store.mutate("parent", invalid[reason]!);
    expect(await ctx.restart("a")).toMatchObject({ isError: true });
    expect(ctx.store.get("a")!.status).toBe("failed");
  });
});

describe("bounded admission", () => {
  function batch(limit = "1", keys = '["a","b"]', initial = "[]", manual = false) {
    const files = FILES(POOL()
      .replace("      pool:", `      admission: { limit_input: slots, keys_input: scope, manual: ${manual} }\n      pool:`)
      .replace("          playbook: refill", "          initial: true\n          playbook: refill"));
    files["parent.yaml"] = files["parent.yaml"].replace("inputs: [ready, base]",
      `inputs: { ready: '${initial}', base: main, slots: '${limit}', scope: '${keys}' }`);
    return files;
  }

  it("runs a first check for an empty batch, applies the lower limit, then stops at the last key", async () => {
    const ctx = await setup(batch());
    const parent = await startParent(ctx);
    const id = parent.id;
    await until(() => ctx.created.length === 1);
    expect(ctx.created[0]?.title).toBe("Refill #1");
    expect(stepOf(ctx, id).fanout).toMatchObject({ admissionLimit: 1, admissionKeys: ["a", "b"] });
    await expect(ctx.runtime.addFanoutItem({ runId: id, stepId: "spawn", item: "a", by: "mgr0" })).rejects.toThrow(/requires admission/);
    const first = await createPass(ctx, 1, "[]");
    await endPass(ctx, first.id, ["a"]);
    await until(() => ctx.created.length === 2);
    const a = await createChild(ctx, 2, "a");
    await end(ctx, a.id, "completed");
    await until(() => ctx.created.length === 3);
    const second = await createPass(ctx, 3, '["a"]');
    await endPass(ctx, second.id, ["a", "b"]);
    await until(() => ctx.created.length === 4);
    const b = await createChild(ctx, 4, "b");
    expect(kids(ctx, id).map((child) => child.key)).toEqual(["a", "b"]);
    expect(() => ctx.runtime.checkReplacement(a.id, "child")).toThrow(/bounded admission/);
    await expect(ctx.runtime.restartRun(a.id, "work", null, "operator")).rejects.toThrow(/all slots are held/);
    await end(ctx, b.id, "completed");
    await until(() => stepOf(ctx, id).status === "completed");
    expect(ctx.created).toHaveLength(4);
    await expect(ctx.runtime.restartRun(a.id, "work", null, "operator")).rejects.toThrow(/no longer authorizes/);
  });

  it.each([["a", "b"], ["other"]])("rejects a bad pass as a unit with first key %s", async (...items) => {
    const ctx = await setup(batch());
    const { id } = await startParent(ctx);
    await until(() => ctx.created.length === 1);
    const pass = await createPass(ctx, 1, "[]");
    await endPass(ctx, pass.id, items);
    await until(() => pool(ctx, id).status === "stopped");
    expect(kids(ctx, id)).toEqual([]);
    expect(pool(ctx, id).stopReason).toMatch(/admission/);
  });

  it("counts pending and active items against a manual admission limit", async () => {
    const ctx = await setup(batch("1", '["a","b"]', '["a"]', true));
    const { id } = await startParent(ctx);
    await until(() => ctx.created.length === 1);
    const snapshot = structuredClone(ctx.store.get(id)!);
    const child = snapshot.steps.spawn!.fanout!.children[0]!;
    for (const status of ["pending", "starting", "running"] as const) {
      child.status = status;
      expect(() => engine.addFanoutItem(snapshot, "spawn", "b", snapshot.createdAt, null)).toThrow(/admission limit/);
    }
    child.status = "failed";
    expect(() => engine.addFanoutItem(snapshot, "spawn", "c", snapshot.createdAt, null)).toThrow(/outside/);
    expect(engine.addFanoutItem(snapshot, "spawn", "b", snapshot.createdAt, null).key).toBe("b");
  });

  it.each([
    ["0", '["a"]', "[]"], ["3", '["a"]', "[]"], ["1", '["a","a"]', "[]"],
    ["1", '["a"]', '["b"]'], ["1", '["a","b"]', '["a","b"]'],
  ])("rejects a bad limit, scope or initial selection: %s %s %s", async (limit, keys, initial) => {
    const ctx = await setup(batch(limit, keys, initial));
    const { id } = await startParent(ctx);
    await until(() => stepOf(ctx, id).status === "failed");
    expect(ctx.created).toHaveLength(0);
  });
});

describe("bounded child preflight", () => {
  it.each(["ready", "waiting", "blocked", "unavailable", "paused"])("requires an installed ready check (%s)", async status => {
    const child = CHILD.replace("title: Child", `title: Child
start:
  claim: { group: delivery, input: item }
  after: [{ check: { name: verify, inputs: { dependency: "{{ inputs.dependency }}" } } }]`)
      .replace("  item: { type:", "  dependency: { type: string, default: '' }\n  item: { type:");
    const files = FILES(POOL().replace("      pool:", "      admission: { limit_input: slots, manual: false }\n      pool:"));
    files["parent.yaml"] = files["parent.yaml"].replace("inputs: [ready, base]", `inputs: { ready: '["a"]', base: main, slots: '1' }`);
    files["child.yaml"] = child;
    const ctx = await setup(files);
    if (status !== "unavailable") {
      const check = path.join(ctx.dir, "verify");
      const ready = status === "ready" || status === "paused";
      const result = JSON.stringify({ status: ready ? "ready" : status, blockers: ready ? [] : [{ ref: "source", detail: "unverified" }] });
      await writeFile(check, `#!/bin/sh
grep -q '"dependency":""' || exit 1
echo '${result}'
`, { mode: 0o700 });
      await writeFile(path.join(ctx.dir, "start-checks.json"), JSON.stringify({ verify: check }));
    }
    const parent = await startParent(ctx);
    if (status === "paused") {
      await until(() => ctx.created.length === 1);
      await ctx.store.mutate(parent.id, current => engine.pauseRun(current, new Date().toISOString()));
      await expect(createChild(ctx, 1, "a")).rejects.toThrow(/no longer holds/);
      expect(ctx.store.list().filter(run => run.parent)).toHaveLength(0);
      return;
    }
    if (status === "ready") {
      await until(() => ctx.created.length === 1);
      const child = await createChild(ctx, 1, "a");
      expect(child.parent?.runId).toBe(parent.id);
      expect(child.playbook.startAfter).toHaveLength(1);
      await until(() => kid(ctx, parent.id, "a").status === "running");
      await expect(ctx.runtime.startFromPanel({ workspaceId: "ws0", playbook: "child", inputs: { item: "A", base: "other" }, force: false })).rejects.toThrow(/already claimed/);
    } else {
      await until(() => stepOf(ctx, parent.id).status === "completed");
      expect(kid(ctx, parent.id, "a").status).toBe("not_started");
      expect(ctx.created).toHaveLength(0);
    }
  });
});

describe("managerless fan-out workspace", () => {
  const files = (shared: boolean) => ({
    "dispatch.yaml": `
manager: { mode: none }
permissions: { on_request: deny }
steps:
  - id: discover
    script: { run: discover.sh }
    outputs: { items: { type: list } }
  - id: process
    needs: [discover]
    inputs: [items]
    fanout:
      playbook: visit
      ${shared ? "workspace: { mode: parent }" : ""}
      items: "{{ inputs.items }}"
      key: "{{ item.key }}"
      max_active: 50
      inputs: { card: "{{ item.card }}" }
      pool:
        refill:
          playbook: refill
          inputs: { pass_id: "{{ pool.refill }}" }
          after: ended
          max_refills: 2
`,
    "visit.yaml": `
manager: { mode: none }
permissions: { on_request: deny }
inputs: { card: { required: true } }
steps:
  - id: work
    inputs: [card]
    script: { run: visit.sh }
`,
    "refill.yaml": `
manager: { mode: none }
permissions: { on_request: deny }
inputs: { pass_id: { required: true } }
steps:
  - id: discover
    inputs: [pass_id]
    script: { run: refill.sh }
    outputs: { items: { type: list } }
outputs: { items: { type: list, value: "{{ steps.discover.outputs.items }}" } }
`,
  });

  it("refuses a refill with a different permission policy", async () => {
    const config = files(true);
    config["refill.yaml"] = config["refill.yaml"].replace("deny", "escalate");
    const scripts = Object.fromEntries(Object.entries(config).map(([file, yaml]) => [file, yaml.replace(/\w+\.sh/, "plan.sh")]));
    expect(await errorsOf(scripts, "dispatch")).toContain("fanout.workspace incompatible with refill");
  });

  it.each([[false, false], [true, false], [true, true]])("runs the same card once per pass (parent workspace: %s, already queued: %s)", async (shared, queued) => {
    const ctx = await setup(files(shared));
    const scripts = path.join(ctx.dir, ".paseo/plugins/playbooks/scripts");
    const items = [{ card: "neutral", key: "neutral:0" }];
    if (queued) items.push({ card: "neutral", key: "neutral:1" });
    for (const [file, command] of Object.entries({
      discover: `echo '${JSON.stringify({ outputs: { items } })}'`,
      visit: `echo "visit $PLAYBOOK_INPUT_CARD" >> trace; echo '{}'`,
      refill: `echo "refill $PLAYBOOK_INPUT_PASS_ID" >> trace
if [ "$PLAYBOOK_INPUT_PASS_ID" = 1 ]; then
  echo '{"outputs":{"items":[{"card":"neutral","key":"neutral:1"}]}}'
else
  echo '{"outputs":{"items":[]}}'
fi`,
    })) {
      await writeFile(path.join(scripts, file + ".sh"), `#!/bin/sh
set -eu
mkdir busy
trap 'rmdir busy' EXIT
${command}
`, { mode: 0o755 });
    }
    const input = startRun.input.parse({ workspaceId: "ws0", playbook: "dispatch", inputs: {}, sameWorkspace: true });
    const started = startRun.output.parse(await ctx.runtime.startFromDialog(input));
    if (started.status !== "started") throw new Error(started.status);
    expect((await ctx.runtime.startFromDialog(input)).status).toBe("duplicate");
    await expect(ctx.runtime.startFromDialog({ ...input, playbook: "visit", inputs: { card: "other" } })).rejects.toThrow(/active run/);
    const parent = () => ctx.store.get(started.runId)!;
    await until(() => ["completed", "failed"].includes(parent().status), 25_000);
    expect(parent().status).toBe("completed");
    const runs = ctx.store.list().filter(run => run.parent?.runId === started.runId);
    expect(runs.map(run => run.parent!.key).sort()).toEqual(["neutral:0", "neutral:1", "refill:1", "refill:2"]);
    expect(new Set(runs.map(run => run.id)).size).toBe(4);
    expect(ctx.created).toHaveLength(shared ? 0 : 4);
    for (const run of runs) {
      expect(run.status).toBe("completed");
      expect(run.workspaceCreated).toBe(!shared);
      expect(run.workspaceId === "ws0").toBe(shared);
      expect(run.playbook.permissions.onRequest).toBe("deny");
    }
    expect(await readFile(path.join(ctx.dir, "trace"), "utf8")).toBe("visit neutral\nrefill 1\nvisit neutral\nrefill 2\n");
    expect(ctx.sent).toEqual([]);
  }, 30_000);
});
