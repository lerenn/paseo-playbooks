# Recognize the adoption observation block in planning mode

## Status

Accepted

## Context

The [planning-only decision](2026-12-17-planning-only.md) recognized a direct dependency from investigation to adoption. A workflow that verifies fresh PR observations also depends on the verification step of a read-only observation block.

## Decision

Recognize this second shape when the inventory, read and verification steps form the expected chain and the adoption check consumes its facts and receipt. Preserve the existing direct shape. Keep every observer and the adoption script pending for the entire restricted run. Only investigation and plan review may start.

## Consequences

Planning can still hold an existing PR before any reads and hold a new plan after review. Normal execution still requires the observation. The restriction continues to reject unknown intake paths and workflows that lack an adoption check.
