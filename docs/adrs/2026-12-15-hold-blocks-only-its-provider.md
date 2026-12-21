# A held or paused run blocks lower runs only on the provider that holds it

Status: Accepted. Clarifies the "on the same provider" wording of decision 5 in
`2026-11-20-dynamic-rate-limits.md` and decision 4 in `2026-11-21-pause-admitted-runs-to-fit-pace.md`.

## Context

Those decisions say the work that does not fit blocks lower work "on the same provider". A run can
use several providers across its steps' role chains, while a hold or a pace pause is caused by one
provider (`rateHold.provider`, with `rateHold.kind` `headroom` or `pace`).

## Decision

- A run held for headroom or pace, or paused by the pace, blocks lower runs only on the provider
  that caused the hold or pause (`hold.provider` / `short.room.provider`), not on every provider
  the run uses.
- Lower runs that can start on another provider are not blocked by that hold and remain eligible
  there.

## Consequences

- A run held on one provider does not starve lower runs on the other providers it lists.
- Admission and pause checks evaluate blocking per provider rather than across all providers of
  the held run.
