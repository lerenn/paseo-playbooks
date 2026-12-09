# Structured progress from script steps

## Status

Accepted.

## Context

Script checks already report a JSON object on the last stdout line. Exit 75 with `script.poll` keeps
an attempt running and saves its output as `lastMessage`, but previously skipped JSON result parsing.
Text such as “3/8” is useful output, not a structured value the overview or graph can draw as a bar.
Progress must survive daemon restarts without changing existing scripts or the polling protocol.

## Decision

- Add optional `progress: { done: number, total: number, label?: string }` to that same final stdout
  JSON report, on any exit code, including 75. Parse once per finished check. An exit-75 poll only
  updates progress; its outcome, summary and outputs still do not complete or report the step.
- Accept only finite numbers with `done >= 0` and `total > 0`, including fractions. Cap done at total.
  A supplied label must be a string; truncate it to 80 UTF-16 code units. Invalid progress is ignored
  without failing the check or logging script-provided data. Plain text and malformed JSON remain
  plain output, and stdout/stderr tails and all existing exit-code semantics are unchanged.
- Save the latest valid value on the step attempt in the atomic run snapshot. Old attempts default
  to null. Missing or invalid updates retain the previous value. Retries and loop-backs start fresh
  attempts. Completion retains the final value rather than inventing 100%.
- Include each step's latest-attempt progress in run summaries. Active scripts get a slim bar and
  `done/total · label` under their overview status; parallel scripts get separate bars. The graph
  node and step details show the same bar with a percentage, even after completion. Reuse themed
  React Native primitives and semantic colours; no dependencies, new panels or YAML fields.

## Consequences

Authors opt in with one report field, including on polling checks. Existing scripts behave as before.
A report must fit the existing final 4000 stdout characters, and progress changes only when a check
exits, not during a long-running process. Run snapshots and overview responses grow by one small
optional object per attempt or step. A count can move backwards when the script reports less work;
last value wins rather than enforcing monotonic progress.
