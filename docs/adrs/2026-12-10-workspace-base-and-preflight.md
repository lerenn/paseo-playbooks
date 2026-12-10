# Configure workspace bases and report preflight outcomes

## Status

Accepted

## Context

A new run can inherit the caller's feature branch. Daemon-side workspace setup can reject that commit even when the run's inputs refer to the correct pull requests.

## Decision

Allow ordinary new-workspace launches to specify an origin branch with `workspace.base`. Resolve and fetch it before creating the workspace. Verified launches keep their pinned checkout and existing workspaces keep their current checkout.

Let `start_playbook` wait up to five seconds by default for a background launch to finish preflight and dispatch its manager. Callers can choose a budget up to ten seconds or return immediately. Pending results retain the launch ID and failures carry the recorded error.

## Consequences

Projects can give release playbooks a stable base. Existing playbooks can keep inheriting their source branch. Longer launches remain observable through `get_run`.
