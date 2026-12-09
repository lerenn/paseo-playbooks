# Route warden findings to run managers

## Status

Accepted

## Context

The routing rules in `2026-11-18-warden.md` and `2026-11-20-warden-pr-checks.md` sent findings to the Project Playbooks Manager. The Playbook Manager has the context and tools to act on findings for its run.

## Decision

Queue findings in the affected run's manager inbox and use the existing wake-up path. PR checks discover projects from runs and evaluate open PRs with a matching run. Existing `pr_checks.unowned` settings still load and have no effect.

## Consequences

Managers get findings for their own runs. Run findings still appear on the existing surfaces when their manager is unavailable. PR checks can run without a Project Playbooks Manager.
