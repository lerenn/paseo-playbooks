# Wait for fan-out workspaces before manager dispatch

## Status

Accepted

## Context

A fan-out manager can fail during provider startup while its sandbox is still provisioning. The parent records the child as unable to start even though the workspace may soon become ready.

## Decision

Probe the reserved workspace through Paseo's terminal API before dispatching its manager. Retry a provisioning response in the same workspace and bound readiness checks to eight minutes. Drive sibling launches independently within the existing fan-out limit. Check that the original child is still starting before dispatch and preserve its run reservation.

## Consequences

The workspace row can show the existing Playbooks startup status while the child is preparing or after readiness fails. A plugin restart during preparation continues to use the fan-out's existing interrupted-launch behavior.
