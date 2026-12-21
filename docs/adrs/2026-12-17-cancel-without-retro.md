# Let a caller skip the automatic retrospective during cancellation

Status: Accepted

## Context

An automatic task can start as soon as the cancellation snapshot is visible.
A second cancellation would stop all running after-tasks and cannot undo a write.

## Decision

Keep the default in [the cancellation ADR](2026-11-25-after-task-on-canceled.md).
For an explicit request, compare the observed history sequence and validate the
saved automatic `retro` task and its expanded `retro` playbook inside the serialized
mutation. Mark it canceled with no start time and log `after_skipped` before
launching other tasks. Require a persisted snapshot before applying effects.

The same snapshot retains pending interruptions and archival until cleanup.
A restart waits for cleanup. If the process stops first, reconciliation replays
the saved stops before resuming workers, even for an inactive run. Each child
stop is bound to the observed history so a later restart supersedes it. No retrospective
launch is part of that receipt. The panel binds both choices to the revision
shown at confirmation and sends one request per click sequence.

The existing tool accepts `skipAutomaticRetro: true`, an explicit run ID and
`expectedSeq` from `get_run`. The panel uses a separate RPC so older daemons
cannot strip the option and perform ordinary cancellation. Both use the same
engine path. Tool availability and panel access stay unchanged.

## Consequences

The snapshot records the actor (agent ID or panel with the supplied host label),
reason, target, time and outcome. The label identifies the panel, not a verified
human identity. Recovery and older readers understand the existing canceled state.
A restart resets after-tasks and changes the sequence. Stale requests fail, even
if the run is waiting at the same gate again. Manual tasks remain available.
