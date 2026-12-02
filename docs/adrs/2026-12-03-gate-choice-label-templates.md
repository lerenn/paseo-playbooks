# Gate choice labels are templates

## Status

Accepted

## Context

A `gate` step's question is a template: it is rendered when the gate opens and can read the run's
inputs and the outputs of earlier steps. The labels of its buttons (`gate.choices.<id>.label`) were
fixed text read once at load time. A playbook whose earlier step produces the options (for example an
agent that proposes two or three actions) could therefore show them in the gate text but not on the
buttons, which then carried generic words.

## Decision

- A choice `label` accepts the same `{{ playbook.inputs.<name> }}` and
  `{{ steps.<id>.outputs.<name> }}` templates as `gate.question`. The loader checks the references
  like those of the question (declared input, a step this one needs, a declared output).
- The labels are rendered when the gate opens and stored on the gate record (`choiceLabels`, by
  choice id). `choicesOfGate` applies them, so the panel, `list_gates`, `resume_gate` and the
  overseer read the same text.
- A label with no template is unchanged. If a referenced value is unset or empty, or the label
  renders to nothing, the declared text is kept, so a button never goes blank.
- The choice ids, outcomes, `on` entries and colours stay static: only the visible text changes.

## Consequences

- Backward compatible: no existing playbook contains `{{` in a label.
- Gates opened before this change have no `choiceLabels` and behave as before.
- Not covered here: templates in the labels of `on.<outcome>.choices` (ask gates), and a templated
  gate title.
