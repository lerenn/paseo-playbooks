# Answer a remote step agent's permission requests

## Status

Accepted. Which policy applies is superseded by `2026-12-28-remote-permission-policy.md`; the rest stands.

Extends `2026-12-28-step-host.md`.

## Context

The daemon's permission hooks fire only for agents of the plugin's own daemon, so a remote step agent that asked for a
permission waited for someone to answer on its host. `respondToPermission` sends the answer and returns: it does not say
whether the host received it.

## Decision

- While the plugin waits for a remote turn and the agent stops for a permission, it reads the agent's
  `pendingPermissions` on its host and gives each request to the same code as a local one: a policy, its `allow` rules and
  `permission` gates (which policy: `2026-12-28-remote-permission-policy.md`). The answer goes to the agent's host.
- An answer counts once the host no longer lists the request. Reads that fail while the plugin checks that are made again. When
  the host still lists the request after some seconds, nothing is recorded as answered. When it cannot be asked at all, the
  decision is recorded with who took it and "sent, not confirmed by the host", since the agent may have acted on it; if the host
  turns out to have the request still, the same answer is given again (`permission_answer_repeated`). One approval is worth one
  request: as soon as a read shows that the request is gone, the answer is forgotten, and a later one that looks the same opens a new gate.
- The gate of a hosted request says on which host it runs, and in which directory: the one the request gives, else the step's, and which of
  the two. Every other field of its `input` and `detail` that the usual text leaves out follows, as JSON on one line. One that cannot be written
  out leaves only `deny`. (A gate of a local agent is unchanged: it does not show a directory the request gives.)
- A gate shows a request whole, or up to 20000 characters: then it shows the start and the end, says how many characters are missing, and
  offers `deny` only. A padded command could otherwise hide its end from the human who allows it. The request can still be
  answered in the agent's conversation on its host. `authorize` reads no gate and is unchanged; `allow` rules are compared with the whole
  command. (A gate of a local agent shows its details whole, whatever their length.)
- An answer is for what was shown, not for an id: the host chooses the ids and may use one again. The gate keeps a fingerprint of
  the request (its name, title, description, input and detail). A request that no longer matches gets no answer: its gate closes
  and a new one shows what the agent asks for now. The same request raised again after its answer is a new one too. (For an
  agent of the plugin's own daemon, an id that comes back is still not shown, as before.)
- What is decided holds for one request: a run, step, attempt, host, agent, request id and fingerprint. Hosts choose their ids, and two may
  choose the same: an answer that one host never confirmed is not given to another, each request has its own gate, and an event of an
  agent on this daemon does not close the gate of one elsewhere. The gate keeps the host (`permission.serverId`); one saved before that
  counts as its step's.
- One attempt may raise 50 requests that need a human, and 2000 that a policy answers, its subagents' included. After that the
  step fails and its agent is stopped: they would fill the run and wake people without end. A request counts once, when its gate opens, the
  manager is told of it, or a policy answers it: not when it is seen again, nor after a restart. (A restart forgets how many a policy answered.)
- A gate of a remote agent is answered on the host first and decided in the run after. If the host does not confirm, the
  caller gets an error, the history says so (`permission_unanswered`) and the gate stays open. A local gate keeps its
  order: decided, then answered.
- Reading the host takes time, so everything a local decision checks in one mutation is checked again in the same turn as
  the answer is sent: the caller still manages the run, the gate is still open, the run and the step still wait. After
  that the decision is recorded whatever changed, since the agent has it.
- A request that is not pending any more on the host is never answered. That holds after a restart too: the host's list,
  not the plugin's memory, says what is left to answer.
- A gate stays open while its host cannot be reached, and the step is not given up meanwhile (its own timeout still
  applies): an agent that waits for a human has no work to lose. This holds for a request of a subagent too, whose step agent may be waiting
  for it: the gate keeps the step agent it counts for (`permission.root`). The gate closes when the host says the request is gone, or
  when the step stops waiting for that agent.
- The wait on the step agent does not report its subagents. While it runs, the plugin lists the agents of its project on that
  host every 15 seconds, follows `paseo.parent-agent-id` up to 10 levels, and handles their requests in the same way: same
  policy (`permissions.remote`), gates on the same step, one answer each. Their gates close with the step agent's turn. A
  gate saved before it kept its step agent, and which names another one, is a subagent's.
- An agent on another host may start one on the plugin's own daemon. Its requests are raised and answered here, by the stricter of the
  local policy and `permissions.remote` (`deny`, then `escalate`, then `authorize`). Only a label it carries says who its parent is, so
  the label may cost it rights but never give it any. When both policies ask a human, an `allow` rule must be in both lists. The same holds
  for a subagent when the step's `host` is the plugin's own daemon; the step agent itself follows `permissions.remote` alone. Their
  gates are marked `permission.here`.
- Questions, plans and mode changes stay with a human, as for a local agent. The manager is told once to have them
  answered on the host.

## Consequences

- Without a `permissions.remote` block, a remote request goes to a human (`2026-12-28-remote-permission-policy.md`).
- Looking for subagents' requests costs one list of the project's agents on that host every 15 seconds while the step runs.
  A subagent in another project of the host, or beyond the first 1000 agents, is not seen.
- Whether an agent is a subagent is that host's word: its parent label. An agent there that labels itself so gets the answers
  `permissions.remote` gives, as the step agent itself does.
- If the plugin stops between the host's confirmation and the record, the gate closes as "the request no longer exists":
  the answer was given once, but the run does not say by whom.
