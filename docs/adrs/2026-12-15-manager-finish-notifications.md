# Report manager work to Paseo

## Status

Accepted

## Context

A manager can finish a turn while a step keeps running. The daemon cannot infer this from its own agent subscriptions. Each handoff can wake someone who only needs to act at a gate.

## Decision

Use the optional server.setAgentWork hook, keyed by run ID. Replay persisted runs at startup and update the registration after each stored change. A gate in Needs you takes priority over parallel work. Release the registration when work stops or the run is removed. The daemon owns cleanup on plugin exit.

## Consequences

Older hosts keep their notification behavior. This adds no persistent state or polling. A plain-text question without a gate during ongoing work is indistinguishable from a progress message. The hook changes delivery of ordinary finish events and never sends an extra notification.
