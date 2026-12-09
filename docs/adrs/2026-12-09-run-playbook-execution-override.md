# Execution isolation override for playbook launches

## Status

Accepted

## Context

A playbook’s configured execution profile may be unavailable on the selected host. The launch dialog needs a way to select an available profile for one run.

## Decision

Offer an optional Execution isolation picker for new-workspace launches when the host publishes choices in the catalog described in [Execution for project managers](2026-12-08-project-manager-execution.md). Default to the playbook’s configuration. Resolve the selected choice on the server and overlay its metadata on the new workspace creation request. Keep the worktree source and let workspace creation hooks validate the selection.

## Consequences

The override belongs to the new workspace. Child launches that create their own workspaces continue to use their own configuration. Steps that share the parent workspace run in its execution environment. An expired selection fails before workspace creation.
