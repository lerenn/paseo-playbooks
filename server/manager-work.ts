import type { PluginServerContext } from "@getpaseo/plugin/server";
import { needsReview } from "../shared/gates";
import { isTerminal, type Run } from "../shared/types";
import { readyForManager } from "./engine";
import type { RunStore } from "./store";

type Work = { agentId: string; state: "pending" | "needs_input" };
type Host = { setAgentWork?: (workId: string, work: Work | null) => void };

function managerWork(run: Run): Work | null {
  const agentId = run.managerAgentId;
  if (!agentId || run.archivedAt || isTerminal(run.status)) return null;
  if (run.gates.some(needsReview)) return { agentId, state: "needs_input" };
  if (run.pausedAt || run.held.length > 0 || readyForManager(run).length > 0) return null;
  const continuing = Object.values(run.steps).some((step) =>
    step.status === "running" || step.status === "queued" || step.status === "waiting" ||
    step.status === "ready" || (step.status === "pending" && step.waitUntil !== null)
  );
  return continuing ? { agentId, state: "pending" } : null;
}

/** The daemon owns the registrations for the lifetime of this plugin process. */
export function trackManagerWork(store: RunStore, host: Host | PluginServerContext): void {
  if (!("setAgentWork" in host) || !host.setAgentWork) return;
  const publish = host.setAgentWork.bind(host);
  const published = new Map<string, Work>();
  store.observeRuns((id, run) => {
    const next = run ? managerWork(run) : null;
    const previous = published.get(id);
    if (previous?.agentId === next?.agentId && previous?.state === next?.state) return;
    publish(id, next);
    if (next) published.set(id, next);
    else published.delete(id);
  });
}
