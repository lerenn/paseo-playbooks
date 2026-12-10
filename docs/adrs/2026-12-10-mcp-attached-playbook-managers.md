# Attach Playbook Managers through MCP

## Status

Accepted

## Context

A detached Playbook Manager launches outside the caller's subagent tree. This makes its lifecycle and outcome harder to follow from the caller.

## Decision

`start_playbook` accepts `attachToCaller: true` to create a child manager in the caller's workspace or `managerAgentId` to reuse the caller or one of its direct subagents there. The existing workspace isolation and manager ownership checks still apply. `notifyOnCompletion: true` registers a run-scoped terminal-event subscription before kickoff.

## Consequences

The caller can follow the attached manager in its own tree or receive terminal events. An attached manager follows Paseo's parent archival rules. Existing callers retain the default launch behavior.
