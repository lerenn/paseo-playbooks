# Check Workspace readiness for KubePools routes

## Status

Superseded by [provider-independent Workspace readiness](2026-12-22-workspace-execution-readiness.md).

## Context

KubePools now writes `pool` in `kubernetes-sandbox.execution`. Checking only for `profile` allowed a step to reach provider startup before its Workspace was ready. The hook messages for transient failures also changed.

## Decision

Probe the saved Workspace before starting an active step with a Pool route. Require valid `connectionId` and `pool` identifiers and a boolean `privileged` flag. Keep probing older Workspaces with `profile` and an optional privilege flag. Reject malformed or mixed routes before launch. Pass metadata through unchanged so KubePools can enforce the actual Gateway and Pool grants.

## Consequences

Local and unspecified execution keep their existing behavior. The same bounded retries apply to known transient messages from either plugin version. A configuration or grant failure stops the launch without consuming a step attempt.
