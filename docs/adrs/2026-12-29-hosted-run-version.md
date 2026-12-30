# A run with a hosted step has version 2

## Status

Accepted

## Context

A plugin older than `host` drops the field when it reads a run. It then asks its own daemon for the remote agent, finds
nothing, marks the attempt lost and starts the step again locally, next to the agent that still works on the other host.
Going back to an older version, for any reason, must not do that.

## Decision

- A run whose steps (or their deciders), gates or attempts name a host is saved with `version: 2`. All others keep `version: 1`
  and the exact fields they had.
- Older plugins accept `version: 1` only. They log `skipping unreadable run file` and leave the file alone.
- The store looks for a host when the run is created, before any attempt, when it is loaded, and when it gets another definition. The write
  that saves an attempt or a decider on a host sets it too. Other writes search nothing. It is never taken back, since an old
  attempt still names its host. A run saved without it loads as before and gets it at its next write.
- The store keeps the ids of these runs. Looking for the host of an agent reads them only, so nothing is searched when no run has a host.

A new required field would not work: older schemas drop what they do not know.

## Consequences

Checked with `67e188a` and `310ad7f` on a store written by this version: the files of hosted runs keep the same bytes, a local run
loads in `67e188a`, no workspace is archived, no agent is created, and the runs go on once the new version is back. (`310ad7f`
refuses every run written since `managerMode: caller`, with or without a host.)

While the older version runs:

- It does not know that the run exists. Its workspace counts as free, and a fan-out or parent step waiting for it sees it as missing.
- It drops the script copies (`refresh_scripts`) and the worktree of any run it cannot read. A hosted run has neither: worktree isolation
  is refused with a `host`, and `refresh_scripts` needs a worktree. For the same reason a host that only a role names, with every step
  local, does not change the version: such a run may have a worktree. Should a hosted run have lost its copies all the same,
  its next script step fails and says to refresh them; it does not run the script of the workspace instead.
- A run whose gate decider gets its host only from its role keeps `version: 1` until that decider is started there. An older version that
  reads it before then starts the decider on its own daemon.
- Nobody watches the remote agent. Its result is read when the new version is back.
