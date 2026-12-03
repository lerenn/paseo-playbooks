/** How long the header button shows "Copied" after a successful copy. */
export const COPIED_MS = 1500;

/** The short form of an agent id shown next to the button: the first 7 characters. */
export function shortAgentId(agentId: string): string {
  return agentId.slice(0, 7);
}

/** What the Sidekick header's ID button copies: the full agent id, or nothing without an agent. */
export function idToCopy(agentId: string | null | undefined): string | null {
  const id = agentId?.trim();
  return id ? id : null;
}

export type CopyState = "idle" | "copied";
export type CopyEvent = "copied" | "reset" | "agent-changed";

/** The button's label state: "copied" after a copy until the timer (or another agent) resets it. */
export function nextCopyState(state: CopyState, event: CopyEvent): CopyState {
  if (event === "copied") return "copied";
  return "idle";
}
