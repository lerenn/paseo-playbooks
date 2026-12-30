# Paseo Playbooks

[![CI](https://github.com/lerenn/paseo-playbooks/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/lerenn/paseo-playbooks/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/lerenn/paseo-playbooks?style=flat-square)](https://github.com/lerenn/paseo-playbooks/releases)
[![Paseo >=0.16.0](https://img.shields.io/badge/Paseo-%3E%3D0.16.0-blue?style=flat-square)](https://github.com/getpaseo/paseo)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](package.json)
[![GitHub stars](https://img.shields.io/github/stars/lerenn/paseo-playbooks?style=flat-square)](https://github.com/lerenn/paseo-playbooks/stargazers)

**Contents:** [What it is](#what-it-is) · [Example](#example) · [Core concepts](#core-concepts) · [Get started](#get-started) · [Documentation](#documentation) · [Development](#development) · [Status](#status)

> **A workflow engine for autonomous agents**

## What it is

Paseo Playbooks lets agents decide how to complete each step. You define when work
needs an independent review, a passing test or human approval in a YAML file you
version alongside your code. If a step fails, restart it without repeating completed work.

The Playbooks panel makes the entire process visible across every workspace:

![The Playbooks panel showing a running Docs check playbook as a graph](assets/panel.png)

For a playbook that creates a new run workspace, use `workspace: { base: origin/main }` to fetch and branch from that origin branch. Verified launches use their pinned commit. `start_playbook` waits up to five seconds for background preflight by default. A pending launch includes its run ID for `get_run`.

### Choosing a manager

By default, the conversation calling `start_playbook` manages the run, even in a new workspace. One conversation can manage multiple runs. Each wake-up identifies the run and workspace. Include `runId` on every manager command.

The launch option `managerMode` overrides `manager.mode` in YAML, then `manager.lifecycle` in repository defaults. Omit all three for `caller`. A launch without a calling agent uses a dedicated manager. Inline blocks share the containing run. Fan-out children inherit its manager unless configured otherwise. Use `dedicated` (legacy `always_on`) for a separate agent or `none` for plugin-driven execution.

```yaml
manager: { mode: dedicated }
```

### Restricting a pinned run to planning

With explicit authorization, the current manager can call `restrict_to_planning` once. Read `get_run` first. Supply the exact `runId`, `expectedSeq` from `seq`, `expectedSha` from `definition.sha`, a nonempty `reason` and `confirmPlanningOnly: true`. If the run changed, inspect it again. The tool leaves pending gates untouched.

This supports a single PR investigation, standalone or nested, with a pinned origin definition, read-only investigator and advisor, an adoption check and a conditional plan review. Activate while the investigation is ready, reported or waiting for input. The manager must verify preflight and prior non-adoption evidence. Running work or ambiguous history blocks activation.

Only investigation and review can run. Check `planningOnly.held` in `get_run` for the stopping reason. An existing PR stops before the adoption script. Approval, rejection and other final outcomes stop without delivery or after-tasks. A review can still request revision. The restriction persists across restarts. There is no resume or approval that grants execution. Obtain separate authorization outside this run for delivery.

Guarded snapshots require a compatible reader. Keep one dispatcher and back up the complete data directory. After a guarded write, restore with a verified compatible build against the latest state. See [guarded snapshot recovery](docs/adrs/2026-12-17-guarded-snapshots.md) before upgrading or recovering. Unsupported review evidence is preserved and excluded from scheduling.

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

### Monitor a batch

Call `get_run` with `{"runId":"run_abcdef","view":"batch","watch":true}` as soon as the launch returns a run ID.
A pending launch returns its status and subscription ID with an empty page. Reconcile on `launch.changed`
or `batch.changed` and check for a subscription ID before relying on notifications.
One reusable idle subscription covers current and future descendants, including pipeline batches.
Read pending gates, child states, job receipts and follow-ups. For more than 40 items pass `nextOffset` as
`offset` until it is null. Use `list_events` with `treeRunId` and `since` set to the first page’s `lastSeq` to
inspect changes. Refresh the snapshot after notifications or gaps. Use `unsubscribe_events` with the returned
subscription ID when done. A detached job belongs to its destination pipeline, which has its own watch.

### Route results and track delivery

Use `when: { steps.merge.outcome: head_changed }` to route a nested playbook’s result. Pass the same result
as an input with `"{{ steps.merge.outcome }}"`. A retry clears the previous result.
For a detached submission, `handoff: { name: release_trains, receipt: true }` returns `queued` with a
`job_id` and `pipeline_id`. Only the destination job can confirm delivery.

### Cancel a run without its automatic retrospective

In the run menu choose **Cancel run…** and then **Cancel and skip automatic retro**.
The extra action is available when the saved definition has one pending automatic
`retro` task backed by the `retro` playbook with `auto.on_canceled: true`.

For agents, first check that the current `cancel_run` schema supports
`skipAutomaticRetro` and read `seq` with `get_run`. For example, if it returns 42,
send the following arguments to `cancel_run`.

```json
{"runId":"run_abcdef","reason":"Stopped before work began","skipAutomaticRetro":true,"expectedSeq":42}
```

Check for `skippedAutomaticRetro: true`. Older tools can ignore unknown fields.
Never send this request to an older daemon. On refusal or uncertain delivery,
read the run again. Ordinary cancellation on an ended run can stop its other
tasks. Omission or false keeps normal behavior regardless of the reason.

This works with pinned runs without refreshing them. Other tasks keep their
triggers. A restart restores normal retrospective behavior. The run records
the skip in the task detail and history. If `get_run` shows
`cancellationCleanupPending`, check the plugin logs and allow recovery to finish
before restarting the run or rolling back the plugin.

## Example

This playbook implements a request, reviews and tests in parallel, and asks a human before
merging. A reviewer can return work to the implementer at most twice.

```yaml
title: Pull request

inputs:
  request: { type: string, required: true }

steps:
  - id: implement
    role: { name: implementer, prompt: "Implement {{ inputs.request }}." }
    inputs: [request]

  - id: review
    role: { name: reviewer, prompt: Review the implementation. }
    needs: [implement]
    outcomes: [ok, changes_requested]
    on:
      changes_requested: { goto: implement, max_loops: 2 }

  - id: test
    role: { name: tester, prompt: Run the relevant tests. }
    needs: [implement]

  - id: approve
    needs: [review, test]
    gate: { question: Merge this change? }
```

More: [the PR workflow](examples/.paseo/plugins/playbooks/pr.yaml),
[the release workflow](examples/.paseo/plugins/playbooks/release.yaml) and
[all example playbooks](examples/.paseo/plugins/playbooks/).

## Bounded batches

To cap queued and running work together, add `fanout.admission: { limit_input: slots, keys_input: candidates, manual: false }`. The step inputs supply a positive integer up to `max_active` and an optional fixed list of allowed keys. Only the initial list and the refill playbook can admit work with manual additions disabled. Use `pool.refill.initial: true` to check an empty starting list. See the [queue example](examples/.paseo/plugins/playbooks/queue.yaml).

For playbooks with `start.after`, `start.claim: { group: delivery, input: ticket }` reserves one required string key across cooperating entry points in a project. A bounded fan-out can launch that child when its key matches and its single installed check returns ready. Waiting or failed checks leave a visible `not_started` item. Standalone launches keep their deferred checks.

## Core concepts

- **Playbook:** the versioned workflow graph.
- **Role:** reusable instructions and agent settings.
- **Step:** a role agent, a script, a gate, or a nested playbook.
- Use `role.route` to select a step's provider, model, and optional mode and thinking setting from its declared inputs, including outputs wired from a prior step. Set `require_mode: true` in the route to require a valid mode for the selected target.
- Give a tier, or `role.route`, a `host: { serverId, cwd }` block to run the step's agent on another connected Paseo host. The agent delivers its changes by pushing a branch, which the plugin looks for on `origin`. A host that cannot be reached fails the step. The tier may list several targets on that same host as fallbacks, and a gate's role decider may use it too. Tool permission requests there go to a human unless `permissions: { remote: { on_request: authorize } }` is set. Editing steps on different hosts can run at the same time. It does not work with worktree isolation, readonly steps, singletons or managers ([why](docs/adrs/2026-12-29-what-stays-local.md)).
- Wire `steps.<id>.attempt.number` and `steps.<id>.attempt.outcome` as explicit inputs to bind downstream evidence to a settled role or script dependency.
- **Outcome:** a declared result that routes to a permitted step. Loops are bounded.
- Each agent step resumes its own idle session on subsequent attempts within a run. Set `role.reentry: { reuse_agent: false }` to start a fresh agent each time. Each visit has a new attempt. If the session is unavailable or its execution context changed, the step starts a fresh agent with its saved outputs and the new feedback.
- **Gate:** an explicit decision point; a person decides it in the panel or in chat.
- **Run:** durable state, history, outputs, workspaces and recovery data; a failed step can be restarted without replaying the rest.
- **Project Playbooks Manager** opens a project’s coordinator conversation from the Playbooks screen. It watches runs and proposes workflow changes in pull requests. Configure it with `project_playbooks_manager:` in `project_manager/project_manager.yaml`. Existing `project_manager:` blocks still work.

Set `background: true` inside a `fanout` block to hide item and refill workspaces from the sidebar. Descendant fan-outs inherit background visibility.

To launch an isolated playbook from an operational workspace against a separate local Git checkout, pass `repo` and `baseRef` to `start_playbook`. Pass the same pair to `validate_playbooks` to preview the pinned commit and available definitions.

More (burn rate limiting, warden, usage log, fan-out, isolation, panel languages):
[what makes it different](docs/details.md#what-makes-it-different).

With quota pacing enabled, `pacing: { on_hold: fallback }` lets a playbook
start a pace-held agent step on the first provider in its tier's fallback chain
with enough headroom. Waiting is the default. Set `role.pacing: { on_hold: wait }`
to keep a model-sensitive step on the normal wait policy.

## Get started

Requires [Paseo](https://github.com/getpaseo/paseo) `0.16` or later, and a repository whose
playbooks and roles you trust: agent steps may run with powerful permission modes,
including `bypassPermissions`.

To allow one exact Copilot ACP command and gate other tool requests, put this block in a playbook or `defaults/main.yaml`.

```yaml
permissions:
  on_request: escalate
  allow:
    - { provider: copilot, tool: execute, command: git status }
```

Until v1.0, minor releases may change the playbook format in breaking ways. Pin the plugin
to a tested release tag (the [latest release](https://github.com/lerenn/paseo-playbooks/releases/latest)
is the usual choice) and read the release notes before upgrading:

```bash
paseo plugin install https://github.com/lerenn/paseo-playbooks.git --ref <latest tag>
paseo plugin update paseo-playbooks --ref <newer tag>   # to upgrade later
```

Then add the examples to your project:

```bash
mkdir -p .paseo/plugins
cp -R examples/.paseo/plugins/playbooks .paseo/plugins/
```

1. Edit a playbook and its roles under `.paseo/plugins/playbooks/`.
2. Validate it from a Paseo agent with `validate_playbooks`.
3. Open the Playbooks panel and press **Start**.
4. Watch the graph, answer gates, and inspect run history.

The [playbook-writing skill](skills/paseo-playbooks/SKILL.md) teaches agents the format and
validation rules.

### Playbooks agents across hosts

With multiple hosts configured, open **Runs → Agents across hosts**. The current host starts selected. Choose additional hosts to see their unarchived Playbooks agents together, most recently updated first. The list refreshes every minute. Select an agent to open its chat on the host shown, where navigation is available.

The status belongs to the agent. Use **Back to runs** and the host selector to check run outcomes or handle approvals. Leaving the view clears its host selection.

## Documentation

- [Overview](OVERVIEW.md) (also in [French](OVERVIEW.fr.md) and [Simplified Chinese](OVERVIEW.zh-CN.md))
- [Getting started](https://playbooks.paseo.lerenn.dev/getting-started.html)
- [Deferred start prerequisites](docs/deferred-start.md)
- [Format reference](https://playbooks.paseo.lerenn.dev/reference.html#playbook)
- [How it works](https://playbooks.paseo.lerenn.dev/how-it-works.html)
- [Project Playbooks Manager reference](https://playbooks.paseo.lerenn.dev/reference.html#project_manager)
- [Detailed notes](docs/details.md): project_manager, known limits, rate limits, profiles, global playbooks, release, permission requests
- [Design and decisions](docs/adrs/2026-11-02-design.md) (one ADR per significant decision in [docs/adrs](docs/adrs))

## Development

```bash
npm install
npm run typecheck
npm test
```

Install the local checkout, then reload the plugin:

```bash
paseo plugin install "$PWD"
paseo plugin reload paseo-playbooks
paseo plugin logs paseo-playbooks
```

See [AGENTS.md](AGENTS.md) for contributor guidance and the ADR policy, and
[Develop](docs/details.md#develop) and [Release](docs/details.md#release) for the process.

## Status

Paseo Playbooks is an actively evolving pre-1.0 plugin. It is best suited to teams that
want AI-assisted engineering workflows to be explicit, inspectable, and repeatable.

Try one small workflow. Then tell us what the factory should learn next.

This README opening is based on the README proposal in [#316](https://github.com/lerenn/paseo-playbooks/issues/316) by @noor-latif (thank you).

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
