# A separate permission policy for remote step agents

## Status

Accepted

Supersedes one statement of `2026-12-28-remote-step-permissions.md`: that `permissions.on_request` and its `allow` rules
apply to a remote agent unchanged, so that the default allows its requests. The rest of that decision stands.

## Context

`permissions.on_request` defaults to `authorize`: a human who lets an agent work in their own workspace would have allowed
the request. That does not carry over to another machine, which may hold other data and other access. Whoever writes a
playbook should decide it for that machine explicitly.

## Decision

- The `permissions` block, in a playbook or in `defaults/main.yaml`, takes a `remote` block with the same two fields:
  `permissions: { on_request: authorize, remote: { on_request: escalate, allow: [...] } }`. It applies to the agents of a
  step with a `host`; the outer fields apply to every other agent, as before.
- `remote.on_request`, when it is set nowhere, is `escalate`, or `deny` when the local policy is `deny`. A remote request is
  allowed without a human only where `remote.on_request: authorize` or a matching `remote.allow` rule is written.
- The local `allow` list never applies to a remote agent. `remote.allow` needs `remote.on_request: escalate` in the same
  `remote` block.
- The blocks resolve like the outer one: `remote.on_request` is the playbook's, else the defaults'. `remote.allow` is taken
  whole from the playbook's `remote` block when it has one, else from the defaults': a playbook's own block replaces the
  inherited exceptions. A playbook `permissions` block without `remote` keeps the defaults' `remote`.
- The policy is chosen by the host of the attempt that owns the request, so a subagent counts with its step agent. One that runs on the
  plugin's own daemon gets the stricter of both policies (`2026-12-28-remote-step-permissions.md`). The
  history names the setting that was applied, and says when it was the default.
- The default is worked out when a request comes, not when the playbook loads: a run saved before this setting gets it too.

## Consequences

- By default a hosted step that asks for a permission waits for a human. An unattended run needs a `mode` that does not
  ask, or an explicit `remote.on_request: authorize`.
- A `remote.on_request: authorize` in the defaults also covers a playbook that only sets `on_request: deny`. Such a playbook
  must set `remote` itself.
- A step whose `host` is the plugin's own daemon is under `remote` too: the `host` decides, not the machine.
