# Dismiss terminal launch reservations

## Status

Accepted

## Context

A launch can fail before saving a run. Its reservation records what happened, while the
overview can accumulate failures that no longer need attention.

## Decision

Offer Dismiss on terminal launch reservations. Store the dismissal with the launch job
and keep the job available by run ID and request ID. A saved launch whose dispatched
manager is explicitly archived and has no saved run becomes a failed launch. A missing
manager snapshot or an interrupted dispatch leaves the launch available for investigation.

## Consequences

Dismissal survives reload and leaves agents and workspaces intact. Launch failures retain
their diagnostics after dismissal.
