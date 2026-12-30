import { type Gate, isActive, type StepHost } from "../shared/types";
import { hostText } from "./host-text";
import { parseRemoteDecision } from "./remote-result";
import type { OwedPrompt } from "./remote-prompts";
import type { RunStore } from "./store";

/** How long a decider on another host may take before a human is asked. */
export const REMOTE_DECIDER_MS = 60 * 60_000;
/** Failed reads in a row, and time without a good one, after which its host counts as lost. */
const READ_FAILURES = 5;

type DeciderTurn = { kind: "running" } | { kind: "permission"; requests: Array<{ name?: unknown }> } | { kind: "ended"; turnEnd: "completed" | "failed" | "lost"; text: string | null };

export interface RemoteDecidersRuntime {
  store: RunStore;
  /** Whether the plugin is stopping: nothing is recorded any more. */
  stopping(): boolean;
  /** Waits for the agent's turn, for a minute at most. */
  read(host: StepHost, agentId: string): Promise<DeciderTurn>;
  /** Sends a prompt; false when it could not be sent. */
  send(host: StepHost, agentId: string, prompt: string): Promise<boolean>;
  /** The agent is idle and may never have got its question: looks, and sends it if so. Returns why the host refused it, or null; throws when it cannot be told. */
  settle(runId: string, gateId: string, host: StepHost, agentId: string, owed: OwedPrompt): Promise<string | null>;
  recordUsage(runId: string, gateId: string): Promise<void>;
  /** As `report_gate_decision`, with the same checks. Returns why the gate refused it, or null. */
  decide(runId: string, gateId: string, decision: { decision: string; comment: string }): Promise<string | null>;
  escalate(runId: string, gateId: string, reason: string): Promise<void>;
  /** The decider is no longer needed. */
  finish(runId: string, gateId: string, agentId: string): Promise<void>;
  /** The message that asks once more. */
  reminder(runId: string, gateId: string, problem: string): string;
  pause(): Promise<void>;
  giveUpMs: number;
  limitMs?: number | undefined;
}

/**
 * The role deciders of gates that run on another host (ADR 2026-12-29-remote-gate-deciders). Only a well-formed decision that the gate
 * accepts decides it; whatever else happens, a human does.
 */
export class RemoteDeciders {
  /** `runId/gateId`: a gate has one decider. */
  private readonly watched = new Set<string>();

  constructor(private readonly runtime: RemoteDecidersRuntime) {}

  /** The gate, while this decider can still decide it. */
  private open(runId: string, gateId: string, agentId: string): (Gate & { remoteDecider: NonNullable<Gate["remoteDecider"]> }) | null {
    const run = this.runtime.stopping() ? undefined : this.runtime.store.get(runId);
    const gate = run && isActive(run) ? run.gates.find((candidate) => candidate.id === gateId) : undefined;
    return gate?.status === "pending" && gate.escalated === null && gate.deciderAgentId === agentId && gate.remoteDecider ? { ...gate, remoteDecider: gate.remoteDecider } : null;
  }

  watch(runId: string, gateId: string, agentId: string): void {
    const key = `${runId}/${gateId}`;
    if (this.watched.has(key)) return;
    this.watched.add(key);
    void this.follow(runId, gateId, agentId)
      .catch((error: unknown) => `the plugin could not follow it: ${hostText(error instanceof Error ? error.message : String(error))}`)
      .then(async (reason) => {
        if (this.runtime.stopping()) return;
        if (reason && this.open(runId, gateId, agentId)) await this.runtime.escalate(runId, gateId, reason);
        await this.runtime.finish(runId, gateId, agentId);
      })
      .catch((error: unknown) => console.error(`[playbooks] could not close the decider of gate ${gateId} of ${runId}:`, error instanceof Error ? error.message : error))
      .finally(() => this.watched.delete(key));
  }

  /** Follows the decider until the gate is decided (null), or returns why a human must decide it. */
  private async follow(runId: string, gateId: string, agentId: string): Promise<string | null> {
    const { runtime } = this;
    let failures = 0;
    let reached = Date.now();
    let reminded = false;
    for (;;) {
      const gate = this.open(runId, gateId, agentId);
      if (!gate) return null;
      const { host, since } = gate.remoteDecider;
      const limit = runtime.limitMs ?? REMOTE_DECIDER_MS;
      let turn: DeciderTurn;
      try {
        turn = await runtime.read(host, agentId);
        const owed = this.open(runId, gateId, agentId)?.remoteDecider.owed;
        if (owed && turn.kind === "ended" && turn.turnEnd !== "lost") {
          const refused = await runtime.settle(runId, gateId, host, agentId, owed);
          if (refused) return refused;
          failures = 0;
          reached = Date.now();
          await runtime.pause();
          continue;
        }
        failures = 0;
        reached = Date.now();
      } catch (error) {
        failures += 1;
        if (failures >= READ_FAILURES && Date.now() - reached >= runtime.giveUpMs) return `lost contact with host "${host.serverId}": ${hostText(error instanceof Error ? error.message : String(error))}`;
        await runtime.pause();
        continue;
      }
      if (!this.open(runId, gateId, agentId)) return null;
      if (turn.kind === "permission") {
        return `its agent on host "${host.serverId}" asks for permission to use ${hostText(String(turn.requests[0]?.name ?? "a tool"), 100)}, which a decider on another host cannot get (give its tier a mode that does not ask)`;
      }
      if (turn.kind === "running") {
        // Only now: a decision given in time counts, even when the plugin reads it later.
        if (Date.now() - Date.parse(since) >= limit) return `its agent on host "${host.serverId}" gave no decision within ${Math.max(1, Math.round(limit / 60_000))} min`;
        await runtime.pause();
        continue;
      }
      await runtime.recordUsage(runId, gateId);
      if (turn.turnEnd === "lost") return `its agent is no longer there on host "${host.serverId}"`;
      if (turn.turnEnd === "failed") return `its agent's turn failed on host "${host.serverId}"`;
      const read = parseRemoteDecision(turn.text);
      // Its usage was read meanwhile: a gate that is closed or left to a human by now is not decided.
      if (!this.open(runId, gateId, agentId)) return null;
      const problem = read.ok ? await runtime.decide(runId, gateId, read.decision) : read.error;
      if (problem === null) return null;
      if (reminded || !(await runtime.send(host, agentId, runtime.reminder(runId, gateId, problem)))) return `its agent on host "${host.serverId}" ended without a usable decision: ${problem}`;
      reminded = true;
    }
  }
}
