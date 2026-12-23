# Recovering an archived follow-up

## Status
Accepted

## Context
An archived failed manager leaves a saved follow-up invisible in the default run list. The job still has a durable launch and cannot admit a second one.

## Decision
Expose the archive flag on saved follow-up launch records. When one archived failed run owns the settlement, include its IDs and restart guidance in the launch refusal. Keep the existing settlement and launch guards.

## Consequences
Operators can recover the same run in another workspace after checking for successors and receipts. Recovery retains completed work and gate history. Ambiguous settlements require inspection.
