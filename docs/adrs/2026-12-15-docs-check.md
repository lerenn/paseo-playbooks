# Combine documentation investigation and editing

## Status

Accepted

## Context

The docs check handed a list of gaps from an investigator to a writer who needed
the same source context to fix them.

## Decision

Have the writer record gaps before editing. Have the consistency checker independently
compare the requested scope with the code, including when the writer reports no gaps.
Keep parallel review, the editor's verdict and human approval.

## Consequences

Each run starts one fewer agent. The consistency checker must read the full scope
to catch omissions. Retries must preserve the original gap list.
