# Let editing steps on different hosts overlap

## Status

Accepted

Extends `2026-12-28-step-host.md`.

## Context

Two steps that can run at the same time must not both edit files, since they share a checkout. Steps on different hosts
do not. A remote step cannot be readonly, so the rule kept it from running next to any local editing step.

## Decision

- The loader accepts two overlapping editing steps when they run on different hosts: two different `serverId`s, or one
  with a `host` and one without.
- Two steps with the same `serverId` are still refused, even with different `cwd`s: two paths can be the same checkout.
- The loader cannot know which `serverId` is the plugin's own daemon. When an editing step starts, or is nudged after it
  reported, the plugin reads that id from `paseo.hosts.list()`. A step hosted on the plugin's own daemon and a local
  editing step of the same run do not run together, whichever comes first: the second is refused with a message, and
  stays ready.
- If the id cannot be read, the start is refused too.
- Starts and nudges take their place in one line before they are checked, so of two at the same instant the first goes on.
- A refused start is not a failure when the plugin made it: the step stays ready, the run's history says what it waits for
  (`step_start_deferred`), and the plugin starts it as soon as the other step stops running. The manager is not told to do
  anything, and a run without a manager goes on. A start or nudge a manager asked for is refused with the same message.

## Consequences

- The two steps run one after the other in an order the playbook does not say. To choose it, order them with `needs`.
- The check covers the steps of one run, as the loader's rule does.
