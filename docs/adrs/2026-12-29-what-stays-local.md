# What a host is still refused for, and what Paseo would need

## Status

Accepted

## Context

After steps, fallback, agent reuse and gate deciders, four things still do not work with a `host`. Each was checked against the API a plugin
gets for a connected host (`paseo.hosts.client(serverId)`, SDK 0.17.4). A feature that only seems to work is worse here than a refusal: these
are the guards that keep an agent's mistake from spreading. All four are refused when the playbook loads.

The API of a host has agents, workspaces, projects, providers, terminals and configuration. It has no call that reads a file, asks git
for a status or a commit, or runs a command and returns its exit code. The daemon has some of them (`getCheckoutStatus`,
`getCheckoutDiff`, `readFile`, `checkoutRefresh` in the low-level client), but `PaseoApi` does not expose them to a plugin. A terminal takes keystrokes and gives back a screen: it does not
say when a command ended, and the user's shell, prompt and pager are part of the output. Nothing below is built on one.

## Decision

### Remote worktrees (`isolation: { mode: worktree }`)

Creating one is possible: `workspaces.create({ source: { kind: "worktree", ... } })`. Keeping the promise of the setting is not. The run's
steps share one worktree; it starts from a fresh, verified base; the shared checkout is compared before and after; and
the worktree is removed only when its uncommitted files and unpushed commits are accounted for. The host only tells, at its own pace, whether a
workspace is dirty and how far it is ahead, not of what.

Missing in `PaseoApi`: git on a host (the current commit, a list of changed files, a fetch, the unpushed commits of a branch), and removing a worktree under a condition
(only if it is still at this commit and clean).

A smaller feature would be reliable: a worktree of its own for each hosted step, created there and left to the user. It has other
semantics than `isolation`, so it needs its own setting. It is not built.

### Readonly roles

A readonly step is checked by comparing the commit, the index and the content of changed files before and after. A boolean that says "dirty"
misses an edit in a checkout that was dirty before, and a commit that was made and pushed. A readonly step that edits would pass as clean.

Missing in `PaseoApi`: a fingerprint of a checkout, computed by its host and read on demand. `getCheckoutStatus` and `getCheckoutDiff` would be a start
if they were exposed and covered untracked files and the index.

A gate's decider is no exception to this rule: it never had that check, on any machine (`2026-12-29-remote-gate-deciders.md`).

### Singletons

The batches of a singleton share one workspace, which the plugin brings to a fresh commit of its branch between two batches, and its roles must
be readonly. Both need the above. The plugin's order of batches binds only its own runs, not someone else on the host.

Missing: the two calls above, and a lease on a workspace that its host enforces.

### Managers (Playbook Managers and Project Playbooks Managers)

A manager works through the tools of the plugin. Tools are given to an agent when its session opens (`agent.open.before`), by the
plugins of the daemon it runs on. On another host this plugin is absent, or is another installation with another store. A step has one thing to
say, once, which a block of text can carry. A manager reads state, decides and is told of refusals, many times a turn; a protocol
made of text would have no answers within the turn and no proof of who asks.

Missing: tools of a plugin offered to a session on a connected host, with calls routed back and the caller's identity vouched for by that host.
Waking a manager there is less of a problem: `agents.subscribe` reports its state while the connection lasts.

## Consequences

- A playbook that needs one of these keeps those steps local. Its other steps may still run on a host, except under `isolation: { mode: worktree }`.
- When Paseo gets one of these calls, the matching refusal in `server/loader.ts` is the place to start.
