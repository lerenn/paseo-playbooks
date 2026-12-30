# A gate's role decider may run on another host

## Status

Accepted

## Context

A role decider (`2026-11-07-gate-decider.md`) could not use a tier with a `host`: it answers through a tool of the plugin, which no agent
on another host has. Its answer replaces a human's, so a wrong reading is worse than for a step's report.

What makes a decider readonly on the plugin's own daemon was checked first. Its role must have `readonly: true`, and its prompt says
not to edit, commit or switch branches. That is all: the plugin takes a checkout snapshot for the attempts of readonly **steps** only,
and restricts neither the tools nor the mode of a decider.

## Decision

- A decider whose tier has a `host` runs there, in a workspace on the host's `cwd`. `isolation: { mode: worktree }` and singletons are
  refused at load time, as for steps, and a planning-only run leaves such a gate to a human.
- **Readonly means the same as locally: an instruction, not a guarantee.** The rule on the role and the text of the prompt are the same.
  Nothing detects a decider that edits files, here or there. A readonly step stays refused on a host, since it does lose a check.
- Its last message must end with one fenced `json` block, `{ "decision", "comment" }`. The decision must be a choice of the gate, letter
  for letter, or `escalate`, and the comment must not be empty. No block, more than one, text after it, or another value decides nothing: it
  is asked once more, then the gate goes to a human.
- The gate also goes to a human when the host cannot be reached or is lost for 5 minutes, the turn fails, the agent is gone, it asks for a
  tool permission, or it gave no decision within an hour. No other decider is started, here or there.
- A decision goes through the same function as `report_gate_decision`. It counts only while the run is active, the gate is pending and
  not left to a human, and this agent is still its decider.
- `gate.remoteDecider` (`{ host, since }`) is saved in the write that records the agent, so the run has version 2 by then
  (`2026-12-29-hosted-run-version.md`). After a restart the plugin waits for the same agent, or reads what it decided meanwhile.
- The agent is archived when the gate closes in any way, or the run is canceled or archived. Its tokens are counted on the gate, marked with the host.

## Consequences

- The decider sees the checkout on its host, not the run's. It is told so, and to fetch the branch it must judge.
- Whoever controls the host can decide its gates. Use a host you would let answer for you.
- A decider has to run in a mode that does not ask for permissions.
