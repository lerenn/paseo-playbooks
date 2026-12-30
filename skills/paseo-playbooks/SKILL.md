---
name: paseo-playbooks
description: Write or change paseo-playbooks playbooks and roles (.paseo/plugins/playbooks/). Use when asked to create, edit, review or debug a playbook, a role, playbook inputs/outputs, gates or loops for the Paseo Playbooks plugin.
---

# Writing paseo-playbooks playbooks

The paseo-playbooks Paseo plugin lets a **Playbook Manager** agent run a playbook: each
step runs as a subagent, the plugin enforces the graph, and humans approve gates in the
Playbooks panel. You write the playbooks; the plugin validates them.

**Always finish by calling the `validate_playbooks` tool and fixing every error it reports.**
It uses the same checks as the Playbooks panel. Its result is compact (`results[]`: `id`, `valid`, `errors`, and, when the file parses, `title`, `hidden`,
`inputs` (names), `steps` (ids), `after` (task ids), plus `source`, and `ref` or `note` when present); pass `view: "full"` for every playbook in detail (large: add `playbookId`) or
`playbookId` for one. `list_playbooks` takes the same two options.

## Layout

Everything lives in the repository, under `.paseo/plugins/playbooks/`. The older `.paseo/playbooks/` is the
legacy location: it is still read, as part of the default repository, but move its files to the new folder:

```text
.paseo/plugins/playbooks/
├── defaults/
│   ├── main.yaml              # optional: repo-wide agent defaults
│   └── manager.md             # optional: repo-wide instructions for every run's manager
├── pr.yaml                    # a playbook; its id is the file name ("pr")
├── release.yaml
├── roles/
│   └── reviewer/
│       ├── role.yaml          # title, readonly, agent
│       └── instructions.md    # the role's system prompt (required, non-empty)
├── project_manager/                  # optional: this project's Project Playbooks Manager (see "The Project Playbooks Manager")
│   ├── project_manager.yaml          # project_playbooks_manager: { provider, model, mode, thinking, watch }
│   └── instructions.md        # repo-specific instructions added to its built-in rules
└── scripts/
    └── wait-pr-merged.sh      # optional: executables for script steps
```

- Every top-level `*.yaml` or `*.yml` file is a playbook. Shared settings live in folders, so no file
  name is reserved.
- Each of the two folders is self-contained: a playbook uses the `roles/` and
  `defaults/` (and `scripts/`) of its own folder. The same playbook id in both folders is an error.
- **Profiles**: `profiles/<name>/` in `.paseo/plugins/playbooks/` is an extra opt-in repository with this
  same layout (playbook files, `roles/`, `defaults/`, `scripts/`); no other format. The folder itself is the
  `default` repository, on unless the user turns it off for a project. The user turns profiles on per project (Profiles tab of the Playbooks screen, or the panel's dropdown; off by default, applies to all workspaces of the project).
  A profile's playbook is `<profile>:<id>` (`louis:deploy`) and resolves roles and sub-playbooks only inside
  its profile. A bare id shared by two repositories is ambiguous: use `default:deploy` or `louis:deploy`.
- Ids (playbooks, roles, steps, inputs, outputs) use lowercase letters, digits, `-` and `_`,
  and start with a letter.
- A playbook refers to a role by its directory name. Roles are shared by playbooks.

## Project Playbooks Manager

Use the Playbooks dropdown to open a project's coordinator. On first use, Paseo creates a foreground
workspace and starts the manager with the Project Playbooks Manager coordinator prompt. The manager watches the project's
runs and asks subagents to propose playbook changes in pull requests.

Use the optional `project_manager/project_manager.yaml` and `project_manager/instructions.md` files to configure the manager
and append repository instructions. Use `project_playbooks_manager:` in new YAML. Existing `project_manager:`
blocks work with the same options. Projects without configuration use the built-in defaults. With no configured provider, model or tier,
the manager prefers the built-in Claude default when usable; otherwise it uses the default selectable model of an available provider, in foreground
and background workspaces alike.

A Project Playbooks Manager may also live in `profiles/<id>/project_manager/`. Only active profiles participate; the first
alphabetically wins, ahead of the top-level folder, with warnings for ignored folders. Use
`project_playbooks_manager: { tier: worker, subagents: { tier: worker } }` to resolve targets from the containing
repository/profile's `defaults/main.yaml`. Multi-entry tiers cannot have inline agent overrides.
Profile `agent_rules` apply to the Project Playbooks Manager and its subagent briefs. The Project Playbooks Manager skips targets whose provider the daemon cannot use
(disabled or unavailable), targets at the configured provider usage threshold and, on quota failure, moves through its tier followed by
`providers.fallback`, preserving its saved ledger and archiving the old agent first. Exhaustion is
remembered for `providers.exhausted_for` until plugin reload. Restarts and compaction replacements
use the same selection. When every target is exhausted, the failed agent remains visible without
an automatic retry. Subagent fallback is instructed through the Project Playbooks Manager's prompt; the plugin does
not automatically replace those subagents.

```yaml
# project_manager/project_manager.yaml (all fields optional)
project_playbooks_manager:
  model: claude-opus-5-5        # provider, model, mode, thinking: as an agent block
  watch: [gate.escalated, run.failed, run.manager_lost, step.waiting_manager_stuck, manager.question_pending, run.held, run.released]   # event types or globs, for this project's runs
  subagents: { provider: claude, model: claude-sonnet-5-5, mode: acceptEdits, archive_workspace: true, archive_after: 10m }   # what it creates for jobs (default claude / claude-sonnet-5-5 on Claude, otherwise the manager's target; mode defaults to its own); archive_* : the hidden workspace of a finished subagent is archived after the grace period (default true / 10m)
  session: { compact_above_tokens: 300000, hard_limit_tokens: 450000 }   # compact its conversation (same agent) past the first; replace it by a new agent only when compaction fails or it stays above the second (defaults 300000 and 1.5x; restart_above_tokens is the old name of the first)
  runs: { max_concurrent: 5, confirm_bulk: true }   # rules for the runs it starts; max_concurrent unset means unlimited, confirm_bulk defaults to false
```

`project_manager.subagents.archive_workspace` / `archive_after`: a subagent the Project Playbooks Manager created in its own new hidden worktree
workspace is archived, with that workspace, `archive_after` (default 10m, at most 24h) after the Project Playbooks Manager was told it finished,
only if the workspace is not the project's root checkout, a run's or the Project Playbooks Manager's own workspace, holds no other agent,
nothing runs, and there are no uncommitted changes (unpushed commits do not keep it) (otherwise it is kept and the reason logged; the
pending archives survive a restart). The Project Playbooks Manager creates that workspace with `create_workspace` (isolation worktree,
background true) and never calls `create_agent` without a `workspaceId`.

`project_manager.runs` is enforced by its prompt only, not by the plugin. Its prompt also forbids it to edit files or run
commands itself: it sends subagents for that work. `project_manager/instructions.md` holds the repository's rules for it;
they add to its built-in rules and never replace them. `validate_playbooks` reports errors in both files.

## defaults/main.yaml

```yaml
tiers:                 # named agent settings, referenced by `agent: { tier: <name> }`
  cheap:               # a list is a chain: when claude is out of tokens, the step moves to the next entry
    - { provider: claude, model: claude-haiku-5-5 }
    - { provider: codex, model: gpt-5-mini }
  worker: { provider: claude, model: claude-opus-5-5 }
  advisor: { provider: claude, model: claude-opus-5-5, thinking: high }
agent:                 # defaults for every step
  tier: worker
  mode: bypassPermissions
manager:               # settings of the manager agent when Start creates a new one
  mode: default
  compact: { above_tokens: 150000 }  # when to /compact the manager: never | on_step | on_gate_decided | { above_tokens: N } (default shown)
  nudge: { enabled: true, after: 3m, max_interval: 30m }  # prompt an idle manager that leaves a reported step waiting (defaults shown; a playbook's manager.nudge wins)
  # lifecycle: caller   # repo-wide default of a playbook's `manager: { mode }`: caller (default) | dedicated | none (here `mode` is the manager agent's permission mode)
providers:             # provider failover
  exhausted_for: 1h    # an exhausted provider/model is skipped this long, then tried again (default 1h)
  on_exhausted: fail   # when every provider of a role is out of tokens: fail (to the manager, default) | wait (restart by itself)
  # max_wait: 12h      # with wait: give up and fail to the manager after this long (default: no limit)
  fallback: [codex/gpt-5.5, claude/claude-opus-5-5]  # provider/model targets every step falls back to, after its own tier (default none)
  usage: { check: true, threshold: 100 }  # skip a target whose provider's reported usage window is at/over threshold % (defaults shown; check: false disables)
timeout: 1h            # default step timeout (optional)
manager_recovery: { retry: true }  # a quota-blocked manager is recovered by itself once its provider has headroom (default retry: true); opt-in fallback: { provider: codex, model: gpt-5-mini } re-assigns it (also allowed in a playbook, and in config.yaml)
slow_warning: { runs: 10, factor: 2 }  # warn when a step takes more than factor x the mean of its last `runs` completed runs (defaults shown; also allowed in a playbook)
agent_rules: ["Prefer simple, separate shell commands."]  # house rules added to the prompt of every agent of the folder (a playbook can add its own `agent_rules:`; at most 20 rules of 500 characters; see "Agent rules")
gates: { on_behalf: allow }  # allow (default) | deny: whether an agent outside the runs may answer a human gate with resume_gate, with the human's own answer
permissions: { on_request: authorize }  # authorize (default) | escalate | deny: what the plugin does when an agent of a run raises a tool permission request (see "Permission requests"; also allowed in a playbook). `remote: { on_request }` is for steps on another host
role:                  # defaults for agent steps, in the shape of a step's `role:` block
  silence: 30m         # remind a step agent after this long without activity (default 30m; off to disable)
  archive_agents: true # archive step agents once the run no longer needs them (default true)
workspace:             # what happens to the workspace a run created with newWorkspace
  base: origin/main     # optional origin branch for ordinary new workspaces
  archive: on_end      # never (default) | on_end: archive it when the run completes or is canceled
  keep_failed: true    # keep it when the run failed or lost its manager (default true)
  archive_with_run: true   # archiving a run also archives the workspace it created, when safe: no uncommitted changes (default true)
  title: "Ship {ticket}"   # title of that workspace, {input} filled from the run's inputs, {input|pr} turns PR URLs into owner/repo#n (fallback after an unfilled template uses the playbook title plus request, ticket or first nonblank, non-boolean input)
  metadata: { "example.options": { color: blue } }   # passed as `metadata` when the run creates its workspace (new workspace, fan-out child, scheduled start); read by other plugins; string keys, JSON values, no templates, <= 20 keys and 4 KB; the defaults file's keys are merged under the playbook's
  archive_after: 6h        # archive the workspace of a completed/canceled run this long after it ended; never = off (default 6h)
auto_archive:          # archive a finished run and its manager, restartable with restart_run (off by default)
  enabled: true        # default false
  after: 30m           # grace period after the run ended (default 30m); an open gate, an open hand-off job or a busy manager keeps it
  keep_failed_workspace: 24h  # a failed run that can be restarted keeps its workspace this long after the failure (default 24h); its agents still go after `after`
reload_stale_sessions: true  # after a plugin update, reload idle agents still holding the old plugin's tools (default true; false disables)
isolation: none        # none (default) | worktree | { mode: worktree, submodules: none | all | [paths], base: <branch> }: see "Isolated runs"
```

Agent settings (`provider`, `model`, `mode`, `thinking`) merge field by field. Precedence:
step > role > playbook > `defaults/main.yaml` > the manager's own provider and model.
Any mode is allowed; an unset mode uses the provider's default.

To use a model chosen by an earlier step, wire its outputs as step inputs and use a
`role.route` block. The plugin checks the resolved provider, model and optional thinking and mode
when the step starts. Set `require_mode: true` to require a valid mode on the selected target.
An explicit `start_step` override takes precedence and can include its own `mode`.

```yaml
inputs: [provider, model, mode]
role: { name: implementer, route: { provider: "{{ inputs.provider }}", model: "{{ inputs.model }}", mode: "{{ inputs.mode }}", require_mode: true } }
```

A tier is a block of `provider`, `model`, `mode` and `thinking` (all optional) defined once under `tiers:`.
Any `agent` block (in `defaults/main.yaml`, its `manager`, a playbook, a role's `role.yaml`, a step's
`role: { agent }`, a role decider's `decider: { agent }`) may name one: `agent: { tier: cheap }`. The tier's
fields come first, the block's own fields override them, and the layers then merge as above (a field a
layer leaves unset still comes from a lower layer). An unknown tier is an error. Switching provider is
one edit of the tiers.

A tier can also say where its agents run: `host: { serverId, cwd }` names another connected Paseo host (`serverId` from
`list_hosts`) and the absolute path of a checkout there. A step's `role.route` takes the same block, which wins over the tier's:

```yaml
# defaults/main.yaml
tiers:
  gpu: { provider: claude, model: claude-opus-5-5, mode: bypassPermissions, host: { serverId: srv_gpu, cwd: /home/me/repo } }
```

`role: { name: implementer, agent: { tier: gpu } }` then runs on that host. What changes for such a step:

- Its agent has none of the plugin's tools. It ends its last message with a fenced `json` block (`outcome`, `summary`, `branch`, `outputs`), which
  the plugin records as its report. If the block is missing or refused, the plugin asks once more, then wakes the manager: read the
  conversation with `read_agent_conversation` and call `complete_step`.
- Its changes come back through git only: it is told to commit, push a branch and name it (`branch`, or `null` when nothing changed).
  The plugin looks for that branch on the `origin` of the run's own checkout. Missing: it asks once more, then wakes the manager. Not
  checkable (no `origin`, no access, another repository): the step goes on. `get_run` gives `branch` and
  `branchCheck: { result: found | missing | unverified, detail?, commit? }`; `unverified` means nobody saw the branch, so check it before
  relying on it. The plugin does not fetch it. Declare an output for the branch when a later step needs it.
- A host that is not connected, or stops answering for 5 minutes, fails the attempt with a message naming it (the step's `retries` apply). The step
  never runs on the local daemon instead. "cannot be reached" is about the connection; "could not start an agent" is the host refusing.
- After a restart of the plugin's daemon the plugin does nothing until its first local event: an agent turn on that daemon, a playbook
  tool call, or the panel being opened. Until then a remote step that has finished still shows `running`. Open the panel to wake it,
  above all for a run with no manager.
- Its tool permission requests, and those of its own subagents there, follow `permissions.remote`, not the local policy, and are answered on its host. Unless you write
  `permissions: { remote: { on_request: authorize } }`, a human decides each one in a gate (or it is denied, when the local policy is
  `deny`), so an unattended run needs that setting or a `mode` that does not ask. A gate whose host cannot be reached stays open. One whose request is too long to be shown whole can only be denied; it is allowed on its host, in the agent's conversation. An agent of this daemon that an agent there started gets the stricter of the local policy and `permissions.remote`. An attempt that raises more than 50 requests for a human fails. Questions and plans are answered by a human in the agent's conversation on its host.
- An agent left there by a stop of the plugin, which no attempt knows, is archived when the step starts again or the run is recovered
  (`remote_agent_orphan` in the history).
- The panel opens its conversation on its host, when the app is connected to that host.
- It may run at the same time as an editing step on another host, or as a local one. If its `serverId` is the plugin's own daemon, the
  two do not run together: the second waits, and the plugin starts it by itself once the first has ended.
- A model override (`start_step`, `nudge_step`, `restart_run`) keeps the host. Another tier brings its own host, or none.
- Its tier may list several targets when all of them name the same `host` (`serverId` and `cwd`). Out of tokens, or over the usage
  threshold as that host reports it, the attempt goes on with the next one **on that host**, never elsewhere. `on_exhausted: wait` works, a minute at least.
  Marks are kept per host in `run.hostExhausted`. `providers.fallback` does not apply: it lists what the plugin's own daemon has.
- Each attempt gets a new agent, unless the step says `reentry: { reuse_agent: true }`. The previous attempt's conversation then goes on
  when its host still shows that agent as this step's, idle and with the same settings; else a fresh agent starts and the history says why.
- Its tokens are counted, marked with its host. The local quota neither holds the step nor counts what it spends; the limits of
  running steps and playbooks (`rate_limits`) still count it.

Refused when the playbook loads: a `host` in an inline `agent` block or in `providers.fallback`; a tier whose targets do not all name the same host; and a
step with a `host` in a playbook with `isolation: { mode: worktree }` or a singleton, with a `readonly` role, after a plan review, or with
`pacing: { on_hold: fallback }`. A manager and a Project Playbooks Manager cannot use such a tier.

A gate's role decider can (not with worktree isolation or in a singleton). It decides with one fenced `json` block (`decision`, `comment`) at the
end of its message. Anything unclear is asked once more, then goes to a human, as does a gate whose host is lost, whose decider
asks for a permission (give its tier a `mode` that does not ask), or that got no decision within an hour. It judges the checkout on its host, not the
run's. As for a local decider, `readonly` is an instruction in its prompt: the plugin does not check that it edits nothing.

A tier may also be a list of targets (`provider`, `model`, `mode`, `thinking` each): the first is the
primary, the rest are fallbacks. When a step agent's turn fails because its provider is out of tokens
(quota, rate or usage limit, no credits), the plugin restarts the same attempt on the next entry with
the same brief, without using a `retry`, records the exhausted `provider/model` in `run.exhausted` (`{ target, at }`) for
`providers.exhausted_for` (default `1h`; later agents skip it until then, after which it is tried again;
very short values re-probe a failing provider). The failover is recorded in the step's history. When every entry is exhausted the failure goes
to the manager as usual, unless `providers.on_exhausted: wait`: the step then stays running with
`attempt.waiting { since, until }`, no retry is used, and the plugin restarts the attempt at `until` (the
earliest end of `exhausted_for`; it waits again if the provider is still out) until `providers.max_wait`
(default: no limit) is spent. Do not nudge or complete a waiting step. A multi-entry tier cannot be combined with inline `provider`, `model`, `mode`
or `thinking` on the same `agent` block: define another tier. On `manager` the first available entry is used at creation; a quota exit can replace the manager during an active run without replaying steps.

Provider usage: before a step agent, gate decider or manager starts, the plugin reads the usage the
daemon reports (`paseo usage`; host-wide, not per run, cached about 45 s, never forced to refresh) and skips every
target of the tier, in order, whose provider has a usage window at or above `providers.usage.threshold` (default
`100`), starting on the first target not skipped, untested. A window whose id names a model
(`weekly_model_fable`) only counts for a target whose model id contains that name; other windows are
provider-wide. A provider whose usage is missing, `unavailable`, in error, without windows, or unreadable is
treated as usable, and the failure-based fail-over above stays the safety net (usage only improves the order).
A skip is logged as `provider_usage_skip` (percentage and reset time) and reported by `start_step` and the
fail-over notice. If every target is skipped the step starts on the primary and, on its first quota failure, fails
over, waits (`on_exhausted: wait`, until the earliest reset time the provider windows give, else `exhausted_for`)
or fails as above. `providers: { usage: { check: false } }` turns it off. Because usage is per host, a new run
also skips a full provider from the start, while `run.exhausted` (failures) stays per run.

`providers.fallback` (a list of `provider/model` strings or `{ provider, model, mode?, thinking? }` targets) is appended to every step agent's and manager's chain, after its
tier's own entries (duplicates skipped), so a role with a single model still moves on when it runs out.
A fallback can supply its own `mode` or `thinking`. An omitted setting carries over only on the same provider. Out of tokens is detected
on a failed turn (its error text) and on a turn that ends on the provider's short notice as its last
message (Claude Code's "You've hit your weekly limit · resets …"); the patterns are in `server/quota.ts`.

A quota-stuck manager can be recovered with `recover_manager` (`runId`, `expectedManagerId`,
`reason`, optional `model: provider/model`; system RPC: `runs.recover_manager`). This replaces only the manager of an active run:
steps, attempts, reports, outputs, jobs, open gates and their deciders, pinned definition and
scripts stay intact. It checks the expected manager, its idle state and latest quota notice;
it refuses paused/ended/archived runs and pending agent questions/permissions. Ordinary
human-held gates stay held: do not decide them to make recovery possible. The old manager
is never archived because its children must survive. Concurrent/repeated calls with the same
expected manager create one replacement; a mismatched owner is refused.

Manager quota exits (`completed` with a short provider notice, or `failed` with a quota error)
use the same path automatically. Selection uses the pinned manager tier then `providers.fallback`,
skipping exhausted and usage-blocked targets. `model` can select only an available target in
that chain; there is no thinking override or tier upgrade. The result reports `target` and
`thinking` (null means provider default, not a known effort level). API prices do not predict
subscription quota consumption. Configure a lower-cost target in the existing tier if wanted;
recovery does not rewrite profile mappings. With no target available the manager stays durably
blocked, preserving its inbox. While it has pending work (inbox, recovery prompt or a ready step) the plugin
retries by itself (`manager_recovery.retry`, default true; every 15 s timer tick, per-run backoff 30 s doubling
to 10 min, shared usage cache): a retry succeeds only once a target has headroom in the provider's usage
reading (or its `providers.exhausted_for` ended), then writes a `manager_recovered` history entry and emits
`run.manager_recovered` (`retargeted: true` when it used `manager_recovery.fallback`). The opt-in
`manager_recovery: { fallback: { provider, model } }` (defaults, playbook or config.yaml) adds that provider/model after
the manager's own chain, also for a manual `recover_manager { model }`. Nothing to do by hand in the common case; you
may still call `recover_manager` yourself. The takeover brief and pending inbox are durable until sent,
and event subscriptions and their queued notices transfer to the replacement. Startup repairs
only committed handoffs; already-stuck managers need an explicit recovery after inspection.

The manager can pick a model for one attempt: `start_step`, `nudge_step` and `restart_run` take
`model: provider/model` (checked against the provider's models, as `list_models` shows them) and
`thinking`. On `nudge_step` a new agent on that model takes over the same attempt (no retry used; the
old agent is archived): the way to unstick a step whose provider is out with no fallback left.
`get_run` shows each step's `model` (compact) and, per attempt, the agents and models it ran on with
why (`chain`, `model`, `failover`, `resumed`) in view `full`.

## Manager instructions

The Playbook Manager has no role: its protocol is fixed. A repository adds to it with
`defaults/manager.md` (every run, non-empty), and a playbook with `manager: { prompt: | … }`.
The manager gets them after its protocol, as a list: the repository's first, then the
playbook's, then each sub-playbook's (steps and after-tasks, any depth, each playbook once):

```text
Instructions for this run (they add to the rules above, never replace them):
- repository: <defaults/manager.md>
- pr: <pr.yaml's manager.prompt>
- release: <release.yaml's manager.prompt>
```

They arrive in `start_playbook`'s result, or in the kickoff when the panel hands a run to a
manager. A batch's manager gets the repository's, the singleton's and its own stage's
sub-playbooks'. Use them for how to run the playbook (what to check before accepting a step,
what to tell the human), not for the steps' work: that goes in roles and step prompts.

## roles/<id>/role.yaml and instructions.md

```yaml
title: Reviewer
readonly: true         # must not edit files; enforced by a git check after each step
agent: { thinking: high }
```

`instructions.md` is the role's system prompt: what the role does and returns. The plugin
appends the step protocol (allowed outcomes, required outputs, `report_step_result`, and
waiting inside the turn with a bounded foreground poll, never on a Monitor, background
command or timer).

A `readonly` role may still run commands (tests, linters) but must leave tracked files,
the index and HEAD unchanged; build output in ignored files is fine. The git reads of the guard are
retried (3 tries, 200 ms then 600 ms apart, 30 s each); if the checkout still cannot be read at the end
of the step, the attempt fails as an infrastructure error (`infra_unreadable_checkout`, detail "the
checkout could not be read"), not as a violation, and the step is retried without using one of its
`retries` (3 times per step at most). If the starting snapshot cannot be read, the step runs with the
guard not armed and the run history says so (`guard_not_armed`).

## A playbook

```yaml
title: Pull request
description: Investigate, implement, open a PR and babysit it until it is green.
agent: { model: claude-opus-5-5 }          # optional playbook-wide settings
concurrency: 1                             # optional: max active runs (or held blocks) in the project
manager: { prompt: Check the PR exists before accepting implement., compact: on_step, mode: caller }  # optional: prompt is added to the manager's instructions; compact overrides the default; mode: none = no manager agent, the plugin drives the run (see "Runs with no manager")
workspace: { archive: on_end }             # optional: overrides defaults/main.yaml's workspace block
permissions: { on_request: escalate }      # optional: overrides defaults/main.yaml's permissions block (authorize | escalate | deny)
isolation: { mode: worktree, submodules: none }  # optional: each run works in its own git worktree (see "Isolated runs"); the string form `isolation: worktree` also works
hidden: false                              # optional: true moves it to the panel's collapsed "Hidden playbooks" section (for one meant as a sub-playbook or after-task; also left out of the Run Playbook form; it can still be started from the panel section or by start_playbook)
groups:                                    # optional, presentation only: neighbouring steps the Runs panel folds into one column (see "Step groups")
  - { id: build, title: Build and check, steps: [implement, review] }

inputs:                                    # the Start form; the manager fills them from chat
  request: { type: string, required: true, description: What to change }
  base_branch: { type: string, default: main }

outputs:                                   # the run's result
  pr_url: { type: string }                 # no value: auto-matched from a step output named pr_url
  pr_number: { type: number, value: "{{ steps.implement.outputs.pr_number }}" }

steps:
  - id: investigate
    role: { name: investigator, prompt: "Request: {{ inputs.request }}" }
    inputs: [request]                      # list form: every name auto-matched
    outputs:
      plan: { type: string }

  - id: implement
    role:
      name: implementer
      prompt: |
        Request: {{ inputs.request }}
        Plan: {{ inputs.plan }}
    needs: [investigate]
    inputs: [request, plan, base_branch]
    outputs:
      pr_url: { type: string }
      pr_number: { type: number }
      branch: { type: string }
    retries: 1
    timeout: 1h

  - id: review
    role: { name: reviewer, prompt: "Review {{ inputs.pr_url }}" }
    needs: [implement]
    inputs: [pr_url]
    outputs: { findings: { type: string } }

  - id: babysit
    role: { name: babysitter }
    needs: [review]
    inputs:                                # map form: explicit source, or ~ for auto
      pr_url: ~
      review: "{{ steps.review.outputs.findings }}"
    outcomes: [ready, changes_requested]
    on:
      changes_requested: { goto: implement, max_loops: 3 }
```

### Steps

| Field | Meaning |
| --- | --- |
| `id` | Unique; `end`, `fail` and `outputs` are reserved. |
| `title` | Full name, shown in the step's details and on its graph node. Default: the id, capitalised (`investigate` → Investigate). On a playbook step it names the block's frame. |
| `description` | Optional text for people (at most 2000 characters, plain text), shown at the top of the step's details sheet and returned by `get_run` and `list_playbooks` (`view: full`), so anyone can see why the step exists and how it works. Never added to an agent's prompt or brief. Works on every step kind and after-task: `description: Waits until the blocking PRs are merged, so the release does not ship half a change.` |
| `short_title` | Name in the Playbooks screen's step columns. Default: `title`. Not on playbook steps (their own steps are the columns). |
| `needs` | Steps that must complete first. No `needs` = starts with the run. Steps ready together run in parallel. File order does not matter. |
| `role` / `gate` / `playbook` / `script` / `handoff` / `branch` / `fanout` | Exactly one, as a block: an agent step, a human gate, a sub-playbook, a script the plugin runs itself, a hand-off to a singleton playbook, a branch, or a fan-out of one run per list item (see "Step kinds", "List values and fan-out steps" and "Singleton playbooks and hand-off steps" below). |
| `when` | Run the step only for some values of the run's inputs: `{ env: prd }` or `{ env: [stg, prd] }`, or on the step's own loop count, `{ loop: ">=2" }`; otherwise it is skipped (see Conditional steps). |
| `queue` | A singleton's stages only: `{ mode: fifo }` (default, one job per batch) or `{ mode: merge }` (every waiting job per batch), `max_requeues: N` (how often an outcome may requeue one job here, see Requeue by outcome; unset = no cap), and `admit`. |
| `settle` | Role or script steps: `{ output: <name> }`, a string output holding YAML per job id (`{ outputs: {...}, outcome?, reason?, blocker? }`), with `effects: { <outcome>: continue | requeue }` saying what an outcome does to the job (unlisted: it ends the job); see Requeue by outcome. When the step completes on a batch of a singleton pipeline, the plugin settles those jobs itself, as `settle_job` would; `complete_step` refuses entries that do not apply. Has no effect outside a batch. |
| `inputs` | List of names (auto-matched) or map of name → source (`"{{ playbook.inputs.x }}"`, `"{{ steps.<id>.outputs.y }}"`) or `~`. |
| `outputs` | Typed values the step must return with any outcome except the implicit `failure`. All are required then. On `failure` every output is optional: those given are kept when well typed, missing or mistyped ones are dropped, so the real error is not hidden (a template reading a missing one still errors when evaluated). |
| `outcomes` | Default `[success, failure]`. See "Outcomes" below. |
| `on` | Per outcome: `complete`, `end`, `{ end: <playbook outcome> }`, `fail`, `{ goto: <earlier step>, max_loops: N, delay: 2m }` (`delay` optional: the target starts only that long after the outcome; see Loops), or `{ ask: "<text>", goto: <step>, max_loops: N, choices: {...} }` (agent steps; a choice may `goto` a step or end the step with an `outcome` and `outputs`; see Loops). |
| `retries` | Extra attempts after `failure`. |
| `timeout` | `30m`, `2h`…, or a template of the step's inputs (`"{{ inputs.release_timeout }}"`), rendered when each attempt starts; an empty value falls back to the default timeout, a value that is not a duration fails the start (or the run's start, when it only depends on the run's inputs). Expiry counts as a failure. The agent is reminded shortly before. If its work turns out done, `nudge_step` it: its next report replaces the timeout failure. |

### Step kinds

Each kind is a block under its keyword; an option that only one kind uses goes in its block.
A plain string (`role: reviewer`) is refused, and so is a kind's option written on the step
(`prompt:` beside `role:`): the error says what to write instead. Unknown keys in a block are
refused.

```yaml
- id: review
  role: { name: reviewer, prompt: "Review {{ inputs.pr_url }}", silence: 1h, archive_agents: false, agent: { thinking: high }, completion: { auto: [success] } }
- id: approve
  gate: { question: Ship it?, choices: { ship: ~, hold: { comment: required } } }
- id: wait_ci
  script: { run: wait-ci.sh, poll: 30s }
- id: release
  playbook: { name: release }
```

Write a block in flow style when it fits on one line, and in block style when a value spans
several lines:

```yaml
- id: implement
  role:
    name: implementer
    prompt: |
      Request: {{ inputs.request }}
```

| Block field | Meaning |
| --- | --- |
| `role.name` | Required: the role (a directory of `roles/`). |
| `role.prompt` | Template; may use only `{{ inputs.<name> }}`, `{{ run.id }}`, `{{ worktree }}` (the run's worktree, else the workspace), `{{ run.jobs }}` (a singleton batch's open jobs, as YAML), `{{ attempt }}` (retries), `{{ loop }}` (times a `goto` sent the run back through this step: 0 on the first pass). |
| `role.silence` | After this long without agent activity (default `30m`, or `off`), the plugin asks the agent once to report or say what it is waiting for, and tells the manager. |
| `role.archive_agents` | Archive agents as the step leaves them behind (default `true`). A step with re-entry enabled keeps its latest session until the run or after-task ends or a fresh agent replaces it. `false` keeps sessions for debugging. |
| `role.reentry` | `{ reuse_agent: false }` starts a fresh agent on every attempt. By default, subsequent attempts reuse the step's own idle session within the run. The attempt receives current inputs, the step's latest saved outputs, and the new feedback when available. If reuse is unsafe or unavailable, a fresh agent receives the same context and the run records the fallback. Example `role: { name: implementer, reentry: { reuse_agent: false } }`. |
| `role.completion.auto` | List of the step's outcomes the plugin applies itself when the agent reports them (`completion: { auto: [success, merged] }`), as `complete_step` would, then starts the agent and script steps that become ready. The manager is not woken (its inbox gets a line) and must not call `complete_step` for them. Any other outcome, every failure and every `ask` outcome (refused in the list) stays reported and wakes the manager. So does an outcome whose application would end the run, open a gate (a gate step, a loop limit) or make a gate, hand-off or fan-out step ready, and any step of a batch. |
| `manage.auto_start` | On an agent step (or `manage:` in `defaults/main.yaml`): `false` keeps the step `ready` when it becomes ready, so the Playbook Manager starts it with `start_step` and a brief (and is woken to do so). Default `true`: the plugin starts every ready agent step by itself, with the rendered prompt and inputs and an empty brief. Use `false` for a step that needs the manager's judgment or a brief (for example one that depends on a human's answer in chat). Refused on a script, gate, hand-off or fan-out step. |
| `manage.notify` | On any step except a gate (or in `defaults`): `true` wakes the manager when the step completes normally, with the outcome and what is ready next. Default `false`: a step that completes normally and whose next step starts by itself does not wake the manager (the run log and the panel show it). Failures, gates, reports needing a decision, stalls, a step waiting for a brief and the end of the run always wake it. |
| `role.route.host` | `{ serverId, cwd }`: run the step's agent on another connected Paseo host (see the tier's `host` above). |
| `role.agent` | Step-level agent settings, or `{ tier: <name> }` (a tier of `defaults/main.yaml`) with fields that override it. |
| `gate.question` | Required: the message shown on the gate. |
| `gate.decider` | Who decides the gate besides a human in the panel: `{ by: human \| manager \| role, role: <id> }` (default `{ by: human }`). See "Who decides a gate". |
| `gate.choices` | The buttons, in order. Each key is an outcome, with `label`, `comment: none \| optional \| required` and `color: primary \| neutral \| success \| warning \| danger` (theme colours; default primary for the first, neutral for the others). A `label` may use the same templates as `gate.question` (`{{ playbook.inputs.<name> }}`, `{{ steps.<id>.outputs.<name> }}`), rendered when the gate opens; if a reference is unset or empty the declared text is kept. Without `choices`, the default Reject is `danger`. |
| `script.run` | Required: an executable of `scripts/` (see "Script steps"). |
| `script.poll` | Rerun the script this often (`30s`, `1m`) while it exits with 75. |
| `script.interpreter` | Windows only: the program that runs the script, given its path (`bash`, `python`). Default by extension: `.sh` and extensionless files through Git for Windows' bash, `.ps1` PowerShell, `.cmd`/`.bat` cmd.exe, `.exe` directly. Ignored elsewhere. |
| `script.where` | `daemon` (default) or `workspace`: where the script and its polls run. Scripts run **on the daemon** today, even when agents and terminals run elsewhere. `workspace` asks for the run's execution environment and accepts only a script of the run's worktree or workspace (not the refreshed copy, not a global folder); Paseo has no way yet to run it there, so it still runs on the daemon and the check's output says so once per attempt. Also `queue.admit.where`. |
| `script.wake_on` | Needs `poll`. A list of `{ types: [<event type or glob>…], filter: { <payload field>: <value> } }`: a matching bus event (the types of `subscribe_events`; `filter` matches payload fields by equality) runs a check at once instead of waiting for the poll, which stays as the safety net. See "Script steps". |
| `script.wait` | Needs `poll`. `{ kind: dependency }` marks the step as a wait for other PRs or runs: while the script exits `75` ("not yet") the step and its run show as **waiting** (teal) with the blockers named, not as running; it counts as not running for the step limit and is never "slow". Each "not yet" check prints one `blocked_on: pr:<ref>` or `blocked_on: run:<id>` line per blocker (`blocked_on: pr:67`, `blocked_on: run:run_6b4d20`; no whitespace in the ref); a run listed there ending triggers a check at once. A check that prints none (or the first one, before any is known) is not a wait. |
| `queue.admit` | On a singleton's stage, inside `queue:`: `{ script: admit_x.sh, poll: 10m, wake_on: [...] }` (`poll` required, `wake_on` as for scripts). The plugin runs the script on the stage's waiting jobs and it says which may join. See "Admission on a stage's queue". |
| `playbook.name` | Required: a playbook of the same folder (see "Sub-playbooks"). |

`outputs`, `outcomes` and `timeout` stay on the step (agent and script steps share them).

A gate's outcomes are the keys of its `choices` (default: `approved` with label Approve, and
`rejected` with label Reject and an optional comment). The panel shows
one full-width button per choice with where it leads (→ End, → End Release inside a block,
→ Implement, → Fail run). A choice with `comment: optional` or `required` opens a text box with Send; the comment goes
to the manager and, on a `goto`, to the target step as feedback.

Feedback for a loop (a `goto` back to an earlier step) travels in the `summary` of the manager's
`complete_step` call (or the gate comment), never in `outputs`: `outputs` only accepts the outputs the step
declares (`unknown output "fix" (declared: ...)` otherwise). `request_gate` also needs its own `summary`.

### Outcomes

One rule for agent steps and gates:

- The first outcome (a gate's first choice) completes the step by default.
- `failure` (agent steps only) retries while `retries` remain, then fails the run.
- **Every other outcome needs an `on` entry**, or validation fails:
  ``step "x": outcome "abort" needs an `on` entry (complete, end, fail, goto or ask)``.
- Exception: a gate without `choices` keeps the default Approve / Reject, and `rejected`
  fails the run without an `on` entry. A gate that declares `choices` (even `approved` /
  `rejected`) must give every choice but the first an `on` entry.

`end` ends the playbook it is written in: the run at top level, the block when the
playbook is nested as a sub-playbook, the task inside an after-task. `{ end: <outcome> }`
does the same, and also says how the playbook ended, for its parent (one of the playbook's
`outcomes`; see Sub-playbooks). `fail` always fails the whole run (inside an after-task, the
task only).

### Script steps

A step with `script: { run: <file> }` runs an executable from the folder's `scripts/`, with no
agent and no manager: the plugin starts it as soon as it is ready and completes it from the
result. Use it for deterministic work, above all **waiting** (a PR merged, a deploy
finished, a lane clear), so that no agent spends turns polling:

```yaml
steps:
  - id: wait_dev_lane
    script: { run: wait-dev-lane-clear.sh, poll: 1m }   # check every minute while it says "not yet"
    timeout: 2h                 # then fail (retries apply)
    inputs: [services]
    outputs: { lane_head: {} }
  - id: dev_release
    needs: [wait_dev_lane]
    role: { name: env_releaser }
```

The script contract:

- **The file:** a plain name in `scripts/` (no path), executable (`chmod +x`). Its
  shebang picks the language: `#!/usr/bin/env bash`, `#!/usr/bin/env python3`… It runs in the
  run's worktree, with the daemon's environment. If the file is not in the workspace when the step starts (a checkout
  behind origin), the step fails at once with `script file not found: <path> (workspace <dir>, head <sha>)`, not a
  bare ENOENT. A run started with `newWorkspace` begins in a workspace fast-forwarded to `origin/<branch>`, so
  files that exist on origin are there.
- **Inputs** come as environment variables, never in a command line:
  `PLAYBOOK_INPUT_<NAME>` (upper case; `services` → `PLAYBOOK_INPUT_SERVICES`), plus
  `PLAYBOOK_RUN_ID`, `PLAYBOOK_STEP_ID`, `PLAYBOOK_ATTEMPT`, `PLAYBOOK_CHECK` (1, 2, … within
  the attempt), `PLAYBOOK_WORKSPACE` and, after a `goto`, `PLAYBOOK_FEEDBACK`.
- **Exit code:** `0` = done; `75` = not yet, run me again after `script.poll` (without `poll`, 75 is a
  failure); anything else = `failure`.
- **Result:** on success, the last line of stdout may be a JSON object
  `{"outcome": "...", "summary": "...", "outputs": {...}}`, each key optional. `outcome`
  defaults to the first outcome, so a script can branch (`outcomes: [merged, closed]` with
  `on.closed`). Outputs are checked against `outputs` like an agent's report; a wrong one fails
  the attempt. On failure, `summary` (or the last stderr line) says why. `failure` is always an
  outcome of a script step, declared or not: a non-zero exit is retried per `retries`, then follows
  `on.failure` or fails the run, and the manager is woken only after the retries are used up.
- **Progress:** the same final stdout JSON line can include
  `"progress":{"done":3,"total":8,"label":"Deploying"}`, also on exit `75` with `script.poll`.
  `done` and `total` must be finite numbers (`done >= 0`, `total > 0`); `done` is capped at `total`.
  Optional `label` must be a string, cut to 80 UTF-16 code units. Invalid progress is ignored, not a
  failure. Each finished check replaces the attempt's last valid value; absent/invalid progress keeps
  it, including on completion and across daemon restarts. Poll reports do not commit outputs or
  outcomes. The overview shows active scripts' bars and counts; graph and sheet keep the last bar
  with its percentage. Plain text stays plain text. Put blocker lines before the final JSON line;
  keep that line inside the last 4000 stdout characters. For example:
  `printf '%s\n' '{"progress":{"done":3,"total":8,"label":"Deploying"}}'; exit 75`.
- **Checks must be idempotent and short:** each check looks once and exits. The plugin does
  the waiting between checks, and it reruns the current check after a daemon restart.
  A script must not edit the checkout (the concurrency rule does not check scripts).
- There is no prompt or agent; `inputs`, `outputs`, `outcomes`, `on`, `retries`,
  `timeout` and `needs` work as for agent steps. A failure with retries left runs again by
  itself; the manager is woken only with the final result. Without `timeout` (here or in
  `defaults/main.yaml`) a polling script waits forever.
- **Waiting on other PRs or runs:** `script: { run: wait_deps.sh, poll: 1m, wait: { kind: dependency } }`; the script exits `75` and prints `blocked_on: pr:67` while blockers remain, then exits `0`
- **Waking on events:** `script: { run: check.sh, poll: 10m, wake_on: [{ types: [job.advanced, job.settled], filter: { playbook: other_pipeline, stage: production } }] }`
  runs a check as soon as a matching event is emitted (another pipeline's job events, a step or run of
  another run…), then goes back to polling. `poll` is required: an event is a hint that something may have
  changed, never the truth, so the script still looks. A check already running is not interrupted: a burst of
  events during it causes one more check after it. Checks of a step are at least 5 s apart and never overlap.
  Events about the step itself (same run and `stepId`) never wake it. The step's sheet says what started each
  check: first run, poll, or "woken by <type>". Nothing is emitted for a wake-up.
- Pausing the run lets a running script keep checking; its result waits for the resume.
  Canceling the run, or a `goto` that resets the step, kills it.

### Step groups

`groups` names runs of neighbouring steps so the Runs panel can fold them into one column and the graph can say which steps
belong together. It is presentation only: scheduling, `needs`, `goto`, `max_loops` (and the loop counters), `when`, `end`
and outcomes behave exactly as without it, and a playbook without `groups` is unchanged. It is not a sub-playbook (a
`playbook:` step, whose steps are the "blocks" of the graph): a group costs no file and no inputs.

```yaml
groups:
  - { id: build, title: Build and check, steps: [implement, review, local_qa] }   # title optional (default: the id, capitalised)
steps:
  - { id: investigate, ... }
  - { id: implement, ... }   # the group's steps are listed in the order of `steps`, with none in between
  - { id: review, ... }
  - { id: local_qa, ... }
  - { id: babysit, ... }
```

- `steps` lists main steps in the order of the `steps` list, with nothing between them (file order, not the graph). A
  `playbook:` step may be a member; it stands for all its steps. After-tasks cannot be.
- One level, no nesting; a step is in at most one group; a group id is not a step id.
- Refused at load (and by `validate_playbooks`): `groups: duplicate group id "x"`, `groups.x: no steps (a group lists at least one step)`,
  `groups.x: unknown step "s" (a group lists steps of \`steps\`, not after-tasks)`, `groups.x: step "s" is already in group "y"`,
  `groups.x: step "s" is listed twice`, `groups.x: not contiguous: "b" sits between "a" and "c" in the steps list`,
  `groups.x: steps must be listed in the order of the \`steps\` list (...)`, `groups.x: the id is also a step id: name the group differently`.
- A goto into the middle of a group, a goto back across groups, or one entering a group from outside does not reset any loop counter
  (only entering a sub-playbook does, ADR 2026-11-09-block-loop-reset).

### Conditional steps

`when` runs a step only for some values of the run's inputs (or, inside a sub-playbook, of
the block's inputs). Values are checked against the input's type. There is no expression
language: only equality.

```yaml
steps:
  - id: go
    when: { env: prd }          # only the prd run asks for a human go
    gate: { question: Release to prd? }
  - id: release
    needs: [go]                 # a skipped step counts as done: release starts at once on dev
    role: { name: env_releaser }
```

A skipped step's outputs are unset: a later step may read them only if it has the same
`when`. A `when` on a playbook step applies to every step of the block. After-tasks have none.

`when: { loop: ">=1" }` tests the step's loop count: how many times a `goto` (or an `ask`, or an
approved loop-limit gate) sent the run back through the step; 0 on the first pass. It takes a number
(equals), a comparison (`">=2"`, `"<3"`, `"==1"`) or a list (any holds). An input named `loop` wins over
it. It does not apply to a playbook step. Prompts read the same count as `{{ loop }}`.

`when` also tests what earlier steps found: `steps.<id>.outputs.<name>` or `steps.<id>.outcome` (the step
must come before it through `needs`). A test is a value, a list (any of), or `{ empty: true }` / `{ empty: false }`
(output unset or empty / set); all tests of a `when` must hold.

A nested playbook also exposes its result. For example, use `when: { steps.merge.outcome: [head_changed, main_ci_failed] }`
and `inputs: { reason: "{{ steps.merge.outcome }}" }` after `needs: [merge]`. Route the child’s alternate outcomes with
`on` using `complete` to let the caller continue. Normal completion returns the first declared outcome. A skipped
block has no result. Re-entering the block clears the previous result.

#### Branches: if / else-if / else

A `branch` step lists cases in order. The plugin takes the first case whose `if` holds (the last has no `if`: the
`else`, required) and completes the step with that case's name as its outcome. Steps of a case test it in `when`;
the others are skipped, and a skipped step counts as done, so a later step that needs all of them is the join.

```yaml
steps:
  - id: route
    needs: [approve]
    branch:
      cases:
        - { name: service, if: { steps.prs.outputs.kind: service } }
        - { name: infra, if: { steps.prs.outputs.kind: [infra, docs], env: prd } }
        - { name: other }                      # the else
  - id: trains
    needs: [route]
    when: { steps.route.outcome: service }
    role: { name: releaser }
  - id: by_hand
    needs: [route]
    when: { steps.route.outcome: [infra, other] }
    gate: { question: Merge and apply by hand? }
  - id: done
    needs: [trains, by_hand]
    gate: { question: Done? }
```

A case may end the run: `{ name: nothing, if: {...}, end: nothing_to_do }` (`end: true` for a plain end, else an
`outcomes` entry of the playbook). A gate `question` and an `ask` text may read `{{ playbook.inputs.<name> }}` and
`{{ steps.<id>.outputs.<name> }}` of earlier steps, e.g. `question: "Merge {{ steps.scan.outputs.prs }}?"`; an `ask`
text may also read `{{ report.summary }}` (see Loops).

`validate_playbooks` refuses a missing or misplaced `else`, an unreachable case (an earlier case holds whenever it
does), duplicate names, and unknown steps, outputs, outcomes or values. A branch does not apply to after-tasks or
singleton stages. `get_run` shows the case taken (`chosen`) and why a step was skipped.

### List values and fan-out steps

A variable may have the type `list`: a JSON array of strings, numbers, booleans or flat objects of those (no
nesting), at most 200 items and 32,000 characters. It is stored and rendered as its JSON text, so
`{{ steps.x.outputs.items }}` shows `["a","b"]` anywhere a template is rendered (a gate question included). A script
reports one as a JSON array in the last line's `outputs`; an agent reports it as a JSON string.

A **fan-out step** (`fanout:`) starts one run of a playbook of the same folder per item of a list, each in its **own new
workspace** with the parent manager by default, keeps at most `max_active` going, and completes when every run has ended:

```yaml
- id: spawn
  needs: [list]
  inputs: { items: "{{ steps.list.outputs.items }}" }   # a list output of an earlier step
  fanout:
    playbook: batch_item                                  # not this playbook, not a singleton
    items: "{{ inputs.items }}"                           # exactly one reference to a declared input
    key: "{{ item.id }}"                                  # stable per item; default: the item (scalars only)
    inputs: { item_id: "{{ item.id }}", title: "{{ item.title }}" }   # the child's inputs
    workspace_name: "Batch: {{ item.id }}"                # optional, per item
    max_active: 3                                         # default 1, at most 50
    background: true                                       # optional, inherited by descendant fan-outs
    cancel_children: true                                 # default true
  on: { some_failed: complete }                           # default: some_failed fails the run
  timeout: 8h
```

- A manager that wants more runs in its own workspace: give its playbook `isolation: worktree`, and `start_playbook` it with
  no `newWorkspace` (or `false`): an isolated run starts in the caller's workspace (or `workspaceId`), a playbook without
  isolation always in a new one (`newWorkspace: false` is refused for it). `newWorkspace: true` forces a new workspace.
  A Project Playbooks Manager always gets a new workspace unless it passes `workspaceId` of an existing one.
- Use `attachToCaller: true` to create a Playbook Manager as a direct subagent in your workspace. Use
  `managerAgentId` to hand the run to yourself or an existing direct subagent in that workspace.
  With either option, `notifyOnCompletion: true` subscribes you to the new run's terminal events before
  kickoff. Remove the subscription with `unsubscribe_events` and the returned `subscriptionId`.
  Pass `managerTarget: { provider, model, mode?, thinking? }` to require specific settings. The
  plugin checks the provider catalog and verifies the manager's actual settings before kickoff.
- For a worktree-isolated run in a separate repository, pass `repo` (absolute checkout path on the
  daemon) and `baseRef` (branch, tag or commit) together to `start_playbook`. The plugin pins that
  commit and attaches the manager to the caller's workspace. The pinned checkout supplies the
  definition when it contains that playbook ID. If the ID is absent there, it can come from the
  caller's workspace. `validate_playbooks` accepts the same pair for preflight, such as
  `{ playbookId: "release", repo: "/work/service", baseRef: "origin/main" }`.
- `start_playbook` reuses a still-active or still-starting run with the same playbook and resolved inputs. Set `allow_duplicate: true` to opt out of that matching. To retry a timed-out launch, pass the same caller-scoped `request_id` and arguments again. Saved workspace launches and in-place manager starts remember the request across plugin reloads. Other launches cache the outcome for 10 minutes.
- `start_playbook` takes `priority` (quota queue order) and a `quota` block: `quota: { exempt: true }` starts a run that is not subject
- `reset_burn_rate { playbook?, step?, all? }` is a HARD reset of the learned burn rate: it deletes learned data, and the runs are not paced by cost until it is measured again (held runs are released at once). Give exactly one of `playbook` (all its learned rows and step durations), `playbook` + `step` (only that step's duration) or `all: true` (every playbook). Idempotent; emits `quota.burn_rate_reset` per playbook with who did it. Use it when a playbook or step changed so much that the history misleads the pacing, not as a routine.
- `set_run_quota_exempt { runId, exempt, applyToChildren? }` exempts an already started run (running, queued or held) from burn rate limiting, or puts it back under the limits (from its next step). Use it only for work that really must run despite the limits; the change is recorded (`quota_exempt_changed`, event `run.quota_exempt_changed`) with who made it, including when you exempt your own run. `applyToChildren` is sticky like `set_run_priority`'s: true passes the state to the active child runs now and on later changes, false stops, omitted keeps it.
  to burn rate limiting (never held or paused for quota, no caps; it still reserves its cost). For work that must not wait, such as a
  request from a human; its child runs inherit it, and it cannot be changed after the start.
- `dismiss_finding { runId, pr, file, text, severity, category, rationale }` ends a review loop in which a code-review bot raises the same finding on every head: it records the finding as dismissed, with your rationale, on the run (`get_run` `dismissedFindings`, history `finding_dismissed`, event `finding.dismissed`), keyed per PR by a signature of the file and the normalised text (not the comment id or the head). It refuses a P0/P1 (critical, blocker, high, major), an unknown or missing severity, a missing category and the categories security, auth, secrets, credentials, IAM and migration: those go to a human (ask, or open a gate). It posts nothing: reply on the PR thread yourself, with the rationale. Idempotent. A step does not get it: it tells its manager. `list_dismissed_findings { pr, file, text }` answers whether one finding is dismissed (and its signature); `{ pr }` alone lists the PR's dismissals from every run. A check script skips what is dismissed.
- Per-item templates may use `{{ item }}`, `{{ item.<field> }}`, `{{ index }}` and `{{ inputs.<name> }}`. A reference that
  is not set makes that item `not_started` with the reason (never "(none)"). Keys must be unique (else the step fails).
- A child run is never started twice for one key: the plugin records each child (key, run id) in the step before creating
  it. After a daemon restart it follows the recorded children; a child whose creation was cut by the restart is
  `not_started`.
- To enforce a smaller limit supplied at launch, use `admission: { limit_input: slots, keys_input: keys, manual: false }` under `fanout`. Declare the referenced step inputs. The positive integer slot count cannot exceed `max_active` and includes pending, starting and running children. A list that exceeds the available slots fails as a unit. The optional keys input is a JSON list of 1–200 unique nonempty string keys, each at most 100 characters with no surrounding whitespace. It restricts every admission path. Refills end when all keys have been admitted. With `after: ended`, a child that could not start also frees a slot for scoped work. Child failure still counts in the join.
- `manual` defaults to true. Disable it for checked batches to prevent the panel or a manager from adding unchecked work. Bounded batches use `restart_run` on the original child to preserve its inputs. Wait for a free slot and any running refill to finish before restarting.
- Set `initial: true` in `fanout.pool.refill` to run a first pass on an empty starting list. That pass counts against `max_refills` and can report blocked items through the existing idle output. Use a fresh check of external prerequisites on every pass.
- `max_active` counts children being started or running. A child playbook's `concurrency` is respected: a child waits for a
  free slot. Duplicate-run refusal applies (a child with the same inputs as an active run is `not_started`).
- **Outcomes**: `all_completed` (continues), `some_failed` (any child failed, was canceled or not started; fails the run
  unless `on` routes it) and `failure` (bad list, duplicate keys, timeout). A child that fails never stops the others:
  the step waits for all, then reports.
- **Outputs** (fixed): `results` (list of `{key, runId, outcome, error?, output_<name>…}`; outcome is `completed`,
  `failed`, `canceled` or `not_started`), `total`, `started`, `completed`, `failed`, `canceled`, `not_started` (numbers),
  `any_failed` (boolean). An empty list completes at once with `all_completed`.
- Canceling or failing the parent run, resetting the step with a `goto`, or its `timeout` cancels the active children and
  drops the waiting ones (`cancel_children: false` leaves them running). Archiving the ended parent does not touch them.
- **Adding an item live.** An item created after the step started (a new ticket) joins the running fan-out with
  `add_fanout_item { runId, stepId, item }` (manager of the run only; a human uses the *Add item* field of the step's
  Fan-out section in the panel). `item` has the shape of the step's items: a key, or an object when `fanout.key` is set
  (an object as an object, not JSON text). It is built like any list or refill item (same `inputs`, `key`, `workspace_name`
  templates), waits for a `max_active` slot as `pending`, and is in `pool.known` / `pending` / `active`, so a refill pass is
  told about it and does not list it again. Refused: step not a fan-out or not running, key already in the fan-out (any
  state), unusable item or templates that do not render. Also accepted while a pool with `idle` waits on blockers. Logged as run event `fanout_item_added`; the bus has
  `fanout.item_added`. Do not start a separate run for it: it would sit outside `max_active` and the pool would not know it.
- **Replaced children.** A child's manager sometimes cancels its run and starts a new one of the same playbook for the same
  item (`Restarting on the fixed playbook`). Link them so the item stays running: `replace_child { runId: "<old>",
  newRunId: "<new>", reason? }` (child's manager, parent's manager or any other non-step agent), or in one call
  `start_playbook { playbook, inputs, replaces: "<old run id>", replaceReason? }` (new workspace, like `forJob`). The new
  run (it may still be starting) becomes the item's current run: same key, same slot (`max_active` is not charged twice;
  the replacement may take a slot a waiting item just got, so the cap can be exceeded by the replacements only), same
  position in the lanes. The earlier run moves to the item's chain (`previous`: run, status, reason) and is not a failure
  of the item; the fan-out joins when the last run of the chain ends. Replacing a run that is still active cancels it.
  `restart_run` of a child needs no call: the run keeps its id and parent, and the item follows it again (the earlier end is
  kept in the chain). Refused: a run that is not a child of a **running** fan-out step (an ended fan-out is not reopened),
  a new run of another playbook (its inputs may differ) or already attached to another item, a run that was already
  replaced (the error names the current one). Repeating a call changes nothing (`changed: false`). `get_run` on the parent
  lists `children[].previous`; the lane shows `restarted ×N` (tap for the earlier runs); the run log has
  `fanout_child_replaced`; the event bus has `fanout.child_replaced`; `results` entries carry `restarts` and `previous_runs`.
  The chain is stored in the run file (older files load with empty chains); a replacement still being created when the
  daemon restarts becomes `not_started` like any child whose start was cut.
- A loop works with the existing mechanisms: a script step after the fan-out with outcomes `[done, more]` and
  `on: { more: { goto: list, max_loops: 10 } }`. Earlier passes' children stay viewable.
- The plugin does the waiting (no agent, no tokens). Each child has its own manager: set `manager:` on the child playbook
  to make it cheap.

#### Work pools: a fan-out that refills while it runs

A batch fan-out only goes round again after **every** child ended, so an item unlocked by an early finisher waits for the
slowest sibling. Add `pool` and the fan-out stays open: each time children finish, the plugin runs a **refill pass**, and
the items it lists that are not in the fan-out yet become new children of the same step (queued while `max_active` is
full). The step ends when no child runs or waits and the last pass added nothing. Without `pool` nothing changes.

```yaml
- id: work
  needs: [first]
  inputs: { items: "{{ steps.first.outputs.items }}" }       # the first batch, as for any fan-out
  fanout:
    playbook: job                                             # the child, as for any fan-out
    items: "{{ inputs.items }}"
    key: "{{ item.id }}"                                      # required for a pool when items are objects
    inputs: { item_id: "{{ item.id }}" }
    max_active: 3
    pool:
      refill:
        playbook: unlocked_jobs                               # a playbook of the folder: not this one, not a singleton
        inputs: { done: "{{ pool.done }}" }                   # at least one input must read a pool.* value
        items_output: items                                   # the pass playbook's list output (default items)
        after: completed                                      # completed (default): a success triggers a pass; ended: also failed/canceled
        max_refills: 20                                       # default 20, at most 500
        debounce: 10s                                         # optional: wait this long after the oldest unhandled ending
    idle: { output: waiting, poll: 10m }                      # optional: stay open, waiting, while blocked items remain (see below)
  on: { some_failed: complete, refill_stopped: complete }
  timeout: 8h                                                 # a pool with no timeout gets 12h
```

`unlocked_jobs` is an ordinary playbook (see `examples/.paseo/plugins/playbooks/queue*.yaml`): an input `done`, an output
`items` of type `list`, and steps (a script, an agent: any) that read the input and produce the list.

**The refill contract (the author's side).** A pass is a run of the pass playbook, started in a new workspace, and it is
run many times in one fan-out. So:

- it must be **safe to run many times** and must use the finished keys it is given: a pass that ignores them lists the
  same items every time (the plugin refuses a pool where no pass input reads `pool.*`);
- it outputs the items that can run **now** in the same shape as `items` (a list of scalars, or objects with the field
  `fanout.key` reads). Listing items already in the fan-out is harmless: items are diffed by key, those already present
  (running, done, failed, queued) are ignored, and a pass whose items are all present adds nothing;
- keys must be unique inside one pass's list (a clash fails the pass).

**Pass inputs** (templates over `pool.*` and the step's declared `inputs.<name>`): `pool.done` (JSON list of the keys of
children that completed), `pool.failed` (failed, canceled, not started), `pool.active` (starting or running),
`pool.pending` (queued), `pool.known` (every key), `pool.refill` (the pass's number). Lists are JSON text; a list input is
at most 200 items: declare the input `type: string` for more.

**Inputs the templates read must be set.** Fan-out templates (`items`, `key`, `workspace_name`, `inputs`) and the pool's
`refill.inputs` are strict: an unset `{{ inputs.<name> }}` is an error, never empty. A step input wired from a playbook
input (`scope: "{{ playbook.inputs.scope }}"`) is unset when that playbook input is optional (no `required`), has no
`default` and the run was not given it. The plugin refuses to **start** such a run, naming the input and the template
(`input "scope" is not set, but step "spawn" fanout.pool.refill.inputs.scope reads {{ inputs.scope }}`), instead of failing
a refill pass mid-run. Declare a non-empty `default` for an input that may be left out (an empty default counts as unset; use
a neutral value such as `none`), or mark it `required: true`. There is no `default` filter in templates. A step with a
`when` is not checked (it may be skipped).

**Mechanics.**

- A pass is due when a child has ended (`after: completed`: completed; `ended`: also failed and canceled; a child being
  replaced by `replace_child` has not ended) that no completed pass accounted for, `debounce` has passed since that ending
  and the previous pass, and fewer than `max_refills` passes started. **One pass runs at a time**: endings while a pass runs
  make exactly one follow-up pass due (coalescing). Children run on while a pass runs; passes never block or reset them.
- When the pass run completes, its items are applied in **one state change**: new children and the pass's record are
  written together, so a crash never leaves a child without the pass that added it (or a key twice). Children start under
  `max_active` as before; the pass's own run does not use a slot.
- **End**: no child active or queued, no pass running, no ending left for a pass. `max_refills` reached with endings still
  unhandled stops refilling. An empty first list completes at once (no pass).
- **Waiting on blockers (`pool.idle`).** Without it, a pool whose pass lists nothing ends, even when unstarted items remain
  that are only blocked; a playbook that wants to keep going loops back (`goto`) and then no fan-out is running, so
  `add_fanout_item` is refused. With `idle: { output: <name>, poll: 10m }` (`poll` default 10m) the pass playbook also
  outputs `<name>`: `true` when it listed nothing to start but items remain that are blocked (by running or queued items). Then
  the pool **stays open** (the step keeps running; run event `fanout_pool_waiting`) instead of ending, and it re-plans:
  when a child ends (a normal pass), **when an item is added** with `add_fanout_item` or the panel (after `debounce`; several
  adds in a short time share one pass), and every `poll` as a safety net. The pass that finds nothing blocked (`<name>` not
  `true`, or it listed new items) lets the pool end as usual. Re-plans that no child ending triggered (an add, the poll) are
  **not counted** in `max_refills` (a long wait would exhaust it); a pass that follows a child ending counts as before. The
  step's `timeout` still bounds the wait. `get_run` shows `pool.waiting`.
- **Failure.** A pass that fails, is canceled, outputs nothing usable or has clashing keys **stops refilling** (running
  children are never killed): the step waits for them, then ends with the outcome `refill_stopped` (a pool step's extra
  outcome; it fails the run unless `on` routes it, like `some_failed`). The pass's own steps follow the usual step rules
  (retries, gates, timeouts) inside the pass run. The step's `timeout` bounds the whole pool and cancels children and passes.
- **Outputs** gain `refills` and `added` (numbers) next to the fixed ones. `results` lists every child, added ones included.
- **Visible.** The lane header reads `3 running · 4 done · 2 queued · refills 3` and the refill passes list under it
  (`Refill #2 · added parse, index` or `added nothing`), appended and never removed; the step sheet shows what each pass was
  given and what it added. `get_run`: the fan-out has `pool: { refills, lastRefillAt, added, status, passes[] }` with each
  pass's number, status, `doneKeys`, `added`, `skipped` and `output`. Run log `fanout_refill_started/ended/stopped`; event
  `fanout.refill` (phase `started`/`ended`, with `added` keys: why a child appeared).
- **Restart and cancel.** The pass is a run in its own workspace: after a daemon restart the plugin follows it. A pass whose
  creation the restart cut becomes `lost` and runs again (it does not count against `max_refills`; safe because of the key
  diff). Canceling or failing the parent, or the step's `timeout`, cancels the running pass too. A paused run starts no new
  pass or child; running ones go on.
- Relation to loops: `on: { more: { goto: … } }` after a batch fan-out still works unchanged. A pool replaces "wait for the
  whole batch, then loop back" for these playbooks: the refill steps live in the pass playbook and run while children run.

### Monitor a batch

Call `get_run` with `{"runId":"run_abcdef","view":"batch","watch":true}` as soon as the launch returns a run ID.
A pending launch returns its status and subscription ID with an empty page. Reconcile on `launch.changed`
or `batch.changed` and check for a subscription ID before relying on notifications.
One reusable idle subscription covers current and future descendants, including pipeline batches.
Read pending gates, child states, job receipts and follow-ups. For more than 40 items pass `nextOffset` as
`offset` until it is null. Use `list_events` with `treeRunId` and `since` set to the first page’s `lastSeq` to
inspect changes. Refresh the snapshot after notifications or gaps. Use `unsubscribe_events` with the returned
subscription ID when done. A detached job belongs to its destination pipeline, which has its own watch.

### Singleton playbooks and hand-off steps

A **singleton playbook** is a pipeline that takes work (**jobs**) from other runs: one
long-lived run per project, in one shared workspace. Its top-level steps are **stages**,
ordered by `needs`; jobs move through them.

```yaml
# release_trains.yaml
title: Release trains
singleton: { branch: main }            # its workspace branches off it (default: the default branch)
inputs:
  pr_url: { type: string, required: true }   # each job's
outputs:
  report: { type: string }                   # each job's
outcomes: [shipped, ejected]                 # each job's, when it leaves the pipeline
steps:
  - id: dev
    playbook: { name: train }                # a hidden playbook: release, wait, QA
    inputs: { env: dev }                     # constants only
    queue: { mode: merge }                   # every waiting job is in the same batch
    retries: 2                               # failed batches a job may be retried here
  - id: stg
    needs: [dev]
    playbook: { name: train }
    inputs: { env: stg }
    queue: { mode: merge }
  - id: prd
    needs: [stg]
    playbook: { name: train_prd }            # its own file, with a go gate first
    queue: { mode: merge }
    retries: 3                               # "Not now" waits for the next batch
```

- **Stages:** each has a waiting list and runs **one batch at a time**. A batch is an
  ordinary run in the shared workspace. An owned pipeline assigns its conversation to new batches.
  Only a dedicated batch manager can be retired when the next batch leaves. Stages run in
  parallel.
- **`queue: { mode }`:** `fifo` (default) takes the oldest waiting job alone; `merge` takes
  every waiting job (a merge queue). Only on a singleton's top-level steps.
- **Moving on:** when a batch completes, its jobs still open pass the stage and wait at the
  next ones. A job that passed every stage leaves the pipeline with the first outcome; all
  `outputs` must be set by then. When a batch fails, its jobs wait at the stage again, at
  the front, up to its `retries`, then fail. `goto` between stages is refused.
- **Jobs in steps:** every input of a singleton is each job's. Steps read the batch's jobs
  (inputs, and outputs set at earlier stages) through `{{ run.jobs }}`
  (`PLAYBOOK_JOBS` for scripts); wiring a job's input into a step is refused. A stage's
  `inputs` take constants, which a sub-playbook reads as its inputs (`when: { env: prd }`
  inside it works).
- **Settling:** the batch's manager calls `settle_job` for a job: without an outcome to set
  its outputs (a tag later stages read), with an outcome (`ejected`) to end it now.
  Better, a step can return them: `settle: { output: job_results }` makes the plugin apply
  that output (YAML per job id) when the step completes, so no job is forgotten. A
  singleton's `outputs` need no source (a job ended early brings what it has). They stay on the pipeline: the
  run that handed the job off gets nothing back.
- **Requeue by outcome:** a batch with some jobs fine and some blocked does not have to fail. The playbook says what
  each outcome of a `settle` step does to a job: `settle: { output: job_results, effects: { blocked: requeue, wait: continue } }`
  (outcomes of the singleton, never the first; unlisted = `terminal`: the job ends, as `ejected`). `continue`: it stays in the
  batch (outputs set). `requeue`: it leaves the batch and goes back to the queue of the batch's stage at the place it had,
  **without** a failed ride (`failedRides`, `retries` untouched), keeping its outputs and passed stages; the batch goes on
  without it (it is gone from `{{ run.jobs }}` / `PLAYBOOK_JOBS`, so a later step only sees the jobs still in the batch). The
  step completes `success` with per-job results: `job_a: { outputs: {...} }` and
  `job_b: { outcome: blocked, reason: "pin not merged", blocker: "https://example.test/pull/9" }`. Mid-batch,
  `settle_job { runId, jobId, outcome: "blocked", summary: <reason>, blocker?: <text> }` does the same. `reason` (required for
  a requeue) and `blocker` (optional) are opaque strings the plugin stores and shows (`requeued` on the job, events, UI,
  `get_run`), never interprets (a URL, a ticket, a sentence). `queue: { max_requeues: N }` caps how often one job is requeued
  at a stage (unset = no cap); past it the job fails with the reason and blocker in its summary. A job can be requeued
  several times, up to the cap. To take a requeued job only once its blocker is gone, give the stage `queue.admit`: the job is
  held until the script looked again, and the script gets `requeued: { outcome, reason, blocker }` on the job in
  `PLAYBOOK_JOBS`; without `admit` the next batch may take it at once (the plugin never polls anything). Events:
  `job.requeued` with `cause: outcome` (`outcome`, `reason`, `blocker`, `requeues`).
- **Requeueing:** a batch that fails (a lost manager, a rejected gate) puts its jobs back at the stage by itself while the
  stage's `retries` allow; past them the jobs are `failed`. `requeue_job { runId, jobId, reason, from_outcome? }` (any agent except
  step and gate agents; `runId` is the pipeline or one of its batches) puts a **failed** job, or one **settled with an outcome
  other than the first** (e.g. `ejected`, once its cause is fixed), back: same id, inputs and outputs, it waits at the stages it
  has not passed (a job that passed an earlier stage goes back at the NEXT stage's queue), its failed rides start again and
  its pending follow-up clears. `reason` is required. `from_outcome` guards what you expect (`failed`, or the outcome): another state
  now = an error, nothing requeued. The earlier end stays in the history and in the job's `reopens`; `queue.max_requeues` does
  not block a manual requeue (it is only counted in `reopens`). Only a handed-off (detached) job. Idempotent without the guard
  (an open job is left alone, `changed: false`); refused for a job that finished with the first outcome or passed every stage, a withdrawn
  job and an ended pipeline. Events: `job.reopened`, then `job.queued` (`via: reopened`).
- **Hand-off pending (detached jobs that ended):** a handed-off job that a batch settles with an outcome
  other than the first (`ejected`, `no_deploy`...) needs a follow-up. The batch manager confirms ownership and
  gives the job ID to the assigned owner. Only that owner starts corrective work. Each such job needs a **follow-up recorded**: `start_playbook` with
  `forJob: "<jobId>"` (works whether the run starts in a new workspace or, isolated, in yours) records the run it starts; `record_followup { runId, jobId,
  followUpRunId?, note? }` (any agent; `runId` is the pipeline or a batch) records a run started otherwise, or, without
  `followUpRunId`, "none needed" with a `note`. Until then the plugin keeps the batch's manager open (a next batch of the
  stage does not retire it) and wakes it with the list, up to 3 times, each time it ends its turn; the run itself still
  ends normally. **To see it** (and to avoid starting a duplicate): `get_run` of the pipeline or the batch lists, per
  detached job, `followUps: [{ runId, note, at }]`, and on the pipeline `followUpPending: true` while none is recorded;
  events `job.followup_pending` (a batch ended with such a job) and `job.followup` (`followUpRunId`, `note`); the
  Playbooks panel shows "Hand-off pending" on the stage. Not for a job settled with the first outcome (nor, for runs of an older plugin version, a job a waiting
  hand-off was told about).
- **Empty batch:** when every job has left a batch (ejected, requeued or settled), its steps not started are skipped
  (history `step_skipped`: "no job left in this batch") and the batch completes; they never run on an empty batch.
- Every role a singleton uses must be `readonly` (batches share one checkout). A singleton
  cannot set `concurrency` or `after`, and cannot be a sub-playbook or an after-task. When no
  batch is running, its workspace is fast-forwarded to `branch` and its playbook read again.

#### Admission on a stage's queue (`queue.admit`)

A job's precondition (QA passed, a dependency deployed, a ticket state) may fail while the others are fine. A stage's
queue can run a script that decides, **per waiting job**, who may join the next batch; the others wait without blocking
them. No batch, no manager, no agent and no tokens are involved: the plugin runs the script itself, as it runs a script step.

```yaml
  - id: staging
    needs: [dev]
    playbook: { name: train }
    queue:
      mode: fifo                                   # or merge
      admit:
        script: admit_staging.sh                   # an executable of scripts/
        poll: 10m                                  # required: the safety net
        wake_on:                                   # optional, as for script steps
          - { types: [job.advanced, job.settled], filter: { playbook: qa_pipeline, stage: smoke } }
```

- **When it runs:** when jobs wait at the stage and one of these happens: the first look (a job joined an empty
  queue, or the daemon restarted: the check reruns, so it must be idempotent), a new job of **this** queue
  (`job.queued` of the pipeline for this stage: always on, never written in `wake_on`), a `wake_on` event,
  the `poll` timer, or a human choosing "Check again" on an escalation. One check per stage at a time; events during
  one cause one more after it, and checks are at least 5 s apart. A queue with no waiting job costs no check. The
  events its own check makes (`job.held`, `job.admitted`, `job.escalated` of this stage) never wake it. A check
  that runs longer than 5 minutes is killed and counts as failed. It is allowed on the first stage like any other.
- **Where:** it is not inside a batch, so it runs in the **pipeline's workspace** (the shared checkout the batches use,
  the script's `cwd`), from the folder's `scripts/`. If the file is missing there (it was added to the branch after
  the pipeline last refreshed, which happens when no batch runs) the plugin refreshes the workspace once; a workspace
  or script that still does not exist fails the check visibly. It must not edit the checkout.
- **Input** (environment): `PLAYBOOK_JOBS`, a JSON list of the stage's **waiting** jobs, oldest first, each
  `{ id, label, since, inputs }` (`since`: when it started waiting here; `inputs`: all of the job's own inputs, strings cut
  at 10,000 characters); `PLAYBOOK_STAGE` (the stage id; `PLAYBOOK_STATION` is its deprecated name, until 2027-02-12), `PLAYBOOK_PIPELINE` (the playbook id),
  `PLAYBOOK_RUN_ID` (the pipeline run), `PLAYBOOK_STEP_ID` (the stage), `PLAYBOOK_CHECK`, `PLAYBOOK_WORKSPACE`, and
  `PLAYBOOK_JOBS_OMITTED`. The list holds at most 100 jobs and 100,000 characters (at least one job always goes);
  the rest, `PLAYBOOK_JOBS_OMITTED` of them, are looked at by a later check once the first ones join or leave. Jobs a
  human admitted anyway are not in it.
- **Result:** the last line of stdout, a JSON object (the same keys under `outputs` work too):
  `{"admit": ["job_a"], "hold": {"job_b": "QA not passed"}, "escalate": {"job_c": "its dependency failed"}}`, each key
  optional. A job the script does **not name is held** with the reason "not admitted by the script" (the safe default).
  A job named in several keys gets the strictest (`escalate`, then `hold`, then `admit`). An id the script was not given
  is ignored, with a warning on the stage. Exit **75** ("not yet") or any failure, timeout or unreadable result line
  changes nothing: the next trigger retries, and a failure shows as an alert on the stage (checks so far, the message
  and the end of the output).
- **State:** each waiting entry has `held: { reason, checkedAt } | null` (null: it may join; `checkedAt` null: the
  first check has not run yet; a new job at a stage with `admit` starts held, so nothing joins before the script
  has spoken). `held` changes only when the verdict does: a script that holds a job for the same reason on every
  poll changes nothing and sends no event. `checkedAt` is when that reason was decided. Admission acts only on
  waiting jobs, before a batch starts: a job already in a batch is never held, and a job a batch retries (its batch failed)
  waits again admitted. A later check may hold an admitted job that has not joined yet.
- **Batches:** the next batch of a stage takes the oldest waiting job that is not held (`fifo`), or every one
  that is not held (`merge`). A held job never blocks the others: a held oldest job does not stop `fifo` from
  taking the next. Without `admit` on a stage, nothing is held. If the block is removed from the playbook while jobs
  are held, they join as usual; if the stage is removed, its jobs fail as they do for any removed stage.
- **Escalation:** `escalate` holds the job and opens a **human ask** on the pipeline run for that job (kind `admission`,
  with the stage as `stepId` and the job as `jobId`), question "Job <id> (<label>) cannot be admitted at <stage>:
  <reason>". It shows in the panel's "Needs you", in `list_gates` and in `get_run`, and `gate.opened` fires. A pipeline
  has no manager: a human answers in the panel, with an optional comment: **Check again** (`retry`: run the check now,
  the job stays held), **Withdraw the job** (`withdraw`: the job leaves the pipeline, with the reason recorded on the job; the run that handed it off is not told) or **Admit anyway** (`admit`: the job may
  join and the script no longer holds it). One ask is open per job: the script escalating again does not open another. The
  ask closes by itself when the script admits the job or the job leaves the pipeline (withdrawn by its run, failed).
- **Events:** `job.held` (+ `reason`, only when the hold or its reason changes), `job.admitted` (+ `via: script | human`,
  `reason`: the human's comment) and `job.escalated` (+ `reason`, `gateId`), on the same payload as the other `job.*`
  events (`stage`, `jobId`, `playbook`...): a manager subscribes instead of polling.
- **Seeing it:** `get_run` lists each held job's reason per stage (`held: { <stage>: { reason, since, checkedAt } }`
  in the jobs section). The panel's stage shows a "Held" badge and the reason on each waiting job, since when it waits,
  when it was checked, and "Admission: checking" or "Admission: waiting, next check in ~Ns", with the alert of a failed check.
  The panel's status is live in memory: after a daemon restart it is empty until the next check.

A **hand-off step** gives a job, and with it the task, to a singleton. It is not a sub-step: once the
pipeline has taken the job the step is done and the run simply goes on (typically it ends right there).

```yaml
  - id: release
    needs: [approve]
    handoff: { name: release_trains, receipt: true }
    inputs: { pr_url: ~ }             # the singleton's inputs
    timeout: 5m                       # only to hand the job over (or none)
```

- With `receipt: true`, the hand-off returns `queued` and two string outputs, `steps.release.outputs.pipeline_id`
  and `steps.release.outputs.job_id`. Check the job on that pipeline for the actual delivery result. The receipt
  persists across recovery of the same submission.
- By default a hand-off returns the singleton’s first outcome without outputs. In either mode, custom `outputs`,
  `on` and `handoff.wait` are refused. The plugin starts and completes the step. It fails only if the job
  cannot be handed over (retried within `retries`).
- The job then belongs to the pipeline: it survives the run completing, failing, being canceled
  or reset, is never withdrawn by it, and how it ends is recorded on the pipeline only (the run
  is not told, nor of the batch's gates; those are decided in the Playbooks panel, on the
  singleton's card). The origin run keeps the trace: its hand-off attempt records the target and
  the job id (`get_run` `job`, the history, the step node and details), and the pipeline's card
  shows which run handed it off. `{{ run.jobs }}` marks the job `detached: true`.
- A hand-off that leads back to its own playbook is refused.
- **Rework after an eject:** the batch's manager can start a new run of any playbook with
  `start_playbook(playbook, inputs)`. It gets a new workspace (branched off
  the pipeline's) and a dedicated manager when you pass `managerMode: "dedicated"`. Write
  in the singleton's playbook when to do it, e.g. in the prompt of the step that ejects:
  "after `settle_job(… outcome: ejected)`, call `start_playbook` with playbook `pr-to-prod`,
  inputs `{ pr_urls, ticket }` from the job, and `newWorkspace: true`".

### Sub-playbooks

A step with `playbook: { name: <id> }` runs another playbook of the same folder in place, like a
building block:

```yaml
steps:
  - id: pr
    playbook: { name: pr }       # its inputs match by name, or map them in `inputs`
  - id: approve
    needs: [pr]
    gate: { question: Release it? }
    on:
      rejected: { goto: pr }     # restarts the whole block, with the comment as feedback
  - id: release
    needs: [approve]
    playbook: { name: release }  # gets pr_url from the pr block's outputs
```

- The loader expands the block: its steps become `pr.investigate`, `pr.implement`, … in
  the same run, with the same manager. Its first steps take the block's `needs`; steps that
  need the block wait for its last steps.
- The block's inputs are the sub-playbook's inputs (auto-matched by name, or mapped in
  `inputs`; unmatched ones use their default). Its outputs are the sub-playbook's outputs,
  so later steps can use them by name or as `{{ steps.pr.outputs.pr_url }}`.
- Loops inside the sub-playbook stay inside. A `goto` to the block restarts it from its
  first step (the sub-playbook must have exactly one).
- `end` ends the playbook it is written in, so inside a sub-playbook it ends the block, not the run: the step completes, the
  block's other unfinished steps become `skipped` (running ones are interrupted), and the
  steps that need the block go on. In nested blocks it ends only the innermost one. The
  block's outputs are what its completed steps produced. `fail` still fails the whole run.
  A `goto` to the block runs it again.
- A sub-playbook can tell its parent how it ended. It declares a top-level `outcomes` list
  (default `[success]`; the first is a normal finish: all steps done, or a plain `end`), and
  a step ends it with another one through `{ end: <outcome> }`. The playbook step in the
  parent maps each other outcome in its `on`, as for any step: `complete` (go on with the
  steps that need the block), `end` or `{ end: <outcome> }` (end the playbook the step is
  written in: the run, or the block around it, which passes the outcome up in turn), or
  `fail`. Every outcome but the first needs an `on` entry. Run alone, such a playbook just
  completes.

  ```yaml
  # env_release.yaml (hidden: true): one environment
  outcomes: [success, no_deploy]
  steps:
    - id: release
      role: { name: env_releaser }
      inputs: [env, release_timeout]
      outcomes: [success, no_deploy, failure]
      on: { no_deploy: { end: no_deploy } }   # nothing to deploy: end this block, say why
      timeout: "{{ inputs.release_timeout }}"
  # release.yaml
  steps:
    - id: dev
      playbook: { name: env_release }
      inputs: { env: dev, release_timeout: 5h }
      on: { no_deploy: end }                    # skip stg, the prd gate and prd
    - id: stg
      playbook: { name: env_release }
      needs: [dev]
      inputs: { env: stg, release_timeout: 4h }
      on: { no_deploy: end }
  ```
- `outputs`, `outcomes` and `timeout` do not apply to a playbook step (its `on` takes only `complete`, `end` and `fail`, and not on an after-task). A playbook that includes itself (directly or not) is an error.
- The sub-playbook's manager settings are ignored; its gates stay gates of the run.
- The sub-playbook's `concurrency` applies to the block. Its slots are shared by every run
  in the project (also top-level runs of that playbook). A run takes a slot when the block's
  first steps become ready and keeps it until all the block's steps complete (also while a
  gate inside waits; skipped steps count as done), or the run ends. Until a slot is free those steps are `queued`
  instead of `ready`: do not start them; the plugin wakes you when they are ready. Use it
  to serialise a part of a playbook (for example `release`) across runs that do the rest in
  parallel. A `goto` that restarts the block's first steps gives the slot back and queues again.

### After-tasks

`after:` lists tasks that run once the run has ended, whatever its outcome, such as a retro.
Each one is an agent step (`role: { name, prompt }`), a gate, or a sub-playbook (`playbook: { name: <id> }`):

```yaml
after:
  - id: retro
    playbook: { name: retro }
    inputs:
      run_id: "{{ run.id }}"   # run values are always mapped explicitly
  - id: notify
    role: { name: reviewer, prompt: "Post a summary of run {{ run.id }} ({{ inputs.status }})." }
    trigger: manual      # a Start button on the finished run, or start_after_task (default: auto)
    inputs:
      status: "{{ run.status }}"
```

- They belong to the same run and manager and show below End in the panel. They never
  change the run's status (fixed when the main graph ends).
- `auto` tasks start when the run completes or fails, not when it is canceled, unless the task
  sets `auto: { on_canceled: true }` (the run keeps its `canceled` status). `manual`
  tasks start on a finished run, in any end state, once: from the panel, or with
  `start_after_task` (`runId`, `taskId`) when the human asks an agent in chat.
- To skip only an automatic `retro` task backed by the `retro` playbook on cancellation,
  verify the installed `cancel_run` supports `skipAutomaticRetro`. Read `get_run` and pass
  `runId`, `reason`, `skipAutomaticRetro: true` and its `seq` as `expectedSeq`.
  Check for `skippedAutomaticRetro: true`. Never fall back to ordinary cancellation.
  On a stale request, recheck the run. A restart restores normal triggers.
- No `needs`. Inside an after-task, `end` completes the task (it ends the playbook it is written in), and `fail`, exhausted retries
  or a rejected gate fail the task only (in a sub-playbook, a nested block's `end` still
  ends only that block).
- Inputs may also use `{{ run.id }}`, `{{ run.status }}`, `{{ run.failure }}`,
  `{{ run.outputs.<name> }}` (the run's outputs, partial if it failed) and any main step's
  outputs. By name, an input matches the playbook's outputs, then the playbook's inputs,
  as elsewhere. Run values never match by name: write `run_id: "{{ run.id }}"`. Prompts
  may use `run.status` and `run.failure`.
- A sub-playbook's own `after:` is ignored when it is nested; a sub-playbook used as an
  after-task has its `concurrency` ignored.
- Canceling the run while after-tasks run cancels them; the run's status stays.
- The "may both edit files" rule applies between after-tasks, not between an after-task and
  a main step.
- Step and gate agents cannot call `get_run` (or `list_gates`). Other agents can read any run with it (read-only), and
  `list_gates` lists every open gate and ask across runs (a gate a decider left to a human shows `waitingForHuman`, `escalatedAt` and
  `escalationReason`; `subscribe_events` on `gate.escalated` tells agents when that happens; its `delivery` is `idle` by default, which holds the notice until the subscriber's turn ends, or `steer` to inject it into the running turn). A retro step that reviews the whole run gets it from
  the manager: tell the manager (in the playbook `description`) to put `get_run` with
  `view: "full"` in the step's brief. The default `get_run` view is compact (per step: status,
  outcome, attempts, times, turn end and the first 300 characters of the summary), without reports
  or outputs. Times: the run and each step that started have `startedAt`, `endedAt` (ISO; absent while running) and
  `durationMs`; a running one also has `live: true` (the duration is the time so far). A retried step shows its current
  attempt plus `totalMs` across attempts (`view: "full"` adds `attemptTimes`). Older runs without timestamps omit them.
  `read_agent_conversation` (every agent but step and gate agents) reads any agent's conversation as text, newest page first,
  with reasoning and tool input opt-in and a `before` cursor for older entries.

### Variables

Types: `string`, `number`, `boolean`, `enum` (with `values: [...]`), `list` (a JSON array of strings, numbers,
booleans or flat objects; see "List values" for fan-out); each may have `required`, `default`, `description`.

In a step's `inputs:` map, use `{{ playbook.inputs.x }}`, `{{ steps.<id>.outputs.y }}`,
or the attempt sources below. In a `prompt`, you read the step's own inputs as
`{{ inputs.x }}`. To use a value in a prompt, declare it as an input first.

An input without a source takes the same-named output of an **ancestor** step (a step it
needs, directly or not), else the playbook input with that name. If several ancestors
output that name, validation fails: map it explicitly. Nothing is chosen silently.

Use `{{ steps.<id>.attempt.number }}` (number) and `{{ steps.<id>.attempt.outcome }}`
(string) as whole input values to read a settled role or script dependency. After-tasks
can also read main-flow steps. A skipped step, a step without a settled attempt on the
current pass, or an older attempt without a recorded pass leaves the input unset.
The unset value appears as `(none)` in prompts and an empty string in script inputs.

### Loops

`goto` must point to an earlier step that this one needs (or itself). It re-runs the
target and every step after it. The step or gate that looped hands its summary or comment
to the target as "Feedback to address". Reaching `max_loops` opens a "loop limit" gate; approving it
sends the target the step's feedback and the decision's comment ("On the loop limit, the human said: …"). A comment
from the manager or a role decider reads "the manager said"/"the role "x" said", whichever gate it is.

`delay` on a `goto` (a duration such as `30s`, `2m`, `1h`, parsed like `timeout`) holds the target back after
the outcome: it stays pending, the graph card shows "waits until <time>", and it becomes ready (and starts as any
ready step does) when the time comes. The due time is saved in the run, so a plugin restart resumes it; pausing
holds it until resume; canceling the run drops it. The delay is not running time. Use it on a polling loop so a
check that keeps answering the same way does not spin:
`on: { recheck: { goto: check_script, delay: 2m } }`. It does not apply to `ask` choices or a loop-limit approval.

A `max_loops` inside a block holds per pass: when a `goto` from outside re-enters the block (an outer
loop over items, say), the counters of the block's own loops start again from 0. The outer
goto's counter keeps counting, and `{{ loop }}` is not reset (it counts every re-run of the step).

To let an agent step ask a human a question, give it an outcome that routes to `ask`:

```yaml
- id: investigate
  role: { name: investigator }
  outcomes: [success, needs_input]   # the agent reports needs_input with its question as summary
  on:
    needs_input: { ask: "The investigation needs your input.", max_loops: 3 }
```

`complete_step` with that outcome opens a gate (the step shows as waiting); the human types
the answer in the panel (required). The step then runs again, with the answer as feedback.
`goto` (default: the step itself) may name an earlier step instead. The report needs no
outputs (those it gives are kept). `ask` is not available on gate steps.

The ask text may read `{{ report.summary }}`: the first non-blank line of the step's summary (the
`complete_step` summary, else the agent's report summary or final message), cut to 300
characters with "…". Write
`ask: "{{ report.summary }}"` (or `"Needs input: {{ report.summary }}"`) so the gate's title in
`list_gates` and the panel is the agent's actual question rather than a fixed sentence; the
full report stays in the gate's details. An empty summary renders as "(none)". It is not
available in a gate step's `question`.

`choices` gives the ask gate several buttons, each going to its own step. Keys are the
choice ids; each takes `goto` (default: the ask's `goto`, else the step itself),
`max_loops` (default: the ask's), `label`, `color` and `comment` (default `required`):

```yaml
on:
  blocked:
    ask: "Local QA is blocked."
    max_loops: 3
    choices:
      answered: {}                      # re-run this step with the answer
      fix: { goto: fix, label: "Request a code change" }
      skip: { comment: none }
```

The target gets `The human answered "<id>": <comment>` as feedback. Without `choices` the gate
has the single `answered` button and the target gets the answer alone.

A choice with `outcome` instead ends the asking step with that outcome, as if the step had
reported it, without running it again: the outcome's `on` entry applies (`complete`, `end`,
`fail` or `goto`, not another `ask`). `outputs` sets the step's outputs, merged over the ones
of its last report (an `ask` report keeps the outputs it gives, none required). They are
templates over `{{ gate.comment }}` (empty: `(none)`), `{{ gate.choice }}`,
`{{ report.summary }}`, `{{ report.outputs.<output> }}` and `{{ inputs.<input> }}`. Once
merged they are checked like a report: a missing output refuses the decision.

```yaml
outcomes: [success, unverified, fail]
outputs: { report: {}, passed: { type: boolean }, accepted_unverified: {} }
on:
  fail: fail
  unverified:
    ask: "Some criteria could not be verified."
    choices:
      continue:                       # go on as a success, keeping the QA report
        outcome: success
        comment: optional
        outputs: { passed: true, accepted_unverified: "{{ gate.comment }}" }
      answered: {}                    # re-run QA with the evidence
      stop: { outcome: fail, comment: optional }
```

### Who decides a gate

Every gate is a human gate unless it names a `decider`: a gate step in its `gate:` block, an
`ask` in its transition, and a loop-limit gate on the `goto` that has `max_loops`:

```yaml
- id: approve
  gate: { question: Ship it?, decider: { by: role, role: gatekeeper } }
# on an agent step:
on:
  unsure: { ask: "Which way?", decider: { by: manager } }
  changes_requested: { goto: implement, max_loops: 3, decider: { by: role, role: gatekeeper } }
```

- `by: human` (the default): the manager asks the human in chat and relays the answer, or the
  human decides in the panel. An agent that talks to the human and belongs to no run (the Project Playbooks Manager, a coordinator) can
  also relay the human's own answer with `resume_gate { runId, gateId, choice, comment }`: the
  comment is required and carries the human's verbatim answer, and it is used only with the
  human's answer given through the question tool (or a documented standing answer), never on
  another agent's say-so. It is refused for a run's manager, step, gate or after-task agents and
  anything they started (a run cannot approve its own gate), for a gate that is not open, a choice
  the gate lacks, and an empty comment; a Project Playbooks Manager is held to its project. Recorded as `decidedBy:
  "agent <name> on behalf of the human"`, so `gate.decided` shows it; no new field. Turn it off
  with `gates: { on_behalf: deny }` in `defaults/main.yaml`. No Project Playbooks Manager is needed.
  A human who reviewed a gate but will not decide now can **defer** it (panel "Defer…", or `defer_gate { runId,
  gateId, reason, condition, remindAt? }` for the same kind of caller, at the human's request): it moves from Needs you to
  Waiting with a required reason and a condition, stays open and decidable by the same rules, and never counts as an answer.
  Conditions `date`, `run_ended` (another run of the project) and `gate_decided` (another gate of the project) are tracked
  from run state (they return the gate to review and emit `gate.returned`); `manual` is not tracked (a PR merge, a reply):
  say so, and bring it back with `return_gate` or let `remindAt` do it. Do not guess a condition from chat.
  Without being asked, a Project Playbooks Manager may defer a *routine* gate that plainly cannot be decided yet (`initiative: "agent"`:
  best tracked condition from run data, else `manual` with a note and `remindAt`; recorded as "on its own judgment", never as the
  human's request) and must tell the human afterwards. Secrets, credentials, IAM, auth or permissions, data loss, billing and
  production go/no-go gates stay in Needs you unless the human explicitly defers them.
- `by: manager`: the manager may decide alone (`resume` with `byManager: true` and its reason
  as comment, shown as "by the manager"), or call `escalate_gate` with its reason and ask a human as
  for a human gate (this tells agents subscribed to `gate.escalated`).
- `by: role`: the plugin starts an agent with that role (it must be `readonly`) when the gate
  opens. It gets the gate, its choices, the run's inputs and the steps' summaries and
  outputs, and calls `report_gate_decision` with a choice or `escalate`, and its reason.
  Write in its `instructions.md` when it may decide and when it must leave the gate to a
  human. If it escalates, ends without deciding (after one reminder), or is archived, the
  gate goes to a human, with its reason in the gate's details.

A human can always decide first in the panel. The loop-limit gate of an `ask` choice's
`max_loops` follows the `ask`'s `decider`. `decider` on a `goto` without `max_loops` is an
error.

### Rules the validator enforces

- no cycles in `needs`; no unknown steps, roles, inputs or outputs
- two steps that can run at the same time on the same host (neither needs the other) must not both be able
  to edit files: make one role `readonly: true` or order them with `needs`
- prompts use only `inputs`, `run.id`, `run.jobs`, `worktree`, `attempt` and `loop` (after-tasks also `run.status` and
  `run.failure`); inputs only reference ancestors (after-tasks also main steps and `run.*`)
- after-tasks have no `needs`, and only after-tasks have `trigger`
- `isolation` is `none`, `worktree`, or a block `{ mode, submodules, base, allow_gitlink_removal }` (mistyped keys fail); a singleton cannot ask for `worktree`
- a `script` names an existing, executable file of `scripts/`; `poll`, `wait` and `wake_on` go in the `script:` block; `wake_on` and `wait` need `poll`, names known event types and, in `filter`, fields of those types
- `queue.admit` only on a singleton's stage: `script` names an executable of `scripts/`, `poll` is required, `wake_on` follows the script rules (`admit` is not a flat field of the step)
- a `fanout` names a playbook of the same folder that is valid, not a singleton and not this one (directly or through
  another fan-out, hand-off or sub-playbook), maps every required input of it, reads a declared step input in `items`, and
  uses only `item`, `item.<field>`, `index` and `inputs.<name>` in its per-item templates; a `fanout.pool.refill` names
  such a playbook too, whose output `items_output` is a list, maps its required inputs, has at least one input that reads a
  `pool.*` value (the finished keys) and uses only `pool.*` and `inputs.<name>`
- a `handoff` names a singleton playbook of the same folder, and does not lead back to its
  own playbook; a singleton is never a sub-playbook or an after-task, its steps never wire a
  job's input, its roles are all `readonly`, and its stages do not `goto` each other;
  `queue` only goes on a singleton's top-level steps
- `when` names the run's inputs (never a singleton's: they are each job's) with values of their
  type; a skipped step's outputs are read only by steps with the same `when`
- no `next` key: chaining was removed; to run a playbook after another, write a parent
  playbook that includes both as sub-playbook steps

## Isolated runs (`isolation: worktree`)

By default every run works in its workspace's checkout, so a workspace holds one active run. With
`isolation: worktree` (per playbook, or repository-wide in `defaults/main.yaml`; the playbook's fields win)
the plugin gives each run a private git worktree, and several isolated runs may share one workspace.

```yaml
isolation: worktree                          # short form
isolation: { mode: worktree, submodules: [ops/api, ops/web], base: main }   # block form
```

- **Where**: `$PASEO_HOME/plugin-data/lerenn/paseo-playbooks/worktrees/<runId>`, on a new branch
  `playbooks/<playbook>-<id>` off a freshly fetched `origin/<base>` (`base` default: the project's default
  branch). The path and branch show in `list_runs` and `get_run`.
- **Why a prompt, not a cwd**: Paseo pins an agent's directory to its workspace, so agents still start in the
  workspace. The plugin tells every manager and step agent (system prompt and first message) to work only in
  the worktree: absolute path, `cd <path> && ...` or `git -C <path>` for every command (the shell resets
  between commands), absolute paths for Read/Edit/Write, never edit the workspace checkout. `{{ worktree }}`
  puts the path in a prompt or in a role's `instructions.md`; without isolation it renders the workspace
  directory, so one prompt works both ways.
- **Guard**: when each step ends, the plugin compares the original workspace checkout (`HEAD` and
  `git status`, untracked files included) with its state at run start. Any change fails the step ("isolation
  guard", naming the changed paths) and is told to the manager. A `readonly` role's check covers the worktree.
  When the run ends the same check runs; on a change the worktree is kept and the manager is told. A checkout
  that cannot be read (after retries) is an infrastructure error (`infra_unreadable_checkout`), not a change:
  the step is retried and no worktree is kept for it.
- **Submodules** (`submodules`): `none` (default) leaves them empty: agents run
  `git submodule update --init -- <path>` for the ones they need (the preamble says so). `all` or a list
  links each as a detached worktree of the workspace's own clone of it, at the commit the worktree pins
  (fast, shares objects; a submodule the workspace never initialised is initialised in place).
- **Cleanup**: when the run completes or is canceled (and its after-tasks end), the plugin removes the worktree
  and its branch, and the history says so. A canceled run is an intentional end, so `keep_failed` does not apply
  to it: it is removed like a completed one. A failed run's worktree is kept, with a `worktree_kept` history entry, for
  24 hours after the failure when `workspace.keep_failed` is true (default), and removed earlier when the volume is at
  least 85% used. It also keeps the worktree when it has uncommitted changes (also after a cancel; `.cache` and `.tmp`
  do not count, and are deleted) or when the guard fired; it keeps the branch (not the directory) when the branch has commits on no remote. Restarting a run brings the
  worktree back on its branch. At daemon start the plugin deletes worktree directories whose run no longer
  exists. It never deletes outside its worktrees directory.
- **Fresh playbook**: an isolated run reads its playbook and roles from its worktree (a freshly fetched `origin/<base>`), not from the workspace checkout, so you do not need to fast-forward the workspace for new rules to apply (and must not while isolated runs are active). `start_playbook` says where the definition came from; if it warns that the workspace checkout's copy was used (fetch failed, or the playbook is missing/invalid on origin), the rules may be stale. The playbook must still exist, valid and isolated, in the workspace checkout to be started. `validate_playbooks` reports `source` per playbook (what a new run would load). `restart_run` keeps the run's frozen definition.
- **Gitlink guard**: after each step the plugin fails the step, naming the paths, if the run's branch deletes a submodule entry (mode 160000) present in its base; `isolation: { allow_gitlink_removal: true }` turns it off (default `false`). Agents are also told never to `git add -A`/`git add .`/`git commit -a`.
- **Concurrency**: isolated runs share a workspace freely; a run without isolation still needs the workspace to
  itself and is refused while an isolated run is active there (and the other way round). Singletons and release
  batches are never isolated.
- Scripts of an isolated run run in the worktree (`PLAYBOOK_WORKSPACE` is the worktree; the original is
  `PLAYBOOK_ORIGINAL_WORKSPACE`).

## YAML pitfall

Inside a flow mapping (`{ ... }`), a comma ends the value. Quote any text that contains a
comma, or use block style:

```yaml
outputs:
  changes: { type: string, description: "What you changed, per file" }
```

## Permission requests (`permissions.on_request`)

Run agents (the manager, step agents, role deciders and their subagents) normally run in Bypass mode, yet Claude Code still
asks about some compound or destructive-looking shell commands (`cd x && sed -i ... && rm -rf .tmp/*`). The request sits on
the agent and the run hangs silently. The plugin answers it, by `permissions: { on_request: ... }` (repo-wide in
`defaults/main.yaml`, overridable per playbook):

- `authorize` (default): the plugin allows it on the human's behalf. A run agent in Bypass mode means the human would have authorized it.
- `escalate`: a `permission` gate opens on the run (choices `allow` / `deny`, the agent and the command in its text). It shows
  in the panel, in `list_gates`, in `gate.opened` / `gate.decided`, and blocks the run like any human gate. The panel or
  `resume_gate` decides it; the plugin then answers the agent. If the request disappears first, the gate closes.
- `deny`: the agent is told to pick another way (simple separate commands, the file tools).

To allow one exact Copilot ACP command and gate other tool requests, put this block in a playbook or `defaults/main.yaml`.

```yaml
permissions:
  on_request: escalate
  allow:
    - { provider: copilot, tool: execute, command: git status }
```

`allow` requires explicit `on_request: escalate` in the same block. A playbook permissions block replaces inherited exceptions.
Only `copilot` / `execute` is supported. Use letters and digits (ASCII), underscores, dots, slashes, hyphens and single spaces.
The original full command must match exactly, including case, and agree with the shell detail. A missing or ambiguous
one-time action, changed payload, other provider or different command opens a gate. History records the matching rule number.
This covers requests reaching Playbooks. It cannot restrict provider bypass modes, working directories or script contents.

For steps that run on another host (a tier or `role.route` with a `host`), a `remote` block holds the same two fields:

```yaml
permissions:
  on_request: authorize          # agents on this daemon
  remote:                        # agents of a step with a `host`
    on_request: escalate
    allow:
      - { provider: copilot, tool: execute, command: git status }
```

`remote.on_request` unset is `escalate`, or `deny` when the local policy is `deny`: a request on another machine is never allowed
without a human unless `remote` says so. The local `allow` list does not apply there; `remote.allow` requires `on_request: escalate` in
the same `remote` block. A playbook's `remote.on_request` goes over the defaults', and its own `remote` block replaces the inherited
`remote.allow`. A playbook that only sets `on_request: deny` keeps a `remote.on_request: authorize` of the defaults: set `remote` too.

Only tool requests are handled by the policy: a plan or a mode change stays with the human. The Playbook Manager's own
question (AskUserQuestion) is mirrored as a `manager_question` gate (below). Every outcome is
a line of the run history (`permission_authorized`, `permission_denied`, `permission_escalated`). Choose `escalate` or `deny`
for stricter runs. When you write role instructions, ask for simple separate commands: no `cd && sed -i && rm -rf` chains, no
`rm -rf` globs, and the file tools for edits; the plugin adds this rule to the manager and step prompts too.

### Manager questions (`manager_question` gates)

When the manager asks the human a question in its conversation (AskUserQuestion), the plugin opens a gate of kind
`manager_question` on step `manager`, so it shows under "Needs you" in the panel and in `list_gates` like any human gate
(`gate.opened` / `gate.decided` fire, the run is `waiting_gate`). Choices: `option-1`, `option-2`, ... (the question's options, in
order), `other` (needs the typed answer as `comment`); a question with no options has the single choice `answered` (comment
required). Decide it in the panel or with `resume_gate` (a Project Playbooks Manager relays the human's words); the plugin delivers the answer to
the manager's pending question, and the manager's turn goes on. A manager cannot decide it (it asked the question). If the human
answers in the manager's conversation, or the request disappears, the gate closes as `dismissed`. A request with several questions
or a multi-select has no choices: tell the human to answer in the manager's conversation. A question the manager asks for a
gate step, ask or loop-limit gate is that gate's own question and is not mirrored. Not duplicated with `permission` gates (tool
requests under `escalate`). No setting: it is always on.

## Checklist

1. Write roles first (`role.yaml` + a clear `instructions.md` that names its outputs).
2. Draw the graph with `needs`; keep parallel steps readonly.
3. Declare typed outputs on producers and inputs on consumers; prefer matching names.
4. Add gates where a human must decide, and `goto` loops with `max_loops`.
5. Run `validate_playbooks`; fix everything; commit the files (Start in a new workspace
   branches a worktree from the current commit; Start and Start on a new agent run in this checkout).

## Improve a playbook from its token spend

`get_analytics` (read-only; `days`, `playbook`, `projectId`, `limit`) sums what agents spent, by playbook, step
(with its role and model), role and model: tokens, peak context, and repeat passes (`repeatAttempts` /
`repeatTokens`: earlier attempts of a step, often by design) split by why the earlier attempt ended: `feedbackAttempts`
(a `goto` loop-back such as `changes_requested`), `pollAttempts` (a `goto` with a `delay`: a re-check), `retryAttempts`
(failure or timeout, then run again) and `interruptedAttempts` (the agent errored, was canceled or lost, or reported
nothing). Lost work is the real loss: `lostAttempts` / `lostTokens` (retries + interrupted) and `lostShare` (lost over the
row's tokens, 0..1); `stalledAttempts` flags loops that returned the same outcome and summary 3 times in a row, or hit
their `max_loops` gate. `wastedAttempts` / `wastedTokens` are deprecated aliases of the repeat passes. The Analytics tab
shows the same, and can sort by lost share. Look for steps with a high lost share or stalled loops, that fill their
context, and for a big model on a simple step; then propose a change to the playbook, role or model. `overhead` is the
managers' and gate deciders' share. Usage is recorded as per-turn deltas from v0.66.1; runs recorded before that hold an inflated manager usage that analytics leaves out (their step and decider usage still counts).

## Recover a run

A run that was canceled partway, failed (including "manager lost" when its manager was
archived) or was archived can be resumed from the step it reached, without repeating the
steps that completed:

1. `list_runs` with `archived: true` shows each run's `status`, `failure` and
   `restartableFrom`: the steps you can restart from (main-graph steps whose `needs`
   completed).
2. Pick the first step that did not complete, usually the one that was running.
3. `restart_run` with `runId`, `stepId` and a `note` saying what changed since it stopped.
   That step and everything after it run again; earlier steps keep their outputs.
   - `takeOver: true` makes you the run's manager (you must be an agent of the run's
     workspace). Then run it as a manager: `get_run` (`view: "full"` for the earlier steps' reports and
     outputs), then `start_step` the ready steps.
   - Without it, the run's manager is woken, or a new Playbook Manager is created in the
     run's workspace if the old one was archived.
   - `workspaceId: <id>` moves the run to another workspace of the same project (no active
     run in it) when its own workspace was deleted or has another active run. A new Playbook
     Manager is created there; the history records the move. `create_workspace` makes a
     workspace; check out the run's branch in it first if the work lives there.

`refresh_scripts` (`runId`, `reason`) makes a run's script steps (`codex_check`, `ci_check`...) run the scripts as committed on the current `origin/<base>`, instead of the copy pinned at its start: use it after a script fix landed on main. On an active run only the `scripts/` folder is refreshed; the step definitions (inputs, declared outputs) stay pinned. It also works on a **failed** (or any ended) run that `restart_run` can reopen, and then re-reads the definition (playbook, roles, defaults) too, from the same source, as long as the steps are the same (ids, kinds, needs; else the definition stays pinned and the result says why): so after a script fix, `refresh_scripts` then `restart_run` (or `restart_run` with `refresh: true`, one call; if the refresh fails nothing is restarted) runs the current scripts and definition. The run's history, outputs and completed steps are kept, and the scripts of a failed run never run again by themselves. A plain `restart_run` keeps the pinned scripts and definition (a failed run's worktree is kept for a while, with the old scripts). **Source**: `origin/<base>` (fetched) when the playbook there is valid; when it is invalid or missing there, the workspace checkout is used instead, and the result says so (`source: workspace`, `note`: the short validation error, shown as a WARNING). Refused when the fetch fails, for a run `restart_run` cannot reopen (singleton pipeline, batch, no restartable step), for a run without a worktree, or a worktree not created from `origin/<base>`; refreshing twice to the same commit changes nothing. The history records the commit before and after (`scripts_refreshed`).

A run whose definition was read from the workspace checkout instead of origin (origin's playbook invalid, missing or unfetchable at start, or at a refresh) carries a warning, "definition read from the workspace checkout because origin/<base> is invalid: <reason>": `warnings` in `get_run`/`list_runs`, `definition.warning`, a `definition_fallback` history entry, the `run.definition_fallback` event (subscribe_events) and a line in the run's details in the panel. It means the run may use an out-of-date definition: fix the playbook on origin, then `refresh_scripts` (ended run) to re-read it.

`archive_run` (`runId`, optional `force`) archives a run that has ended, like the panel's archive button: after `cancel_run` or a finished run, once its job is settled. It hides the run from the panel and from `list_runs` (without `archived: true`); `restart_run` still reopens it. It refuses an active run, and a run whose hand-off job is still open at a pipeline stage or batch unless `force: true`; archiving twice is fine. The run's workspace (and every agent in it) is archived with it by default: `workspace: { archive_with_run }` defaults to `true`, and `workspace: { archive_with_run: false }` (in a playbook or `defaults/main.yaml`) opts out. It is archived only when no other unarchived run uses it, nothing in it runs or waits on a permission, every visible agent in it is a run's, and it has no uncommitted changes (unpushed commits do not keep it: they stay on the branch); the result carries `workspaceArchived` and `workspaceReason`. If the workspace is gone, `restart_run` needs its `workspaceId` (an existing workspace of the same project, no active run) to restart there.

`restart_run` refuses an active run (cancel it first), a step whose needs did not complete,
and a workspace that is gone or already has another active run (the message names that run and
suggests `workspaceId`). A new run cannot start mid-way: to
skip work that a lost run did, restart that run rather than starting a new one.

Paseo archives an agent's children with it. If a coordinator that created the manager is
archived, the run does not fail: a new Playbook Manager takes it over and restarts the
steps whose agents were archived too. Archiving the manager itself still fails its active
run; recover it as above.

## Choosing a manager

By default, the conversation calling `start_playbook` manages the run, even in a new workspace. One conversation can manage multiple runs. Each wake-up identifies the run and workspace. Include `runId` on every manager command.

The launch option `managerMode` overrides `manager.mode` in YAML, then `manager.lifecycle` in repository defaults. Omit all three for `caller`. A launch without a calling agent uses a dedicated manager. Inline blocks share the containing run. Fan-out children inherit its manager unless configured otherwise. Use `dedicated` (legacy `always_on`) for a separate agent or `none` for plugin-driven execution.

```yaml
manager: { mode: dedicated }
```

## Managing runs from another conversation

Use the same local `projectId` for `list_playbooks`, `validate_playbooks` and `start_playbook`. They read the target's verified origin default branch. The caller stays in its own conversation. Omit workspace and checkout arguments when specifying a project. A project coordinator can only target its own project.

For example, launch or claim a release pipeline from a conversation on the same daemon.

```json
{"playbook":"release_trains","projectId":"my-project","managerMode":"caller"}
```

A first claim creates the singleton only if absent. Repeating it keeps the workspace, queue, decisions and batches. To transfer a live pipeline, pass `takeOver: true`. Supply `expectedManagerId` to guard against a concurrent change. Automatic handoffs never change ownership. New batches inherit the pipeline conversation. Existing batches retain their managers. Unowned pipelines use separate batch managers.

Use `list_runs` with `managedByMe: true` or `orphaned: true` to find work. For a live owner, `adopt_run` requires both takeover and the manager ID observed with `get_run`. An orphan only needs the run ID.

```json
{"runId":"run_abcdef","takeOver":true,"expectedManagerId":"previous-agent-id"}
```

Adoption preserves paused state, pending gates, steps and outputs. Read `get_run` for the current batches, approvals and pending follow-ups. Gate requests, failures, escalations and outstanding follow-ups carry run and job IDs. Enqueueing alone does not wake the owner.

Jobs expose `fromRunId`, `fromStepId`, `fromPlaybook` and `fromManagerAgentId`. For older jobs the plugin uses the source record when available. The pipeline or responsible batch manager may call `notify_origin({jobId, message})`. The result reports `delivered`, `archived` or `unavailable`. The release manager remains responsible for recording follow-up via `forJob` or `record_followup`.

### Runs with no manager

`manager: { mode: none }` (default `caller`; repo-wide default `manager: { lifecycle: none }` in `defaults/main.yaml`;
`on_demand` is not supported yet) makes a run with no Playbook Manager agent: nobody starts it in chat, and
`managerAgentId` is empty. The plugin starts the ready agent steps (as top-level agents of the run's workspace, not
subagents), applies every outcome the step agents report, and opens the gates: a human gate shows in the panel
(Review / Needs you), a role gate starts its decider, and a `by: manager` gate is a human's. A failure (an outcome whose
transition is `fail`, a step that ends without reporting, a timeout, a step that cannot start, a lost agent) stops the run
in its failed state with the reason in `failure`; `restart_run` and the panel's restart work as usual. Nothing is retried
unless the YAML says so (`retries`, `on`, `goto`). There is no stall handling beyond a step's `timeout`: with none, a step
that never ends is not touched. `start_step`, `complete_step`, `nudge_step`, `request_gate` and `escalate_gate` are refused on
such a run. A fan-out child uses its own playbook's mode.

With no manager, a human gate is shown in the panel and also put to the human in the conversation of the step agent just before it, when
that agent is still alive (`role: { archive_agents: false }`, idle): the plugin asks it to use `AskUserQuestion`, then `answer_gate`
(a tool only those step agents have). Answering in the panel or in the conversation closes the gate; the other surface is dismissed.

## Rate limits

Off by default; set in a repository's or profile's `defaults/main.yaml` and/or the user config (`quota_limits: { steps, playbooks, quota: { pacing, usable_percent, refresh_interval, max_age, gate_release_after } }`; a run waiting at a gate frees its quota reservation: at once when all its open gates are deferred (Waiting), else after `gate_release_after` (default `10m`, `0` at once, `off` never); when the gate is decided or returned it takes the reservation back and goes before runs that never started at the same priority (a higher priority still wins), for 15 minutes; `usable_percent` alone turns pacing on; the folder's defaults override the user config, field by field, resolved per run from the run's own playbook folder, each run gated by the caps of its own config; the old `rate_limits` and `rate_limit` still work as deprecated aliases).

`closed_hours: { timezone, slots: [{ days, from, to } | { days, slots: [{ from, to }, …] }] }` (top level of the defaults or the user config, shared by the quota and the warden; `quota_limits.quota.closed_hours` still works) declares weekly slots. Quota: they are left out of what is allowed so far (allowed so far = `usable_percent` × open hours elapsed ÷ open hours in the window; flat while a slot is closed; nothing is paused or held for it). Warden: the clocks of its time thresholds (`stale_definition`, `slow`, `gate_open`, `stalled`, `held`, the PR checks) pause while a slot is closed and resume when it ends. `days`: a name (`monday`/`mon`), a list, or `weekdays` / `weekend` / `everyday`; `from`/`to`: `HH:MM`, `to` after `from` (`24:00` = end of day, no wrapping: write two slots); `timezone`: IANA, default the host's. A slot is flat (`days` + `from` + `to`) or nested (`days` + a non-empty `slots` list of `{ from, to }` ranges: several ranges per day group, e.g. a weekday morning and evening), never both; ranges are validated alike and overlapping or adjacent ones are merged. Example: `closed_hours: { timezone: Europe/Paris, slots: [{ days: [saturday, sunday], from: "00:00", to: "24:00" }] }`.
With `quota.pacing` the quota left decides how much runs: work starts while a provider's headroom (allowed so far minus usage minus what started work
still uses) covers its estimated cost (the measured history of its steps: expected step duration × the burn rate (quota points per active agent hour, `get_analytics` `quotaRates.burnRate`), else the average points per step; the panel's Burn rate limiting tab can reset a playbook's learned burn rate (not an agent tool); with none it is not paced by cost until its first measure; the old manual `quota_limit.estimate` was removed and is refused at load); `steps` and `playbooks` are only optional hard caps.
A run is admitted whole when the headroom covers its estimated cost; the pace may later pause admitted runs between steps (kind `pace`). A playbook may set
`quota_limit: { priority: 0 }` (priority: a whole number, higher first, ties oldest first; also in `defaults/main.yaml`), and `start_playbook` takes `priority` to override it per run.
The plugin may hold a run's new steps (not enough headroom, a provider at its usable share, a cap). `get_run` shows `rateHold`
(kind headroom | pace | quota | steps | playbooks, reason, provider, window, retryAt, estimatedCost, headroom, position, priority) and `rateNote` (a used provider reports no usage, so it is not paced); `run.held` / `run.released` are events. A held run needs nothing from an agent: running steps finish, the
plugin starts the ready steps itself when capacity or quota returns. Never start, retry, restart or cancel because of a hold.

Use `pacing: { on_hold: fallback }` at the playbook level to start a ready agent
step on the first eligible provider in its tier's fallback chain when its
primary causes a `headroom` or `pace` hold. The alternate needs reported quota
headroom after reservations and must fit the estimated cost of one step. The
run history records the chosen target and the hold reason. The default is
`wait`. A step can override the policy with
`role: { name: reviewer, pacing: { on_hold: wait } }`.

## Slow steps

The panel marks a step with a yellow "attention" triangle when it takes more than `factor` (default 2) times the
mean duration of its last `runs` (default 10, at least 3) completed runs of the same playbook and step
(`slow_warning`). Agents can see the same thing:

- "Which steps take longer than usual right now?": `list_runs { slow: true }`. Each run listed has `slowSteps`
  (step ids) and `slow` (per step: `elapsedMs`, `baselineMs`, `factor`, `ratio`, `samples`, `running`).
- One run: `get_run { runId }` (compact or full): `slowSteps` on the run and `slow` on each slow step. A slow step
  that already ended is listed there too (`running: false`).
- Normal `list_runs` rows carry `slowSteps` as well. A step with fewer than 3 completed runs has no baseline and is never slow. Completed steps shorter than 1s are not samples, and a step that has taken less than 10s is never slow.
- A reported step the manager does not act on: the plugin prompts the idle manager (`manager.nudge`: after `after`, then
  2x, 4x ..., at most every `max_interval`; never while the manager runs a turn or has a question or permission request
  open, or while a gate of the run is held by a human or a role). If you are that manager: complete_step it, or route it
  (nudge_step). After the second prompt without progress `subscribe_events` type `step.waiting_manager_stuck` fires; a
  manager question open for `after` fires `manager.question_pending` (once per episode each; both are in the Project Playbooks Manager's default `watch`).
  A manager whose own timeline shows a failed call to a plugin tool ("not enabled", "not found") gets its session reloaded
  once. A new missing-tool failure after the reload can trigger a handoff to a new manager from the run's `manager:` tier.
- The warden (`warden: { enabled: false, interval: 15m, cooldown: 1h, checks: { stale_definition: { after: 12h, action: report }, manager_blocked: { action: report }, loops: { above: 5, action: report }, slow: { action: report }, gate_open: { after: 30m, action: report } } }`
  in `defaults/main.yaml` or a playbook; a playbook's own fields win): **off by default**, nothing runs without `enabled: true`. One periodic,
  deterministic pass. `action`: `report` or `none` (off for that check); `stale_definition` also
  `refresh_scripts` (isolated runs only, once per finding) and only fires once the run's pinned definition is `after` old (default `12h`; a workspace-checkout definition is reported at once). Findings are in `get_run`'s `warden` list (check, subject, detail, since, reportedAt)
  and in the panel; `warden.finding` (`subscribe_events`, scoped) is emitted for `stale_definition`, `manager_blocked` and `loops`; `slow` and
  `gate_open` reuse `step.slow` and `gate.stale`. A finding is reported once, again after `cooldown` if still true. The run's Playbook Manager gets a wake-up with the new findings. See `docs/adrs/2026-11-18-warden.md`.
- PR checks (`warden.pr_checks`, `defaults/main.yaml` only, each check off unless its block is set; needs `warden.enabled`): every `interval` the warden checks open PRs linked to runs by branch or PR URL. It reports a PR with none of `no_reviewer.required` requested (`pr_no_reviewer`), `conflicting` (`pr_conflicting`), no `review_bot` receipt for its head after `review_stale.after` (`pr_review_stale`), a `required_checks.names` entry not run on its head (`pr_required_checks`), changes requested by the bot with no `fix_step` running (`pr_review_findings`) or a draft idle for `draft_idle.after` (`pr_draft_idle`). Each finding carries the run id, the PR, the cause and a proposed action (text: the warden takes none) and reaches the owning run's Playbook Manager, deduplicated the same way. See `docs/adrs/2026-11-20-warden-pr-checks.md`. Extensions (`docs/adrs/2026-11-20-warden-pr-checks-extended.md`): `repos: { names: [owner/repo], from_runs: true }` scans several repositories with `gh pr list --repo` (default: the project root's), ownership matched per repo; `required_checks: { from_ruleset: true, workflows: { check: workflow } }` adds the checks the base branch's ruleset requires (`gh api repos/<repo>/rules/branches/<base>`; an API error is logged and skipped) and names the workflow (`{workflow}`, `{repo}` in `dispatch`); `review_findings: { marker: { pattern, truthy } }` reads the bot's own marker (`pattern` has one capture, `truthy` matches the captured value when findings are open) instead of CHANGES_REQUESTED; `failed_run: { playbooks: [ids], within: 24h }` proposes a failed run (or failed step) of those playbooks with the run id, step and error (`run_failed`).
- `subscribe_events` with type `step.slow` (scoped, like the other step events): one message when a running step
  first goes past the threshold (measured every 30 s; not repeated, and not announced for steps already slow when the
  daemon restarts). A slow step is often stuck: read its agent with `read_agent_conversation` before nudging it.


### Start prerequisites

Set `start: { after: [...] }` on a standalone playbook that must wait before
creating its workspace. Conditions use launch inputs and must all pass.
`{ run: { id: "{{ inputs.upstream_run }}", outcome: terminal } }` accepts
any terminal result. Use `outcome: success` to require completion.
`{ check: { name: anyshift-prs, inputs: { own: "{{ inputs.pr_urls }}" } } }`
requires an operator-installed check on the daemon. A deferred start returns
the reserved run ID. Use `get_run` with that ID to see blockers, and Dismiss
in the Runs list to cancel an unclaimed reservation.

Add `start.claim: { group: delivery, input: ticket }` alongside `after` to reserve a
required string key within a project. All entry points that share the claim must
declare the same group. The daemon trims the key and ignores case. A conflicting
launch reports the existing run ID. Inspect its scope before acting. A deferred
launch keeps its claim until dismissal, failure or completion of the run.

A bounded fan-out can start a claimed child with one installed check when the
child key matches the claim input. The check runs even for empty arguments.
Only a ready result with no blockers proceeds. A `not_started` item requires
reconciliation. Restarting a child requires its original live pool and a slot.

## Role skills

Set `skills: { inherit: false, allow: [] }` in defaults/main.yaml to tell step and gate agents to ignore ambient skills. Add `skills: { allow: [qa] }` in role.yaml to extend the default list. A role can override inherit. Omission preserves provider behavior. This is system prompt guidance. The provider may still list skills and files remain accessible.

### Bundled role resources

Declare resources in `roles/<id>/role.yaml` or `defaults/main.yaml`.

```yaml
skills: { inherit: false, include: [qa] }
commands: { include: [check] }
```

Put a skill in `skills/qa/SKILL.md` with YAML front matter containing
`name: qa` and a short `description`, followed by instructions. Keep its
helpers beside it. Put a command guide in `commands/check.md` with a
descriptive first heading. Use lowercase identifiers as for roles.

Each repository, including each `profiles/<id>/`, resolves its own files.
Defaults and role includes combine without duplicates. There is no fallback
to other profiles or provider skills. Use `allow` for ambient skills only.
Step agents and gate deciders get descriptions and absolute paths in their
system prompt. They read the files on demand. No workspace slash commands
are registered and no commands run automatically. This is guidance, not an
access restriction.

Use `validate_playbooks` with `view: "full"` to inspect `roleResources`.
Validation rejects missing resources and symlinks. Dispatch checks file
contents and executable bits against the loaded definition. Keep generated
output outside the bundle. Restore any changed files or start a new run
with the updated definition. An active script refresh does not repin resources.
