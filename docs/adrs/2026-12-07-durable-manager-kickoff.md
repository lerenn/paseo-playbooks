# Durable manager kickoff for standalone launches

## Status

Accepted

## Context

The managed standalone launch sends its first prompt when creating an agent. The provider can report an ambiguous failure before the manager calls the tool that records the run. The ordinary launch held its identity only in memory. A plugin reload could then lose the connection between the manager, workspace, and original inputs.

## Decision

Record the launch identity on the workspace and in a host-side receipt before the first prompt can be dispatched. Give the manager the matching identity. The receipt contains a hash of the resolved launch inputs, alongside the run and workspace identifiers. A matching receipt blocks an ordinary repeat start until the run is recorded. An explicitly requested duplicate gets a separate run and receipt.

If the original manager eventually starts the run, use the reserved identity. Explicit recovery may attach the matching idle manager and create a paused run. It sends no prompt and the scheduler cannot start steps before a human resumes it. Recovery refuses to create a manager while the prior kickoff is unconfirmed, including when a manager is absent from the daemon listing.

## Consequences

The receipt also covers loss of the agent creation response. The operator can inspect the identified workspace, confirm its agent state, and explicitly recover a paused run for review. Existing steps and prompts are never replayed by this recovery path. Verified project launches and fan-out retain their existing paths.
