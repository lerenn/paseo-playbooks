# Conversation managers across workspaces

## Status

Accepted

## Context

A conversation can coordinate several independent runs. Creating one manager per launch loses that context.

## Decision

Supersedes the default in 2026-11-12-manager-mode.md. Resolve managerMode before manager.mode, defaults.manager.lifecycle and finally caller. A run with a caller keeps its agent ID independently of the execution workspace. A launch without a caller uses a dedicated agent. Keep always_on as the legacy spelling for dedicated. Preserve none and the explicit attachment tools.

Inline blocks share the graph. Separate fan-out runs inherit their parent's agent by default. Persist ownership through deferred startup. Target notifications and commands by run ID.

## Consequences

Require an explicit run ID for ambiguous commands. A conversation can outlive all its runs. Agents in another workspace communicate through the run inbox and do not parent local workers.
