# Monitor a whole run with one watch

## Status
Accepted

## Context
Two subscriptions per child exhaust a specialist's twenty subscriptions before an eleven-item pool finishes. Events can be coalesced or dropped and children can arrive after setup.

## Decision
Add an optional run tree filter to subscriptions and replay. Capture ancestry at emission from saved parent and pipeline links, restricted to the same project. A batch view of get_run installs an optional idempotent idle watch before reading current state. It summarizes a page of runs, pending gates, queue entries and outstanding pipeline obligations. The new view leaves manager messages untouched.

## Consequences
The snapshot is authoritative for local execution. Events prompt reconciliation, including after a missed sequence. Existing subscriptions remain unchanged. A source does not watch unrelated pipeline work when it hands off a job. Release watches the destination pipeline independently.

A reservation can precede its workspace. Watch a saved launch by ID before returning the pending state.
Emit launch transitions and batch status or hold changes separately to retain the existing scope of run events.
Use the main completion boundary when reporting outcomes, even after a retrospective.
