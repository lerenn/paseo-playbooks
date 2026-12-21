# Conversation ownership for runs and pipelines

## Status

Accepted

## Context

A new conversation needs to resume supervision without replaying work or replacing a release train.

## Decision

Serialize ownership changes with manager delivery, batch selection and the run store. A live manager requires explicit takeover. Generic adoption also requires the observed owner ID. A singleton start can claim its pipeline. Automatic handoffs only enqueue. Keep existing batches and assign new batches to the pipeline conversation when present.

## Consequences

The pipeline survives owner archival. A replacement reads current jobs, gates, batches and outstanding follow-ups. Only actionable job events prompt the manager.
