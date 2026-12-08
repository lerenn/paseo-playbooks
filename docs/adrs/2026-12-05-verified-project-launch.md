# Verify project launches before starting their manager

## Status

Accepted

## Context

Project Playbooks Managers sometimes created a second visible workspace to get a trusted base checkout. A cold sandbox could then hold the run's first Codex process past its startup deadline, leaving a workspace and reservation without a manager.

## Decision

When a Project Playbooks Manager omits `workspaceId`, fetch the project's origin default branch, validate the playbook at the resolved commit, and pass that commit to Paseo for the one run workspace. Use the normal workspace terminal launch hook to wait until a process in its configured execution environment can read that commit. Close the temporary terminal, create one manager without a prompt, save the run and its kickoff, and send the kickoff without a provider history reload. A private run worktree uses the same verified commit. Pending kickoffs are retried by the manager watchdog, including when optional nudges are disabled.

## Consequences

Paseo owns workspace creation and terminal launch, including sandbox routing. Playbooks owns verification, the reservation and its manager. A readiness failure keeps the workspace for the same-input retry. An uncertain manager creation requires inspection and the existing launch recovery tool. While workspace creation is unacknowledged, the plugin saves the exact daemon creation request and its idempotency key before sending it. An identical request can replay the saved creation while origin is unavailable. On a create error, use the same request after fixing the reported cause so Paseo can retry with the same workspace identity. If the saved request itself is invalid, an operator must reconcile the daemon creation receipt and workspace registry before discarding it. Workspace metadata blocks another identical launch after plugin reload when no run was saved. It binds the reservation to the request fingerprint and original commit so explicit recovery can verify readiness again before creating or reusing its manager. Explicit recovery adopts the workspace without opting it into automatic archival. The daemon needs Git read access to origin, and the workspace execution provider needs a working terminal launch hook. Explicit workspace bases remain available for intentional branch or in-place starts.
