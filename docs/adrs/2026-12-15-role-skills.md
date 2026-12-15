# Scope skill instructions to a playbook role

## Status

Accepted

## Context

Ambient skills can describe a whole workflow that conflicts with a single step.

## Decision

Resolve the skills block from defaults and role.yaml when loading each role. Store the
effective list on the role in the run so retries and gate deciders see the same policy.
An omitted policy leaves existing projects unchanged. Role names extend the default list.

## Consequences

The plugin SDK has no skill discovery filter. The system prompt guides agents while
the provider may still list skills and their files remain accessible.
