# Limit an existing pinned run to planning

## Status

Accepted

## Context

Some PR workflows automatically check for an existing PR before the plan
review. Others automatically start implementation when review succeeds.
Pausing a run also stops planning, and approving a plan says nothing about
permission to execute it.

## Decision

The current manager can explicitly reduce a pinned run's authority once,
at a quiescent investigation. Bind the receipt to the owner, run, origin
revision, inputs and expanded definition. Check the sequence and history
inside the attempt queue. Exclude agent creation during activation since
it precedes the queue. Refuse uncertain history or an earlier delivery.
A prior check is admissible only with a recorded non-adoption result.

Use a separate readiness calculation for this topology. A new plan with
no PR evidence may go directly to its read-only reviewer. Leave the
adoption script pending. Never manufacture a successful check or follow
the delivery graph. Preserve questions, loop limits, delays and review
feedback. Hold on existing PRs, ambiguity, final approval or rejection.
Return the reason to the manager and keep run outputs unset.

Recheck the restriction at dispatch, during recovery and before committing
mutations. Require agreement between the typed policy and its history
receipt. Exclude unreadable snapshots from scheduling before state repair.

## Consequences

The restriction survives retries, cancellation and restart. Only the
original investigation can be restarted, in place. A restart cannot
refresh the pin, adopt the run or authorize delivery. Automatic and
manual after-tasks are unavailable. A held run stays active until stopped.

This is a scheduler boundary within one daemon. It relies on the trusted
pinned roles, the existing read-only checkout guard and intact local
storage. It cannot revoke external permissions of an agent, protect against
a snapshot rollback or make older plugin versions enforce the restriction.
