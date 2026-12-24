# Require a host capability throughout a run

## Status

Accepted

## Context

Some steps need evidence that only the host can supply. A host extension may
be missing after a restart. A script must never inherit an ambient tool or a
credential to compensate for a missing extension. The host also needs a point
at which to reserve a reviewed action before the first worker attempt is saved.

## Decision

A standalone, caller-managed playbook can declare
`capability: { required: artifact-reader }`. A trusted project policy can
require the same capability independently. A declaration names a dependency
and grants no permission. Require an exact match across the policy, definition,
reservation and saved run. Refuse conflicting or missing evidence before
provisioning, starting work or exposing a new pending gate.

The server accepts an optional capability factory. The factory supplies
admission, settlement and the current evidence check. The host must bind the
original request, caller, workspace and generation, and verify any persisted
attempt receipt before dispatch or recovery. A failed save after a successful
claim leaves the claim spent. Only the host can reconcile the discrepancy.

Save a refused preparation as a failed launch under its original request ID.
Dismissing the failure hides it from the overview and preserves the record.
If preparation was interrupted, the claim may already have been consumed.
On restart, record that recovery is required and leave the claim untouched.

For a selected local script the host may provide a private duplex channel on
descriptor 3. The script can send one bounded JSON request at a time. The
owner verifies the exact operation, commits a durable reservation, and
confirms the result before delivery. No provider, credential, tool registry or
listener is part of the default entry.

## Consequences

Older runs without the optional fields keep their ordinary execution path.
The reservation and run store the requirement. A protected attempt may also
store a receipt digest. Unavailable or stale evidence holds work through
restart. An older reader cannot enforce this contract. Drain or isolate marked
runs before downgrading.

The host must supply protected storage, process isolation, independently
measured scripts and a trusted interpreter. The pipe checks child exit and
closure. It cannot certify the termination of arbitrary descendants or provide
durable replay protection on its own.
