# Expose a step's attempt number and outcome as step inputs

## Status

Accepted

## Context

A playbook can pass a step's declared outputs to a later step, but not the engine's own
record of the step's latest attempt. A downstream step needs the attempt number and outcome the engine actually
ran to bind evidence and sealing; a value self-reported in a step output is not trusted. A prompt's `attempt` is only the current
step's own attempt.

## Decision

Allow `steps.<id>.attempt` (number) and `steps.<id>.attempt_outcome` (string) as step input
sources. The referenced step must be an ancestor of the consuming step (directly or
transitively); when it has a `when` condition, the consumer must have the same `when`, so a
skipped step's attempt is not read. Existing outputs and outcome semantics are unchanged.

## Consequences

Playbooks can bind a downstream step to the engine's attempt without new dependencies.
Skipped or failed steps expose their real attempt and outcome, and a missing or
non-ancestor reference is rejected at load time.
