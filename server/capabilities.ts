import type { ChildProcess } from "node:child_process";
import type { Run } from "../shared/types";
import type { ReviewAuthority } from "./review-authority";
export type RequestKey = {
  key: string;
  fingerprint: string;
};
export type Binding = Readonly<{
  runId: string;
  caller: string;
  capability: string;
  record: unknown;
}>;
export type JobView = {
  runId: string;
  workspaceId: string | null;
  requestKey?: RequestKey;
  reservation: {
    requiredCapability?: string;
    projectId: string | null;
    runId: string;
    callerId?: string;
    binding?: Binding;
    playbook: {
      id: string;
      managerMode?: string;
    };
    inputs: Record<string, unknown>;
  };
};
export type NativeView = {
  job(id: string): JobView | undefined;
  run(id: string): Run | undefined;
};
export type ScriptChannel = {
  env: NodeJS.ProcessEnv;
  selected: boolean;
  finish(success: boolean, line?: string | null): boolean;
  stop(): void;
  current(): boolean;
  bind(pipe: unknown, child: ChildProcess, release: (code: number) => void): void;
};
export type ScriptContext = {
  run: Run;
  root: string;
  step: string;
  attempt: string;
  script: string;
  file: string;
  env: NodeJS.ProcessEnv;
  current(): Run | undefined;
};
export type LaunchGuard = {
  applies(playbook: string, inputs: Record<string, unknown>): boolean;
  bind(project: string | null, id: string, caller: string, request: RequestKey | undefined, playbook: JobView["reservation"]["playbook"], inputs: Record<string, unknown>): Binding;
  check(job: JobView): Binding;
  provision(job: JobView): void;
  // A controller may supply an isolated checkout only for a new reserved run.
  start(job: JobView, run: Run): Promise<void>;
};
export type Capabilities = Readonly<{
  id: string;
  launch?: LaunchGuard;
  preflight(context: Boundary): Promise<unknown>;
  settle(context: Boundary, proof: unknown): Promise<boolean>;
  current(context: Boundary): boolean;
  reviewAuthority?: ReviewAuthority;
  executionHolds?: readonly string[];
  governs(run: Run): boolean;
  check(run: Run): void;
  evidence?(run: Run, step: string): string;
  // Runs inside the serialized mutation. A refused write cannot unwind a committed claim.
  beforeAttempt?(run: Run, step: string, agent: string, attempt: number): string | undefined;
  verifyAttempt?(run: Run, step: string, agent: string, attempt: number, receipt: string): void;
  dispatch?(run: Run, step: string, agent: string, attempt: number, first: boolean): void;
  script?(run: Run, step: string): boolean;
  open?(context: ScriptContext): {
    file: string;
    channel: ScriptChannel;
  };
  close?(id: string): void;
  dispose?(): void;
}>;
export type CapabilityFactory = (native: NativeView) => Capabilities;

export function requireProvider(p: Capabilities | undefined, id?: string) {
  if (!p || !p.id || id !== undefined && p.id !== id)
    throw Error("Required run capability unavailable");
  return p;
}

export function admit(p: Capabilities | undefined, r: Run) {
  if (r.requiredCapability !== undefined) {
    const active = requireProvider(p, r.requiredCapability);
    if (active.governs(r) !== true)
      throw Error("Required run scope changed");
    active.check(r);
  }
  else if (p?.governs(r))
    p.check(r);
}

export function appendEvidence(text: string, evidence: string) { return evidence ? text + "\n\n" + evidence : text; }
export type Policy = {
  requiredCapability(projectId: string | null, playbookId: string, inputs: Record<string, unknown>): string | undefined;
};
export type Boundary = Readonly<{
  phase: "provision" | "entry" | "gate";
  projectId: string | null;
  runId: string;
  playbook: Run["playbook"];
  inputs: Record<string, unknown>;
  caller: string;
  workspaceId?: string;
  gate?: Run["gates"][number];
}>;

export function boundary(r: Run, gate?: Run["gates"][number]): Boundary {
  return Object.freeze(structuredClone({ phase: gate ? "gate" as const : "entry" as const, projectId: r.projectId, runId: r.id,
    playbook: r.playbook, inputs: r.inputs, caller: r.managerAgentId, workspaceId: r.workspaceId, ...(gate ? { gate } : {}) }));
}

export class PolicyGuard {
  constructor(readonly provider?: Capabilities, private policy?: Policy) { }
  resolve(project: string | null, playbook: {
    id: string;
    requiredCapability?: string;
  }, inputs: Record<string, unknown>, prior?: string) {
    const id = this.policy?.requiredCapability(project, playbook.id, structuredClone(inputs));
    const keys = [id, playbook.requiredCapability, prior].filter((x): x is string => x !== undefined);
    if (!keys.length)
      return;
    if (keys.some(x => x !== keys[0] || typeof x !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(x)))
      throw Error("Run capability policy conflict");
    return requireProvider(this.provider, keys[0]);
  }
  beforeAttempt(run: Run, step: string, agent: string, n: number) {
    if (!this.provider?.governs(run)) return;
    const a = run.steps[step]?.attempts.at(-1);
    if (!a || a.agentId !== agent || a.n !== n || a.capabilityReceipt !== undefined)
      throw Error("Invalid new attempt");
    const receipt = this.provider?.beforeAttempt?.(run, step, agent, n);
    if (receipt === undefined)
      return;
    if (typeof receipt !== "string" || !/^[a-f0-9]{64}$/.test(receipt) || !this.provider?.verifyAttempt)
      throw Error("Invalid capability receipt");
    a.capabilityReceipt = receipt;
    this.provider.verifyAttempt(run, step, agent, n, receipt);
  }
  async before(id: string, ctx: Boundary) {
    const p = requireProvider(this.provider, id);
    const sealed = JSON.stringify(ctx);
    if (typeof p.preflight !== "function" || typeof p.settle !== "function" || typeof p.current !== "function")
      throw Error("Run capability incomplete");
    const proof = await p.preflight(ctx);
    if (proof == null || proof === false || JSON.stringify(ctx) !== sealed ||
      await p.settle(ctx, proof) !== true || JSON.stringify(ctx) !== sealed || p.current(ctx) !== true ||
      this.resolve(ctx.projectId, ctx.playbook, ctx.inputs, id) !== p)
      throw Error("Run capability settlement unavailable");
  }
  check(r: Run) {
    const p = this.resolve(r.projectId, r.playbook, r.inputs, r.requiredCapability);
    if (p) {
      if (p.id !== r.requiredCapability || p.current(boundary(r)) !== true)
        throw Error("Run admission unavailable");
      for (const gate of r.gates)
        if (gate.status === "pending" && p.current(boundary(r, gate)) !== true)
          throw Error("Gate evidence unavailable");
    }
    admit(this.provider, r);
    for (const [step, state] of Object.entries(r.steps))
      for (const a of state.attempts) {
        if (a.capabilityReceipt !== undefined) {
          const verify = this.provider?.verifyAttempt;
          if (!verify)
            throw Error("Attempt verifier absent");
          verify(r, step, a.agentId, a.n, a.capabilityReceipt);
        }
      }
  }
  async gates(r: Run, prior?: Run) {
    if (prior && prior.requiredCapability !== r.requiredCapability)
      throw Error("Run requirement changed");
    if (!r.requiredCapability)
      return;
    for (const gate of r.gates)
      if (gate.status === "pending" && !prior?.gates.some(g => g.id === gate.id && g.status === "pending"))
        await this.before(r.requiredCapability, boundary(r, gate));
  }
}
