# Offline continuation model

Run `npm test -- offline/continuation` with Node 22.13 or later. This directory
is outside the plugin package. It registers no hooks, starts no timers, calls
no provider and never changes a run. Use only synthetic inputs and a local,
disposable SQLite file. The tests use two connections and reopen the database
to exercise interleavings and process recovery.

## Reading an observation

- `workflow(run)` projects an engine-validated snapshot. The engine owns every
  decision, delay, report and step transition. The model accepts a quiet
  external caller, an isolated worktree and a human wait, a drained manual
  pause or a future persisted delay. It supports one automatic agent step at
  a time. Parallel ready steps, script recovery and ambiguous waits stay out.
- `conversation(...)` uses the same protocol without importing the engine.
  Only a new durable user turn can create demand. A stopped turn requires
  explicit settlement and quiet children. An unresolved close is unsafe.
- `assess(snapshot, now)` explains residency with `resident`, common safety
  failures with `veto`, and logical execution blockers with `holds`. Time is
  synthetic milliseconds. The ten-minute observation grace starts at the
  latest activity, including deferred gates. Eligibility has no side effects.

## Reconciliation

The hypothetical host authenticates the consumer, agent, caller, provider,
route, workspace incarnation, watches and checkpoint. It supplies one
consistent, current observation under an uninterrupted barrier. The session
and tree identities cover native thread, account and format, transcript,
checkout, dirty files, mounts and all retained storage. The inventory includes
other consumers and daemon writers. `retired` certifies the original writer
has stopped and its data is safely retained. `cycleValid` must stay false
after any uncontrolled arrival, safety stop, cancellation, ownership loss
or break in fencing, including changes between observations. A new park
requires a new cycle ID.

The host advances the observation revision on changes to the fenced cut.
Recording the binding and reporting the restored identity do not advance it.
Provider term is independent of route, owner and admission leadership. The
host verifies logical admission and the approval reference against the exact
action, scope, revision and expiry on every read. Watch identity covers
targets, filters and modes. The event cursor comes from the current durable
source, never a notification. No new subscription is created.

1. `park` records an already retired checkpoint. One live cycle is allowed
   per workspace in the journal. Competing consumers must stay resident.
2. On startup, periodic reconciliation or a hint, read the current source
   with `reconcileAll` or `reconcile`. Preserve the original consumer and
   decision fingerprints. An eligible transition creates a stable request
   and eligibility time. Uncontrolled `demand` permanently withdraws it.
3. `reserve` records conditional capacity only. The storage authority alone
   verifies restoration and binds a writer. Its raw JSON lookup returns
   `bound` with the exact receipt, `absent` only after durably fencing that
   unbound request, or `unknown`. Uncertainty holds the reservation. A lost
   reply is recovered only by lookup. Provision and grant use the same
   receipt. A grant is historical evidence, never authority to send.
4. `claim` rechecks the grant and restored agent and session. Only the caller
   that persisted the claim receives a single-use function. It rechecks
   current evidence and returns a simulated operation ID. It sends nothing.
   A crash loses this right. Reconcile only the original destination receipt.
   Even a negative reply cannot recreate a send right.

This is a conservative single-host model. Withdrawn reservations with no
fenced absence, inconsistent proofs and ambiguous effects need explicit
resolution. A scheduler, physical retirement, host authentication, an
atomic link to actual workflow state, durable watch delivery, cold history
and exactly-once destination effects require independent implementation and
verification. The fixture describes a wire contract only.

Storage classification belongs to the provider. A checkpoint needs an
affirmative retention attestation. Preserve everything by default. A provider
may attest that only independently verified rebuildable data is disposable
after checking inventory, isolation and reproducibility. Essential, ambiguous
or mixed content must remain intact. Missing evidence vetoes return. The
workflow never classifies files, prunes bytes or counts released capacity.

The workspace owner, workflow manager and restored agent are distinct
identities. Before reservation, a temporary admission hold removes the offer
and preserves the logical wait and its age. A new observation can issue a
fresh offer. After a claim, an unresolved send requires lookup or manual
escalation, even if the process died before actually sending. An admission
leadership change fences volatile rights independently of provider term.
