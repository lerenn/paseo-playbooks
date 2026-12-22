# Read-only discovery for a designated step attempt

## Status

Accepted.

## Context

An investigator may need to compare two views of a tool inventory. Incomplete pages, stale results and ambiguous connection identities can hide differences. Playbook authors and model output cannot select a server or authorize discovery.

## Decision

The default plugin contributes no discovery tool. A trusted host build can supply a `DiscoveryHost` to `createPlaybooks`. Its synchronous policy binds aliases to opaque connection IDs and monotonically increasing binding revisions for one project, workspace, run, playbook, step and attempt. The host must authorize the actual execution independently of repository content, revoke stale bindings, and increment the revision on any mapping or credential change.

The host opens a session during agent creation. The runtime reserves an agent ID for the first open of an approved step. A reservation permits attachment only. On each call, check the exact active assignment and current workspace project before and after the provider read. A replaced agent or an old attempt cannot reuse the capability. No new provider permissions, language features, general run controls or agent-visible configuration are needed.

The sole input to `discover_mcp_tools` is `connectionAlias`. The provider must perform a fresh authenticated list, follow all cursors to a terminal page, reject discontinuities and repeated cursors, and derive both inventories from that same complete listing. It must never invoke listed tools or change access. The step checks the v1 envelope, UTC time, identity, terminal page count, totals, identifiers and structural schemas. Limits are 20 seconds, 1 MiB, 50 pages, 512 unique names per view and schema depth eight.

## Consequences

The tool returns validated structured data. Consumers must treat every identifier as untrusted. Human-readable annotations and arbitrary upstream errors are excluded. Both views retain true, false and absent read-only hints. Version 1 has no independent semantic provenance, so semantics must be unknown. Inventory membership grants no access.

Existing tool policy still applies. Session reuse across attempts requires a fresh authorized open for discovery. Missing authority or malformed evidence leaves the step without evidence. The host owns transport, authentication, pagination and caller-independent policy. The client cannot reconstruct cursor history from the final response.
