# Retry Playbook step launches during sandbox handoff

## Status

Superseded by [provider-independent Workspace readiness](2026-12-22-workspace-execution-readiness.md).

## Context

A rolling sandbox controller update can temporarily refuse to open a step agent while an older controller drains a connection in that workspace. An automatic step launch previously treated that refusal as an ordinary start failure.

## Decision

When the Kubernetes Sandbox plugin's agent-open hook reports that the sandbox is reconnecting, retry automatic step launches with bounded backoff. Recognize this refusal only during agent creation, before recording an attempt or sending the step prompt. Keep the step ready and show the pending retry in its detail sheet.

## Consequences

The retry schedule covers the usual one-hour drain window. When the retry budget expires, Playbooks follows its existing start-failure path. The current schedule is in memory and restarts if the plugin restarts. Older Sandbox plugin releases that mask the handoff refusal continue through the existing start-failure path.
