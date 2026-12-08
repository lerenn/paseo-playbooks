# Manager role reminder on wake-ups

## Status

Accepted

## Context

Long-lived Playbook Managers may receive wake-ups after context compaction. Their initial manager protocol can be less salient when they resume coordinating a run, while wake-ups already provide the current run event.

## Decision

Prefix each queued manager wake-up and the direct reported-step nudge with a short reminder that the manager coordinates through Playbooks tools and does not perform step work or edit workspace files. Keep the full manager protocol in the manager's system prompt.

## Consequences

Manager wake-up messages repeat a small amount of role guidance, including after compaction. This is a prompt-level reminder, not an enforceable permission boundary.
