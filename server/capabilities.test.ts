import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scriptAttemptId, type Run } from "../shared/types";
import { boundary, PolicyGuard, type Capabilities } from "./capabilities";
import { newRun, requestGate, startAttempt } from "./engine";
import { loadPlaybooks } from "./loader";
import { Runtime } from "./runtime";
import { RunStore } from "./store";
import { createToolChannel, type ToolPort } from "./tool-channel";
import { decoder, frame, requestLimit } from "./tool-frame";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const now = () => new Date().toISOString();
const capability = "artifact-reader";
const host = (extra: Partial<Capabilities> = {}): Capabilities => ({
  id: capability,
  governs: run => run.requiredCapability === capability,
  preflight: async ctx => ({ phase: ctx.phase }),
  settle: async () => true,
  current: () => true,
  check() {},
  ...extra,
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "script-capability-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const folder = path.join(root, ".paseo/plugins/playbooks");
  const scripts = path.join(folder, "scripts");
  await mkdir(scripts, { recursive: true });
  await writeFile(path.join(folder, "read.yaml"), [
    "capability: { required: artifact-reader }",
    "manager: { mode: caller }",
    "steps:",
    "  - id: read",
    "    script: { run: read.cjs }",
    "  - id: publish",
    "    needs: [read]",
    "    gate: { question: Publish? }",
  ].join("\n"));
  const file = path.join(scripts, "read.cjs");
  await writeFile(file, "#!" + process.execPath + "\n" + [
    'const {callTool} = require("./script-tools.js");',
    'if (process.env.UNRELATED_TEST_VALUE) throw Error("inherited environment");',
    'callTool("read", {part: 1}).then(value => {',
    '  console.log(JSON.stringify({summary: value.label}));',
    '}).catch(() => { process.exitCode = 1 });',
  ].join("\n"), { mode: 0o700 });
  const { entries } = await loadPlaybooks(root, { includeGlobal: false });
  expect(entries[0].errors).toEqual([]);
  const run = newRun({ id: "run_sample", projectId: "project", workspaceId: "workspace", workspaceDir: root,
    managerAgentId: "caller", branch: null, inputs: {}, playbook: entries[0].playbook!, now: now() });
  run.callerManagerId = "caller";
  run.requiredCapability = capability;
  const store = async (guard: PolicyGuard) => {
    const db = new RunStore(path.join(root, "runs"), {
      admission: r => guard.check(r),
      beforeGates: (r, prior) => guard.gates(r, prior),
    });
    await db.init();
    cleanup.push(() => db.close());
    return db;
  };
  return { root, run, scripts, file, store };
}

function begin(run: Run) {
  const agentId = scriptAttemptId(run.id, "read", 1);
  startAttempt(run, "read", { agentId, brief: "", now: now(), readonlySnapshot: null });
  return agentId;
}

describe("required capabilities", () => {
  it("checks project policy even without an adapter and preserves ordinary defaults", () => {
    const missing = new PolicyGuard(undefined, { requiredCapability: () => capability });
    expect(() => missing.resolve("p", { id: "book" }, {})).toThrow(/unavailable/);
    const plain = new PolicyGuard();
    expect(plain.resolve("p", { id: "book" }, {})).toBeUndefined();
    expect(() => plain.resolve("p", { id: "book" }, {}, capability)).toThrow(/unavailable/);
    expect(() => new PolicyGuard(host()).resolve("p", { id: "book", requiredCapability: "other" }, {}, capability))
      .toThrow(/conflict/);
  });

  it("waits for settlement and rejects changes during preflight", async () => {
    const { run } = await fixture();
    const changes: string[] = [];
    const guard = new PolicyGuard(host({
      preflight: async ctx => { changes.push(ctx.phase); return "proof"; },
      settle: async (_, proof) => { await Promise.resolve(); changes.push(String(proof)); return false; },
    }));
    await expect(guard.before(capability, boundary(run))).rejects.toThrow(/settlement/);
    expect(changes).toEqual(["entry", "proof"]);
    const changed = new PolicyGuard(host({
      preflight: async ctx => { ctx.inputs.extra = "changed"; return "proof"; },
    }));
    await expect(changed.before(capability, boundary(run))).rejects.toThrow(/settlement/);
    expect(run.inputs).not.toHaveProperty("extra");
  });

  it("holds a new pending gate before persistence if its evidence is unavailable", async () => {
    const { run, store } = await fixture();
    const guard = new PolicyGuard(host({ settle: async ctx => ctx.phase !== "gate" }));
    const db = await store(guard);
    await db.create(run);
    await expect(db.mutate(run.id, r => {
      r.steps.read.status = "completed";
      r.steps.publish.status = "ready";
      requestGate(r, "publish", "Review result", now());
    })).rejects.toThrow(/settlement/);
    expect(db.get(run.id)?.gates).toEqual([]);
    await expect(db.mutate(run.id, r => { delete r.requiredCapability; })).rejects.toThrow(/requirement/);
  });

  it("retains the measured definition and holds a restored run without the provider", async () => {
    const { run, store } = await fixture();
    const guard = new PolicyGuard(host());
    const db = await store(guard);
    const bytes = JSON.stringify(run.playbook);
    await db.create(run);
    await db.close();
    const restored = await store(new PolicyGuard());
    expect(restored.get(run.id)?.requiredCapability).toBe(capability);
    expect(JSON.stringify(restored.get(run.id)?.playbook)).toBe(bytes);
    expect(restored.heldForLocalWork(run.id)).toBe(true);
    await expect(restored.mutate(run.id, () => undefined)).rejects.toThrow(/hold/);
    await restored.close();
    expect((await store(guard)).heldForLocalWork(run.id)).toBe(false);
  });

  it("never consumes a second claim on recovery or replaces the original receipt", async () => {
    const { run, store } = await fixture();
    const receipt = "a".repeat(64);
    const claims = vi.fn(() => receipt);
    let authorized = true;
    const guard = new PolicyGuard(host({
      beforeAttempt: claims,
      verifyAttempt(_, step, agent, n, saved) {
        if (!authorized || step !== "read" || agent !== scriptAttemptId(run.id, "read", n) || saved !== receipt) {
          throw Error("invalid receipt");
        }
      },
    }));
    const db = await store(guard);
    await db.create(run);
    await db.mutate(run.id, r => guard.beforeAttempt(r, "read", begin(r), 1));
    await expect(db.mutate(run.id, r => { delete r.steps.read.attempts[0].capabilityReceipt; })).rejects.toThrow(/evidence/);
    await db.close();
    const restored = await store(guard);
    expect(restored.get(run.id)?.steps.read.attempts[0].capabilityReceipt).toBe(receipt);
    expect(restored.heldForLocalWork(run.id)).toBe(false);
    authorized = false;
    expect(restored.heldForLocalWork(run.id)).toBe(true);
    expect(claims).toHaveBeenCalledTimes(1);
  });

  it("does not reissue an external claim after a failed store commit", async () => {
    const { run, store } = await fixture();
    const spent = new Set<string>();
    const guard = new PolicyGuard(host({
      beforeAttempt(r, step) {
        const key = r.id + "/" + step;
        if (spent.has(key)) throw Error("already spent");
        spent.add(key);
        return "b".repeat(64);
      },
      verifyAttempt() {},
    }));
    const db = await store(guard);
    await db.create(run);
    const attempt = () => db.mutate(run.id, r => guard.beforeAttempt(r, "read", begin(r), 1));
    const write = vi.spyOn(db["snapshots"], "write").mockRejectedValueOnce(Error("persistence failed"));
    const results = await Promise.allSettled([attempt(), attempt()]);
    expect(results.map(x => x.status)).toEqual(["rejected", "rejected"]);
    expect(write).toHaveBeenCalledTimes(1);
    expect(spent.size).toBe(1);
    const restored = await store(guard);
    await expect(restored.mutate(run.id, r => guard.beforeAttempt(r, "read", begin(r), 1)))
      .rejects.toThrow("already spent");
    expect(restored.get(run.id)?.steps.read.attempts).toEqual([]);
  });

  it("bounds and validates partial, malformed and multiple frames", () => {
    const parse = decoder(requestLimit);
    const row = [1, "read", { part: 1 }];
    const bytes = Buffer.from(frame(row, requestLimit));
    expect(parse(bytes.subarray(0, 3))).toBeUndefined();
    expect(parse(bytes.subarray(3))).toEqual(row);
    expect(() => parse(Buffer.concat([bytes, bytes]))).toThrow();
    expect(() => frame([undefined], requestLimit)).toThrow();
    expect(() => decoder(16)(Buffer.alloc(17))).toThrow();
    expect(() => decoder(16)(Buffer.from([255, 10]))).toThrow();
  });

  it.skipIf(process.platform === "win32").each(["ok", "denied", "spent", "changed"])(
    "runs the workspace script over the attempt channel (%s)", async mode => {
      const { run, file, scripts, store, root } = await fixture();
      for (const name of ["tool-frame", "script-tools"]) {
        const source = await readFile(path.join(__dirname, name + ".ts"), "utf8");
        const { outputText } = transpileModule(source, { compilerOptions: { target: ScriptTarget.ES2020, module: ModuleKind.CommonJS } });
        await writeFile(path.join(scripts, name + ".js"), outputText);
      }
      let live = true;
      const events: string[] = [];
      const port: ToolPort = {
        names: ["read"], current: () => live,
        begin(q, check) {
          events.push("begin");
          return check() && q.index === 1 && q.name === "read" && JSON.stringify(q.input) === '{"part":1}' &&
            mode !== "denied" && mode !== "spent";
        },
        async invoke() { events.push("invoke"); live = mode !== "changed"; return { label: "read complete" }; },
        settle(_q, _result, check) { events.push("settle"); return check(); },
        confirmed: () => true,
        finish(_success, line, check) { events.push("finish"); return check() && JSON.parse(line!).summary === "read complete"; },
        refuse() { events.push("refused"); },
      };
      const guard = new PolicyGuard(host({
        script: () => true,
        open(ctx) {
          expect(ctx.file).toBe(file);
          return { file, channel: createToolChannel(ctx, port) };
        },
      }));
      const db = await store(guard);
      const agent = begin(run);
      await db.create(run);
      const runtime = new Runtime(db, { dataDir: root, autoStartAgents: false }, undefined, guard);
      cleanup.push(() => runtime.dispose());
      const delivered = vi.fn(async () => {});
      runtime["onCheckEnded"] = delivered;
      vi.stubEnv("UNRELATED_TEST_VALUE", "must not reach the script");
      try { runtime["runCheck"](run.id, "read", agent, "test"); } finally { vi.unstubAllEnvs(); }
      await vi.waitFor(() => expect(events.at(-1)).toMatch(/finish|refused/), { timeout: 5000 });
      expect(events).toEqual(mode === "ok" ? ["begin", "invoke", "settle", "finish"]
        : mode === "changed" ? ["begin", "invoke", "refused"] : ["begin", "refused"]);
      expect(delivered).toHaveBeenCalledTimes(mode === "ok" ? 1 : 0);
    },
  );
});
