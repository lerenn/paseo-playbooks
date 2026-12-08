# Durable workspace launches from start_playbook

## Status

Accepted

## Context

An agent tool can time out before a new workspace finishes setup. The caller needs a stable launch ID, and an ambiguous manager dispatch must never be replayed automatically.

## Decision

For ordinary manager-led new-workspace launches, persist the exact workspace request and run reservation before acknowledging the tool call. Use an idempotent workspace-create key. Report progress through get_run and the existing workspace startup indicator. On plugin restart, resume work that has not dispatched a manager. Persist the dispatch boundary before calling Paseo and require explicit recovery for an ambiguous manager dispatch. Bind a supplied request_id to the durable launch and check its argument fingerprint.

## Consequences

The initial result can have a null workspaceId. Callers follow its runId with get_run. Existing in-place, attached follow-up and managerless launches keep their synchronous contracts.
