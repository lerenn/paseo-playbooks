# Acknowledge queue admission separately from delivery

## Status
Accepted

## Context
Detached submissions inherited the destination's normal outcome, sometimes named shipped, while the pipeline was still waiting.

## Decision
A handoff with `receipt: true` acknowledges admission as `queued` with `pipeline_id` and `job_id`. On recovery the source attempt can recover the same receipt from a persisted detached job. The pipeline remains authoritative for settlement.

## Consequences
Existing handoffs keep their previous interface. Receipt users can track a job after the source run closes and must verify actual deployment independently.
