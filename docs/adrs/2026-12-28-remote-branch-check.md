# Check the branch a remote step says it pushed

## Status

Accepted

Extends `2026-12-28-step-host.md`.

## Context

A remote step delivers its changes by pushing a branch. The agent only named it in its summary, and nothing checked it:
a step could succeed with its work left on the other machine.

## Decision

- The result block has a `branch`: the pushed branch, or `null` when nothing changed. Leaving it out, or giving an
  invalid branch name, is a problem like a missing output: asked for once more, then left to the manager. A `failure`
  needs no branch.
- The plugin looks for the branch with `git ls-remote --heads origin refs/heads/<branch>` in the run's local checkout.
  - **found**: the step completes.
  - **missing**: asked for once more, then left to the manager.
  - **unverified**: the check could not be made (no checkout or `origin`, authentication, network, timeout, or the host's
    checkout has another `origin`). The step completes, and the reason is in the history (`remote_branch_unverified`).
- Only the local checkout's own `origin` is contacted. The agent gives a name, never a URL. The name is checked with the
  repository's branch name rules and passed as a full ref, without a shell. Prompts are disabled and the read stops after
  30 seconds, and the ssh it started ends with it. Of an address only the host, or a plain `host/owner/name`, is stored: a
  password can stand in its user, path or query.
- The attempt stores `branch` and `branchCheck: { result, detail?, commit?, at }`, both optional. `get_run` returns them
  for the step.

## Consequences

- `found` means that a branch of that name exists on `origin`, not that this attempt pushed it or what it holds. The
  commit is stored for whoever needs to compare.
- A checkout that reaches the same repository through another address (an SSH alias) shows as unverified.
- The branch is not fetched or merged.
