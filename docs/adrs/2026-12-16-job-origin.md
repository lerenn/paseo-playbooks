# Job origin and notifications

## Status

Accepted

## Context

Detached jobs can outlive their originating run.

## Decision

Snapshot the source playbook and manager alongside the existing run and step identifiers. Pipeline and responsible batch managers can send a job-specific update to the original conversation. Resolve older jobs from their source record when possible.

## Consequences

A notification has a delivery result and leaves follow-up obligations unchanged.
