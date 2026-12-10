# Reuse step agents on re-entry

## Status

Superseded by 2026-12-10-default-agent-reuse.md

## Context

A loopback can ask an author to revise work after an independent review or a human gate. A fresh agent has to reconstruct the previous attempt's decisions.

## Decision

An agent step can opt in with `role: { name: author, reentry: { reuse_agent: true } }`. A goto into that step starts a new attempt. The runtime can send its prompt to the latest idle agent of that run and step if its workspace, execution environment and agent configuration still match. When reuse is unavailable, the runtime starts a fresh agent and records the reason. Both receive the current inputs, latest saved outputs and any transition feedback.

Reports for opted-in attempts must include the attempt token from the prompt. The token is checked against the current attempt when saving a report. Run files without the new fields still load.

## Consequences

The latest session of an opted-in step can remain open until its run or after-task ends. The usual archive policy applies when an attempt replaces the session or the flow ends. Other steps, including reviewers in the same graph, use their own sessions.
