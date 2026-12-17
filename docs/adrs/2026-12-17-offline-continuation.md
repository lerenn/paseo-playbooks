# Reconcile a waiting consumer from durable evidence

## Status

Accepted

## Context

A paused run can still have a worker finishing a turn. A pending gate can
coexist with ready work, live permissions or an active sibling. Neither a
notification nor a saved decision proves that the workspace can be released
or that its consumer may execute.

## Decision

Keep a non-shipping model in `offline/continuation`. Read the existing graph
and require affirmative evidence for the entire workspace. Separate the
workflow decision, conditional reservation, verified binding and single-use
delivery claim. A notification only prompts reconciliation from current
records. One local SQLite transaction serializes each simulated change.

## Consequences

The model can exercise lost replies and process restarts without changing
runs, watches, providers or the plugin package. A real implementation would
require atomic host admission, retained state, continuous fencing, exact
session restoration and durable destination receipts across processes.
A local journal cannot supply those guarantees.
