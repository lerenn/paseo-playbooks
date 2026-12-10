# Reuse agent sessions by default

## Status

Accepted

## Context

Review loops and retries can revisit the same step. Keeping its conversation lets the agent continue from its prior decisions. This supersedes [opt-in reuse on direct re-entry](2026-12-10-reuse-agent-on-reentry.md).

## Decision

An agent step tries to reuse its latest session for each subsequent attempt within the same run. Set `role.reentry: { reuse_agent: false }` for a fresh agent every time. The runtime starts fresh when the prior session cannot safely resume or the execution context has changed. Each attempt keeps its own record. An attempt that resumes a session requires its own report token to reject stale reports from earlier turns.

## Consequences

The loader applies the default when it builds new playbook definitions. Existing runs retain their saved definitions and report contract. Reuse-enabled steps retain their eligible sessions until replacement or flow completion under the existing archiving rules.
