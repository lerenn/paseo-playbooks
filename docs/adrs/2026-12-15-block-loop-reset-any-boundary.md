# A block's loop counters reset on any boundary crossing or after the block completed

Status: Accepted. Supersedes `2026-11-09-block-loop-reset.md`.

## Context

`2026-11-09-block-loop-reset.md` reset a block's loop counters only when a `goto` entered the block
from outside it. Two cases kept stale counters: a `goto` that exits a block (source inside, target
outside) and later returns to it, and a block whose pass is already finished (all its steps
completed or skipped) that the flow reaches again through a `goto` landing before it, not inside
it.

## Decision

- A `goto` that crosses a block boundary resets the block it enters or leaves: when the source is
  inside a block and the target is outside it, the loop counters and granted loop-limit
  allowances of the transitions inside the block left behind are reset to 0. Nested blocks are
  covered.
- A block whose steps are all done (completed or skipped) is reset on the next `goto`, even when
  the `goto` does not enter that block.
- A `goto` inside the same block, to a block still in progress, never resets it.
- The rest of the original decision stands: the outer transition's own counter is not reset,
  `run.loopTotals` keeps the cumulative counts, and `{{ loop }}` / `when: { loop }` are unchanged.

## Consequences

- `max_loops` inside a block means "per pass" both when the block is re-entered from outside and
  when a loop exits the block and later returns to it.
- A completed block reached again after a `goto` starts from zero counters.
