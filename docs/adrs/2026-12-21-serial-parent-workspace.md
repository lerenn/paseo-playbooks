# Serial fan-out in the parent workspace

## Status

Accepted

## Context

A managerless dispatch loop can revisit one card many times. Creating a workspace
for every visit and refill separates the runs from the checkout they need.

## Decision

Opt in on the fan-out step with `workspace: { mode: parent }`. The parent
waits while a single child or refill uses its workspace. Keep separate run IDs,
parent links, admission, permission policies and stop conditions. Never grant
an unrelated run access to the occupied workspace. Reject conflicting isolation,
launch and workspace requirements instead of falling back to another checkout.

## Consequences

Use this only for trusted sequential work in one checkout. The single workspace
limits parallelism even when the fan-out ceiling is higher. Runs using the parent
cannot archive it. Without the option, children and refills still get new workspaces.
