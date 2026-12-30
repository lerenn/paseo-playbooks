# Count what a step agent on another host spends, apart from the local quota

## Status

Accepted

## Context

The usage of an agent is recorded when its turn ends on the plugin's own daemon, and quota pacing watches that daemon's provider
windows. A step agent on another host raised no such event, so its tokens were counted nowhere, while its step was held when the
local quota was full although it spends another account's quota, or at least one read elsewhere.

## Decision

- When the turn of a remote agent ended, its usage is read on its host (15 seconds at most) and goes to the attempt, the usage log
  (`usage/*.jsonl`) and the per-agent ledger. The rows carry `host`, which local rows do not have. Amounts that are no positive
  number are dropped. A host that does not say what was spent changes nothing for the step.
- Analytics count these tokens in every breakdown. The model row is a separate one, `claude/claude-opus-5-5 on srv_gpu`.
- Quota pacing does not see hosted steps: they are not held by the local windows, reserve nothing, are left out of the demand of a
  run, and teach nothing to the cost history or the quota per run.
- The limits of running steps and playbooks count them: they bound the work of the plugin, whatever the host.
- When the local quota holds a run, its ready hosted steps start anyway, also when a held local step is listed before them.

## Consequences

- Two hosts logged in to the same account share a quota that the plugin sees on its own daemon only. Hosted steps then spend it
  without being paced.
- A turn that ends while the plugin is away is read as one with the next: `turns` can be too low, the tokens are not.
- The usage of a remote agent's subagents is counted only as far as its provider includes it in the agent's own.
