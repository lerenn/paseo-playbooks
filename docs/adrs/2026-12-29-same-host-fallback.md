# A step on another host falls back on that host only

## Status

Accepted

## Context

A tier with a `host` could have one target. When its provider ran out of tokens the step went to the manager, although the same host
often has a second provider. The usage readings and the exhausted marks of a run were those of the plugin's own daemon.

## Decision

- A tier may list several targets with a `host` when every one names the same `serverId` and `cwd`. Anything else is refused when the
  playbook loads. Another `cwd` is another checkout, where the work done so far is missing.
- The targets are used in order, as locally: the first one neither marked nor over `providers.usage.threshold` starts, and an attempt whose
  provider runs out moves to the next without using a retry. The new agent is created on the host of the attempt, and told what the
  one before it was. There is no path from here to the plugin's daemon or to a third host.
- The usage is read on that host (15 seconds at most, kept 45 seconds), and only when there is a choice to make. When it cannot be read
  or makes no sense, nothing is skipped.
- Marks are kept per host in `run.hostExhausted` (`{ serverId, target, at }`). `run.exhausted` stays the local daemon's, and neither is read
  for the other. The field is absent until a host runs out.
- `on_exhausted: wait` works, also with one target. A reset date is the host's word, so no wait is longer than 7 days before
  the targets are tried again, and none is shorter than a minute, whatever the host or `exhausted_for` say. A waiting step cannot be nudged without a model: its agent has no tokens, and the restart would meet it at work.
- If the next agent cannot be created, the step fails with both reasons in its report.
- With `role.route.host`, the other targets of the tier apply only when the tier names that same host.

`providers.fallback` does not apply. It names providers, models and modes of the plugin's own daemon, for every step of every
playbook; nothing says that a host has them, or that its accounts may be used for this. The targets for a host are written in its tier.

## Consequences

- A lost connection is no reason to fall back: the step fails and is retried on the same host, as before.
- Quota pages list the marks of the local daemon only.
