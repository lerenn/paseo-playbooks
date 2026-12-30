# Open a remote step's agent on its host

## Status

Accepted

Extends `2026-12-28-step-host.md`.

## Context

The panel opened every step agent by id on the current host. The id of a remote step agent means nothing there.
`navigation.openAgent` takes a `serverId`.

## Decision

- The panel reads the host from the attempt (`attempt.host.serverId`, already part of the listed run) and passes it to
  `openAgent`, through the same online check as the "Agents across hosts" view.
- The hosts are those of the app, not of the plugin's daemon. When the app is not connected to the step's host, a press
  on the graph node opens the step sheet, which names the host and says that the conversation cannot be opened. The local
  host is never tried with that id.
- The step sheet names the host a step runs on.

## Consequences

- A host connected to the daemon but not to the app shows as not connected.
- The live "needs permission" state of a graph node still comes from the current host. A remote step shows its
  permission gate instead.
