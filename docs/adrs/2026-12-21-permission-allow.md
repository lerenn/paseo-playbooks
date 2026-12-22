# One-time exceptions to escalated tool requests

## Status
Accepted

## Context
Repeated tool gates interrupt builds (#444). ACP display text may come from a title and generic approval can select a persistent option.

## Decision
Extend the 2026-11-17 permission policy with an optional strict allow list in an explicitly escalating block. Snapshot the chosen list in each run. A local permissions block clears inherited exceptions unless it specifies its own. Match only Copilot ACP execute requests whose original full command, shell detail and explicit one-time option agree. Escalate uncertainty through the existing gate.

## Consequences
Legacy policies and snapshots retain their behavior. Other providers need independent evidence before support. Exact command text cannot constrain the working directory or the contents of scripts.
