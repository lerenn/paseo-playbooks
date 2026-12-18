# Check prerequisites for bounded fan-out children

## Status

Accepted

## Context

Fan-out children cannot enter the standalone deferred-launch queue. Rejecting every playbook with preflight checks also prevents eligible children from starting.

## Decision

For bounded admission only, a child with one operator-installed check and a matching start claim can start after that check returns ready. Execute it before creating the workspace even when its arguments are empty. Require the original parent attempt, assigned key and child inputs throughout startup. Preserve the pinned definition on the run.

## Consequences

Blocked, waiting, absent or failing checks do not start a child. A non-start is recorded for reconciliation. The admission pass owns waiting on changing evidence. Standalone launches continue to defer, including explicit dependencies. Other fan-outs retain their original restrictions.
