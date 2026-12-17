# Show Playbooks agents across selected hosts

## Status

Accepted

## Context

The public client SDK can list agents on a chosen host. The overview RPC and run controls belong to the current plugin installation. An agent can finish while its run still needs approval.

## Decision

Offer a separate read-only view from Runs. Query selected online hosts independently once a minute while the view is open. Include only unarchived agents with Playbooks run or manager labels. Identify rows by host and agent ID and pass both to client navigation.

## Consequences

The default screen and its run controls stay local. A disconnected host contributes no rows. The SDK requires paging through unarchived agents to match several labels and arbitrary run IDs. Only filtered display fields enter the query cache. A combined run overview still requires host-targeted plugin calls.
