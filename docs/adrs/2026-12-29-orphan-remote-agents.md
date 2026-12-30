# Archive the agents a stop of the plugin left on another host

## Status

Accepted

## Context

The plugin creates an agent on another host, then saves it in the run. If it stops in between, or never gets the answer, the agent
stays there, idle, and nothing in the run names it. Archiving the wrong agent would be worse than leaving this one.

## Decision

- Before the plugin creates the agent of a hosted step or decider, it lists the agents on that host with the labels of this run and
  this step or gate. After a restart it does so for the hosted steps that are not done, unless it is about to start them.
- An agent is archived only when all of this holds:
  - `playbooks/run` is the run asked for, which is in this plugin's store, and `playbooks/step` with a number in `playbooks/attempt`, or
    `playbooks/gate`, is the step or gate asked for. The labels are compared here, whatever the host filtered.
  - No other agent started it: a subagent is its parent's business.
  - No attempt or gate of any run has this agent of this host, and no creation for this run is waiting for its answer.
- The run's history says so (`remote_agent_orphan`). The archiving itself is saved and repeated like any other (`remoteStops`).
- A list that fails or takes over 15 seconds is skipped. It never keeps a step from starting. At most 20 agents are archived at a time.

Run ids are random, so the labels of another plugin's run do not match. An agent whose run is not in the store is never looked for, and so never touched.

## Consequences

- An agent left by a run that then ended, was canceled or deleted stays on its host.
- Someone who gives an agent of their own the labels of a running step has it archived.
