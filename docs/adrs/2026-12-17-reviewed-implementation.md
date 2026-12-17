# Verify human authorization independently of plan reviews

## Status

Accepted

## Context

A gate can be answered through a relay. Its display name and channel cannot establish
who authorized the work. A reviewer can approve a copied decision or forget a previous
rejection when a loop returns to the same step.

## Decision

Guard the direct successors of agent reviews with both `approved` and `revise`
outcomes and both `plan` and `verification_map` inputs. Use the compiled graph so a
nested block and a standalone definition use the same check. Require one implementing
agent and one such reviewer. A skipped implementation stays skipped.

The host can supply a synchronous `RunStore` review authority. The reader must authenticate
the unique original human events and return current policy, independently authorized
actors, reviewer identities, revision, reciprocal blocker, expiry and revocation state.
It must match the recorded gate transcript against its own source and independently
parse both maps, verify the limits and return every unverified criterion and environment.
Bind those checks to the exact authorized material using `materialHash`. Digests compare
data for equality. Only the authenticated host can establish provenance. If a current
answer cannot be obtained synchronously the reader must return no evidence.

Record a receipt on the review attempt. Retain each rejection on its attempt even if its
report changes. Require distinct current resolutions bound to each rejection and a new
independent review begun after resolution. Recheck before readiness, on load, at start
and before dispatch. Consume a decision once per implementation attempt. Existing
review, testing and promotion requirements still apply.

This supplies the compatible review reader anticipated by
[guarded snapshots](2026-12-17-guarded-snapshots.md). Check original attempt
identities and rejection keys before normalizing or repairing state. Refuse
unrecognized evidence, incomplete histories and changes to prior receipts or
rejections. Planning holds and outstanding cancellation cleanup remain independent
restrictions. A successful review cannot lift either one.

## Consequences

The stock host has no authenticated reader. All matching edges, including existing
definitions, therefore stop before implementation. Other review shapes are outside
this contract. No caller input, repository setting or saved receipt supplies authority.
Legacy reviews need fresh evidence and review. A historical rejection without a durable
identity cannot be resolved automatically. Integrating a host and validating the
consumer's mapping are separate prerequisites for use. Already running workers cannot
be recalled by this check.


Recover with a compatible reader on a copy of the latest committed store.
Preserve all source generations, including interrupted writes. Verify all
guarded runs, gates, attempts, receipts, outstanding effects and event positions
before allowing a single dispatcher to take over. Do not downgrade, replay an
ambiguous call or use the staged or previous generation as a commit. Keep
protected dispatch blocked until the host can authenticate current evidence.
