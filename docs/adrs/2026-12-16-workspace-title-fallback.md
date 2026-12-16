# Skip flags when naming new workspaces

## Status

Accepted. Supersedes only the default headline rule in [workspace title templates](2026-11-23-workspace-title-template.md).

## Context

A defaulted flag declared before a ticket can give every workspace the same title, such as `Open PR: false`.

## Decision

Keep the caller's name and a complete template ahead of the default. For the default headline,
try `request`, then `ticket`, then other inputs in declaration order. Skip blanks, booleans and
the strings `true` and `false` regardless of case. Keep numbers, including zero. If no headline
qualifies, use the playbook title alone.

## Consequences

Authors can still display a flag with an explicit template. Only new workspace names change.
Existing workspaces, branch names, resolved inputs and run execution stay the same.
