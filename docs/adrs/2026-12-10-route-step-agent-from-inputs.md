# Route step agents from declared inputs

## Status

Accepted

## Context

A playbook can use a prior step to select a provider, model and thinking option for its next role.

## Decision

An agent step may declare `role.route` with provider and model strings and an optional thinking string. These fields accept templates referencing declared step inputs. The plugin resolves and validates the target when the step starts, using the same model checks as an explicit start_step override.

## Consequences

The route follows the step's existing input wiring. An explicit model override takes precedence, and a resolved route pins the target for that attempt. Existing static agent settings remain available.
