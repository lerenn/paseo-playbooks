# Profile-local resources for roles

## Status

Accepted

## Context

Role allow lists depend on provider discovery. Putting workflow helpers in workspace
skill directories advertises them to unrelated chats and mixes profiles.

## Decision

Resolve `skills.include` and `commands.include` from the directory owning the
role. Merge defaults with role declarations. Pin a digest of each resource in
the loaded role, including supporting files. Before dispatch verify the run
checkout against that digest. Give step and gate agents a short index with
paths for on-demand reads. Keep ambient skill policy separate. The full validation and listing views expose the selected names in `roleResources`.

## Consequences

Profiles can reuse names. No provider registration or automatic execution is
needed. Missing or changed resources block dispatch until restored or a new
definition is loaded. A digest checks the checkout at dispatch and does not
isolate the filesystem. Existing runs without resources continue unchanged.
