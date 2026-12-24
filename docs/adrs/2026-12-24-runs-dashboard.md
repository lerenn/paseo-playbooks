# Runs dashboard and detail panel

## Status
Accepted

## Context
The Runs screen repeated decisions in multiple lists and mixed idle pipelines with work requiring attention.

## Decision
Count each run once in the searchable dashboard. Give new decisions priority over deferred gates. Open the selected run in a side panel, using the full screen on narrow layouts. Keep project grouping and provide a separate release train filter.

## Consequences
Counters describe runs, even when several gates need review. The panel exposes each gate and follows live updates. Selection and search remain local to the screen. Existing saved grouping and expansion preferences still apply.
