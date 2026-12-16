/** Longest workspace title the plugin sets, in characters. */
export const WORKSPACE_NAME_MAX = 80;

/**
 * A user-chosen workspace name as a one-line title: control characters and runs of whitespace become one
 * space, the ends are trimmed, and it is cut at WORKSPACE_NAME_MAX. Empty after that: undefined (use the default).
 * The title never reaches the branch name, which comes from the playbook id and the run id.
 */
export function sanitizeWorkspaceName(raw: string | undefined | null): string | undefined {
  const text = (raw ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\s]+/g, " ")
    .trim()
    .slice(0, WORKSPACE_NAME_MAX)
    .trim();
  return text || undefined;
}

/** The `{input}` / `{input|pr}` placeholders of a `workspace.title` template, in order of appearance. */
export function workspaceTitleRefs(template: string): string[] {
  return [...template.matchAll(TITLE_PLACEHOLDER)].map((match) => match[1]!);
}

const TITLE_PLACEHOLDER = /\{([A-Za-z_][\w-]*)(?:\|(pr))?\}/g;

/** The `pr` filter: every GitHub pull request URL (or `owner/repo#n`) in the text as `owner/repo#n`, joined by `, `. Other text is kept as is. */
function shortenPrs(text: string): string {
  const refs = [...text.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g)].map((m) => `${m[1]}#${m[2]}`);
  if (refs.length > 0) return refs.join(", ");
  return text.split(/\s+/).filter(Boolean).join(", ");
}

/**
 * The template filled from the run's inputs, or null when it cannot be filled completely: a placeholder names an
 * input the run does not have, or one that is empty. The caller then keeps the default title.
 */
function fillTitle(template: string, inputs: Record<string, unknown>): string | null {
  let complete = true;
  const text = template.replace(TITLE_PLACEHOLDER, (_whole, name: string, filter?: string) => {
    const value = inputs[name];
    const rendered = value === undefined || value === null ? "" : typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value);
    if (rendered.trim() === "") complete = false;
    return filter === "pr" ? shortenPrs(rendered) : rendered;
  });
  return complete ? text : null;
}

/** A flag can precede the ticket in the resolved inputs, including enum strings like "false". */
function inputHeadline(inputs: Record<string, unknown>): string | undefined {
  for (const value of [inputs.request, inputs.ticket, ...Object.values(inputs)]) {
    if (typeof value !== "string" && typeof value !== "number") continue;
    const text = sanitizeWorkspaceName(String(value));
    if (text && !/^(true|false)$/i.test(text)) return text.slice(0, 60).trimEnd();
  }
}

/**
 * The title of a run's new workspace, the one place it is computed. In order: the name chosen by the caller
 * (`start_playbook`'s `workspaceName`), the playbook's `workspace.title` filled from the run's inputs (when it
 * can be filled completely), else `<playbook title>: <headline of the inputs>`. Each is cut to one line of at most 80 characters.
 */
export function workspaceTitle(playbookTitle: string, inputs: Record<string, unknown>, workspaceName?: string | null, template?: string | null): string {
  const chosen = sanitizeWorkspaceName(workspaceName);
  if (chosen) return chosen;
  const filled = template ? sanitizeWorkspaceName(fillTitle(template, inputs)) : undefined;
  if (filled) return filled;
  const headline = inputHeadline(inputs);
  return `${playbookTitle}${headline ? `: ${headline}` : ""}`;
}
