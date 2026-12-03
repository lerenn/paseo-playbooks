# A copy-ID button in the Sidekick header

## Status

Accepted

## Context

The Sidekick is one Paseo agent per project, but its full agent id was not reachable from the pane. Run ids can already be
copied from the run cards.

## Decision

- The Sidekick pane header (next to its title) shows a small button, `ID <first 7 chars>`, that copies the agent's full id with
  the host's `copyText` (the helper the run cards already use; `navigator.clipboard` is banned in `client/` by the mobile audit).
- After a copy the button shows a check icon and "Copied" for 1.5 s; a failed copy raises an error toast. Its accessible label is
  "Copy ID" (en/fr/zh).
- No agent yet for the project: the button is not rendered.
- The button keeps a 28 px minimum height with an 8 px hit slop, and uses React Native primitives only.
- Logic (what is copied, the label state) lives in `client/sidekick/copy-id.ts` and is unit-tested.

## Consequences

One more control in the header; no change to the server, run state or tools. Other agent surfaces are untouched.
