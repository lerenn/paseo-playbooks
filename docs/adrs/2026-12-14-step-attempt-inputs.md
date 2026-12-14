# Bind step inputs to an upstream attempt

## Status

Accepted

## Context

Downstream steps can use declared outputs but cannot read the engine's attempt number.
Evidence tied to a particular execution needs that number and the accepted outcome.
A goto retains attempt history, so reading the most recent historical attempt can
bind a consumer to the wrong pass.

## Decision

Map a step input to a single reference under `steps.<id>.attempt`. Its `number` field
is a number and `outcome` is the accepted outcome string. The producer must be a role
or script dependency, or a main-flow role or script read by an after-task. A singleton
batch can only reference its own stage. The references are available through the
consumer's declared inputs.

Record the step's loop counter on each new attempt. Expose both fields only for a
settled step whose latest attempt has an accepted outcome and the same loop counter.
A skipped, unsettled or untracked attempt supplies neither value. A saved attempt
without a recorded loop still loads and supplies neither value.

## Consequences

Consumers can distinguish missing evidence from an attempt number or outcome.
Attempt history and existing output and outcome sources retain their semantics.
