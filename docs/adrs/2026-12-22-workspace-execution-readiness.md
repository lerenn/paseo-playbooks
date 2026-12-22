# Verify Workspace execution through Paseo

## Status

Accepted. Supersedes the December 9 handoff retry, December 14 step readiness and December 22 route-specific readiness decisions. Refines the [fan-out readiness decision](2026-12-09-fanout-workspace-readiness.md).

## Context

A Workspace can be registered while setup or execution is still pending. Metadata belongs to the plugin that supplied it. Changes to that plugin's schema or wording should have no effect on dispatch.

## Decision

Use Paseo's setup state and a unique command marker in the actual Workspace. Fail on blocked or failed setup. Without a terminal API, ordinary work can proceed after native setup, while a pinned checkout still requires positive proof. Pass through other plugins' metadata without interpreting it.

Only a pending setup or a clean marker wait can defer an active step. Bound each check and the retry budget. Close probe terminals, including late arrivals. Keep the same reservation and recheck cancellation before dispatch.

## Consequences

Local Workspaces with terminals also run a short probe. The SDK has no typed transient launch refusal that guarantees no side effects. A terminal or agent error therefore follows the existing failure path. Inspect uncertain outcomes before retrying. A future host contract could explicitly distinguish safe pre-dispatch waits.
