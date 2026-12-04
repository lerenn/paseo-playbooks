import type { Gate, ManagerNudge, Run } from "../shared/types";
import { gateHolder } from "./overseer";

/**
 * The manager watchdog's rules (the runtime applies them once per event scan, no timer of its own).
 *
 * A reported step waits for its manager: when `afterMs` passed since the report and the manager is free to act, the plugin
 * prompts it; the next prompt comes after twice as long, then four times, ..., capped at `maxIntervalMs`.
 */

/** How often the watchdog looks at the runs (the manager's state costs one API read each). */
export const MANAGER_WATCH_CHECK_MS = 30_000;
/** A scan older than this is abandoned and a new one starts: a daemon call of it never returned (see `watchEvents`). */
export const SCAN_STALE_MS = 5 * 60_000;
/** Prompts without progress after which `step.waiting_manager_stuck` is emitted. */
export const STUCK_AFTER_NUDGES = 2;

/** The wait before prompt number `sent + 1` (0-based `sent` = prompts so far): after, 2x, 4x, ..., capped. */
export function nudgeInterval(policy: ManagerNudge, sent: number): number {
  return Math.min(policy.afterMs * 2 ** Math.min(sent, 30), policy.maxIntervalMs);
}

/** Whether the next prompt is due: `since` is the report (no prompt yet) or the last prompt. */
export function nudgeDue(policy: ManagerNudge, sent: number, since: number, now: number): boolean {
  return now >= since + nudgeInterval(policy, sent);
}

/**
 * Whether an open gate of the run is held by someone other than the manager: a human (an escalated gate included) or a role
 * decider. The manager is then waiting on them, and a prompt cannot help.
 */
export function blockedOnGate(run: Run): Gate | null {
  return run.gates.find((gate) => gate.status === "pending" && (gateHolder(gate).by !== "manager" || gate.escalated !== null)) ?? null;
}

/** A failed tool call that ended because the tool is not in the session's catalog. */
const UNAVAILABLE_TOOL = /not enabled|not found|unknown tool|no such tool|is not available|tool .* is (missing|unavailable)/i;

/** The text a failed tool call left behind: its error, its output, and the command or tool it named. */
function failedCallText(item: Record<string, unknown>): string {
  const detail = item.detail && typeof item.detail === "object" ? (item.detail as Record<string, unknown>) : {};
  return [item.error, item.output, item.command, detail.error, detail.output, detail.command, detail.text]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join("\n");
}

/**
 * The plugin tool a manager's session could not call, from its timeline (`null` without such a call).
 *
 * A provider session keeps the MCP tool list it connected with. When the plugin's tools change under it (a
 * plugin update, a provider that reattached an older process) its calls end in "not enabled" / "not found",
 * and no prompt can make it complete a step: the session has to be reopened. Its own timeline is the
 * evidence, so a stale catalog is told apart from a manager that merely ended its turn.
 */
export function missingManagerTool(entries: ReadonlyArray<{ item?: Record<string, unknown> }>, toolNames: readonly string[]): string | null {
  // Longest first, so a name that contains a shorter one wins.
  const names = [...toolNames].sort((a, b) => b.length - a.length);
  for (const { item } of [...entries].reverse()) {
    if (!item || item.type !== "tool_call" || item.status === "completed") continue;
    const text = failedCallText(item);
    if (!text || !UNAVAILABLE_TOOL.test(text)) continue;
    // `_` and `.` separate names too: providers expose them as mcp_paseo_complete_step or paseo.complete_step.
    const tool = names.find((name) => new RegExp(`(^|[^A-Za-z0-9])${name}($|[^A-Za-z0-9])`).test(text));
    if (tool) return tool;
  }
  return null;
}
