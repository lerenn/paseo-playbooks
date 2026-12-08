# Run workspace archiving outside the main tick

## Status

Accepted

## Context

A slow Paseo workspace archive can hold up the tick that advances runs and gates.

## Decision

Run the automatic archive phases in their own single-flight loop. For run-based archives, bound the wait for Paseo and persist a timed-out request with its originating run and archive policy. Before resending, check that the workspace still exists and repeat the archive safety checks against current state. Drop a retry if the run no longer owns the workspace or if it now has active work.

## Consequences

The tick can advance other runs while Paseo processes an archive. Archive verification survives plugin reloads, and a delayed retry can leave a workspace available when its use has changed.
