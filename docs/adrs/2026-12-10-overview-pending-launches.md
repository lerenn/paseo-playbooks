# Show launch reservations in the Runs overview

## Status

Accepted

## Context

A manager can wait for permission before it writes a run record. The Runs overview only read stored runs, leaving that launch invisible.

## Decision

The overview RPC includes pending launches from the runtime alongside stored runs. Pending rows link to the manager when available and show whether Paseo reports a permission request. The stored run takes over as soon as it exists.

## Consequences

The overview can show a launch before its workspace is created. Launch rows use the existing overview refresh and remain distinct from stored run summaries.
