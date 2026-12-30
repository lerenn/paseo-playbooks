# Reuse a step's agent on another host only when asked

## Status

Accepted

## Context

A local step goes on in its own idle session by default (`2026-12-10-reuse-agent-on-reentry.md`). On another host the plugin does not see
what happens to an agent between two attempts: a human may use it, the host may restart or archive it.

## Decision

- Without `role.reentry.reuse_agent`, a hosted step gets a new agent per attempt. `reuse_agent: true`, written on the step, reuses the
  previous attempt's agent, which then stays idle on its host until the run ends.
- Before each reuse the plugin reads the agent on its host again. All of this must hold: its last turn ended normally; same run, manager,
  host, `cwd` and agent settings as the previous attempt; the run and step labels are this step's; not archived, idle, no
  active turn, no pending permission, no background work; and no stop of it is still on its way.
- Otherwise a new agent starts and `step_reentry_fallback` says why. The same happens when the host refuses the prompt for the old session.
- When the connection drops while the prompt is sent, the attempt fails as for any prompt. The host may have it, so no second
  agent is created beside the first.
- The reused agent gets the full prompt, not the difference local steps get (`2026-12-14-step-reentry-prompt-deltas.md`): nothing here proves
  that its session still holds the earlier one. It is told that a new result is wanted.

## Consequences

- An agent that someone else prompts between the check and the plugin's message gets both messages.
- With `archive_agents: false` nothing changes: the agents are left alone, as locally.
