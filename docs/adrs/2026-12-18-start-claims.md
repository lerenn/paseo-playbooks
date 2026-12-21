# Claim a project work key before starting a new workspace

## Status

Accepted

## Context

Exact launch retries are already idempotent. Two callers can also request the same underlying work with different inputs, such as a batch ID, or through different entry points. Those requests must keep distinct scope and ownership.

## Decision

An optional `start.claim: { group: delivery, input: ticket }` on a playbook with start prerequisites names a required string input. Its trimmed, case-insensitive value and group define a key within one daemon project. Check saved runs, workspace reservations and undismissed launch jobs. Reserve the key synchronously before provisioning and release the temporary reservation on failure or once a saved record takes over. A competing start gets the owner's ID and cannot silently adopt its scope. Exact replay and explicit duplicate overrides retain their existing handling.

## Consequences

Only definitions declaring a claim participate. A terminal run releases its key. Restarting it must reacquire the claim. A bounded child also needs its original live parent and a free slot. A blocked launch keeps its claim until dismissal. This mechanism neither synchronizes different daemons nor supersedes workflow checks on older pinned definitions or related external artifacts.
