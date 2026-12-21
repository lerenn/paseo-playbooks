# Bound admission to a fan-out at run time

## Status

Accepted

## Context

A planner can propose more work than a user authorized, and its capacity snapshot can be stale. A manual addition can bypass a project recheck.

## Decision

Add optional `fanout.admission: { limit_input: slots, keys_input: candidates, manual: false }`. The step resolves a declared input once per attempt and persists its positive integer value, bounded by `max_active`. Initial lists, refill results and manual additions share the limit on pending, starting and running children. Reject an oversized list as a unit. The default allows manual additions. Setting `manual: false` reserves admission for the initial list and the refill playbook.
The optional keys input fixes a unique set of allowed keys for the attempt. Refills stop once every key has been admitted. In this mode an item that never started also triggers a pass when configured for every ending. The parent still reports that failure. Reopening an original child reacquires a slot under the parent lock. A separate replacement could change the admitted inputs, so bounded fan-outs refuse that operation.

## Consequences

Older runs retain their static concurrency and queuing behavior. Keys stay unique within the fan-out. A project must still check authorization, validate candidates and prevent duplicate work across independent runs. The new options neither grant approval nor serialize unrelated pools.
