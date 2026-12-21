# Explicit project targets

## Status

Accepted

## Context

A conversation can live outside the project that owns the workflow.

## Decision

Resolve projectId through the local Paseo project registry. Use the same verified origin branch as the project coordinator. Reject conflicting workspace and checkout targets and restrict project coordinators to their own project. Include the project in request identity.

## Consequences

Explicit targets need a verifiable default branch. The caller stays in its own workspace.
