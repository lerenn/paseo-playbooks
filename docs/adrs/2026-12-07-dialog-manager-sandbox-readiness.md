# Wait for the sandbox before creating a dialog manager

## Status

Superseded by [2026-12-07-dialog-workspace-readiness.md](2026-12-07-dialog-workspace-readiness.md)

## Context

A new sandboxed workspace can be registered before setup and provisioning finish. Creating the manager in the same Run Playbook RPC can leave a workspace with no manager when startup outlasts the RPC.

## Decision

After registering a sandboxed workspace, acknowledge the dialog with a preparing result. Continue within the existing launch reservation and use the startup terminal through Paseo’s normal launch hooks. Create the manager and save its kickoff receipt only after the terminal confirms readiness. Publish progress on the workspace so it remains visible after the dialog closes.

## Consequences

The dialog closes while the workspace prepares. A failed readiness check leaves the workspace available for explicit recovery without dispatching a prompt. An unconfirmed manager kickoff retains the existing no-replay recovery rules. Local dialog launches and other launch paths keep their synchronous response.
