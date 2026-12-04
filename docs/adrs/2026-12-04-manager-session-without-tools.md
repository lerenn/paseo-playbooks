# Reload a manager session that cannot call the plugin's tools, then replace the manager

Status: Accepted

## Context

A Playbook Manager drives its run through the plugin's tools (`get_run`, `complete_step`, `start_step`, ...). A
provider session keeps the MCP tool list it connected with, and the `agent.session_open` hook only records that
the plugin attached its tools, not that the provider kept all of them. In one incident an idle manager woken with
a reported step answered `tool complete_step is not enabled for server paseo` (and `get_run` was missing too): the
stale-session reload did not fire because that agent's generation record was already current, and a human had to
run `paseo agent reload` — which gave the session `complete_step` again. Until then every watchdog prompt and the
`step.waiting_manager_stuck` event were spent on a manager that could not act.

## Decision

- The manager's own timeline is the evidence: a failed `tool_call` entry whose text names one of
  `MANAGER_TOOL_NAMES` and says the tool is not enabled or not found (`missingManagerTool` in
  `server/manager-watch.ts`). An ordinary tool failure (`command not found`, a timeout) is not evidence.
- Before the watchdog prompts an idle manager it looks for that evidence (one timeline page). With it, it
  reloads the manager's session once per run (`agents.ref(id).reload()`, which restarts the provider process and
  re-reads the tool catalog), records `manager_session_reloaded` in the run history and
  `managerWatch.sessionReloadAt` in the run state, then sends the prompt as usual. A reload keeps the
  conversation and is not an attempt or a retry.
- When the evidence is still there after that reload, the run is handed to a new manager from the playbook's
  `manager:` tier: `manager_replaced` in the history, the takeover prompt plus the steps waiting for
  `complete_step`. The old manager is neither prompted again nor archived (Paseo archives an agent's children
  with it). At most one replacement per manager.
- No new setting and no new event type: the repair runs inside the watchdog (`manager.nudge.enabled`); its trail
  is the run history and the plugin log. A manager that merely ended its turn without acting keeps the prompts
  it had.

## Consequences

- A run whose manager lost the plugin's tools resumes by itself at the first prompt (default 3 minutes) instead
  of waiting for a human, and the same repair covers a provider that reattaches an older process under a
  current generation.
- One extra timeline read per manager before its first prompt of a run, and one more per run when the evidence is
  found; a reload restarts that manager's process once.
- A manager replaced this way is a new conversation: its context is the takeover prompt and the run state, not
  the previous manager's reasoning.
