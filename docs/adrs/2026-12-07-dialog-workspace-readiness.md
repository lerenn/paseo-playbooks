# Wait for workspace readiness before creating a dialog manager

## Status

Accepted

## Context

A workspace can be registered before its launch hooks finish. The dialog needs to acknowledge the workspace promptly and create the manager when commands can run in it.

## Decision

Use Paseo’s startup terminal for every new manager-led workspace launched from the dialog. Report workspace readiness in Playbooks. The workspace’s launch hooks handle its execution environment.

## Consequences

The dialog behaves consistently across execution environments. The kickoff receipt is still saved before dispatch, and failed readiness remains recoverable without replaying a kickoff.
