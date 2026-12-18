# Route on a nested playbook's outcome

## Status
Accepted

## Context
Callers were inferring merge failures from absent timing data. Expanded blocks lost their explicit result when control returned to the caller.

## Decision
Allow a dependency's declared outcome in a condition or as a whole step input, including a nested playbook. Save explicit block exits in run state. A finished block defaults to its first declared outcome, and a skipped block has no result. Reset affected results on re-entry.

## Consequences
The graph can route distinct recovery steps without a sentinel output. An older pinned graph has no existing consumers of block outcomes.
