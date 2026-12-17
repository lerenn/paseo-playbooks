# Require current admission at each continuation boundary

## Status

Accepted

## Context

A restored writer can outlive eligibility for the action that requested it.
Storage can still confirm the binding after admission withholds a grant or
withdraws a previously eligible action. Snapshot flags can also be stale.

## Decision

In the offline continuation model, separately check storage and admission at
readiness, claim and dispatch. Require the exact committed receipt and fresh
membership of the original action under one barrier. Bind every response to
the current read, time and admission leadership term.

## Consequences

Without this optional host capability, the reservation stays held. A later
read can confirm the original binding. After a claim, only the original
delivery receipt can resolve uncertainty. This model adds no runtime hooks.
