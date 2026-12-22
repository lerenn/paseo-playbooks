# Wait for sandbox readiness before starting a Playbooks step agent

## Status

Superseded by [provider-independent Workspace readiness](2026-12-22-workspace-execution-readiness.md).

## Context

A capped Stack launch can wait longer than the Codex initialization deadline. Starting a provider or probing its models through that workspace can leave a capacity waiter alive after the step fails.

## Decision

For an active step on a workspace explicitly routed to Kubernetes Sandbox, use the existing workspace terminal readiness probe before provider selection and agent creation. Keep each probe short and close its terminal. Use the existing deferred-step backoff while the sandbox is pending. Recheck that the original step is still ready before polling and after the probe. A canceled or paused run does not advance to provider startup.

## Consequences

The step keeps its existing run and identity throughout the wait. Only the normal step launch creates an agent once readiness is established. Local workspaces and ended-run after-tasks retain their existing launch path. Paseo core and the Codex deadline stay unchanged.
