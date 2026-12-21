# Check an empty pool before closing it

## Status

Accepted

## Context

An ordered backlog can contain only blocked work at startup. Starting with an empty list would immediately end the pool before its refill playbook could check that backlog.

## Decision

Opt into a first pass for an empty list with `fanout.pool.refill.initial: true`. Count it against the refill budget. Keep the existing lost-pass recovery, timeout and idle polling rules.

## Consequences

A successful empty pass closes the pool unless it reports a wait. Existing playbooks retain immediate completion for empty lists.
