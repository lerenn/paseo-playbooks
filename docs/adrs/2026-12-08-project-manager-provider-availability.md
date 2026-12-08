# Project Playbooks Manager provider availability

## Status

Accepted

## Context

A host can list a provider as present while the daemon cannot use it (disabled, unavailable, or unable to expose its model catalog). The Project Playbooks Manager still preferred the built-in Claude target in that case, so a host without Claude failed with `Provider 'claude' is disabled` even when another provider was available. Ordered tiers had the same hole: a disabled provider at the front of the chain was tried before an usable fallback. The subagent default was also fixed to Claude, even when the manager itself had fallen back to another provider.

## Decision

When no provider, model or tier is configured, foreground and background Project Playbooks Managers use the same target selection: prefer the built-in Claude model only when its provider is usable and exposes that model; otherwise use the default selectable model of the first available usable provider.

A configured Project Playbooks Manager or subagent chain treats a provider whose model catalog cannot be read as unusable and skips that target before quota and usage-limit selection. Explicit single-provider configuration is not rewritten; it still fails when that provider cannot be used.

Unless `project_manager.subagents` sets a target, subagents use `claude` / `claude-sonnet-5-5` when the manager itself runs on Claude, and the manager's selected provider and model otherwise. This supersedes the fixed subagent default in `2026-11-11-project_manager-runtime.md` and extends the availability rule of `2026-12-04-project-playbooks-manager-config.md`.

## Consequences

A Project Playbooks Manager can start on a host whose only usable provider is not Claude, without repository-specific configuration. Users who want a preferred order still write an ordered tier; provider availability, quota exhaustion and usage thresholds use that same chain. Reading model catalogs adds a small number of daemon calls when a manager or replacement is created. Provider-specific modes and thinking settings remain the user's responsibility when a chain crosses providers.
