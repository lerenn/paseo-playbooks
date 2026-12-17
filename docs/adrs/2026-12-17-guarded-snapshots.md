# Protect guarded run snapshots from older writers

## Status

Accepted

## Context

Older schemas discard unknown attempt or run fields. An unrelated write
could erase a restriction, an outstanding rejection or pending cancellation
cleanup. A format flag inside an otherwise readable file cannot stop an
already running writer from replacing it.

## Decision

Keep ordinary runs in their existing files. For planning restrictions,
automatic retrospective suppression, pending cancellation cleanup and
review evidence, publish a nonempty directory at the original file path.
An older store cannot read the directory as JSON or rename a file onto it.
Capture the original inode with an exclusive hard link before reading any
bytes. Verify the previous file digest before publishing the
directory. Preserve the source bytes of existing guarded files on upgrade.
Refuse review receipts, rejections and blocked review history before
normalization or repair until a reader enforcing those decisions is present.

The authoritative record is `<id>.json/snapshot.v1`, a SHA-256 line and the
exact JSON bytes. Serialize its replacement under `writing` and compare
the previous digest before atomic rename. Never fall back to `previous`.
Fail closed on an interrupted transition, checksum mismatch or unknown
format. The checksum detects damage and stale writes, not malicious edits.

## Consequences

Use a single dispatcher and a filesystem supporting same-directory atomic
rename, hard links and exclusive creation. Before switching versions, drain and revoke
the previous writer's dispatch access. A file boundary cannot recall an
external call. Preserve unacknowledged calls for reconciliation.

After the first guarded write, recover with a verified compatible artifact
against the latest committed store. A downgrade can hide active work. Keep
the original data intact. Test recovery offline from a separate copy of the
entire data directory, including logs, queues and subscriptions. Compare
run IDs, owners, attempts, pins, gates, histories, guards and cleanup before
allowing dispatch. Any skipped or unexpected record blocks resumption.

If a writer failed with a `writing` directory, preserve all files. With
exclusive ownership verified, copy only the committed `snapshot.v1` for
that run to a fresh recovery directory, verify its digest and compare its
receipts with the expected history. Never use `writing/next` as a commit.
A sibling `.json.captured` or `.json.fencing` marks an unresolved first
transition. Retain all
generations and reconcile their origin and commitments before proceeding.
Never replay an ambiguous effect or restore an older unguarded generation.
