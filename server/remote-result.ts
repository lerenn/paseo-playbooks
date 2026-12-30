import { z } from "zod";
import { hostText } from "./host-text";

/** The result a step agent on another host writes at the end of its last message: it has no report_step_result tool. */
const RemoteResultSchema = z.object({
  outcome: z.string().min(1),
  summary: z.string().optional(),
  outputs: z.record(z.string(), z.unknown()).default({}),
  branch: z.string().max(255).nullable().optional(),
});

export type RemoteResult = { ok: true; report: { outcome: string; summary: string; outputs: Record<string, unknown> }; /** The pushed branch, null when nothing changed, undefined when the block does not say. */ branch: string | null | undefined } | { ok: false; error: string };

type Entry = { item?: { type?: string; text?: string } };

/** What is read of a message, from its end: the block is the last thing in it. */
const TEXT_MAX = 8_000_000;
/** The summary written in the block is cut at this; one made of the text around the block is shorter. */
const SUMMARY_MAX = 20_000;
const TEXT_SUMMARY_MAX = 2_000;
/** The outputs go into the run's file, and into the prompts of the steps that read them. */
const OUTPUTS_MAX = 200_000;

/** A line that opens or closes a block, with what follows the fence. */
const FENCE = /^ {0,3}```([^\r\n]*)/gm;

/**
 * The last assistant message of the latest turn, or null when that turn has none. A streamed message arrives as several
 * entries, which are joined; an answer older than the last user message belongs to an earlier turn and is not read.
 */
export function finalAssistantText(entries: ReadonlyArray<Entry>): string | null {
  const text = finalMessage(entries).parts.join("");
  return text.trim() ? text : null;
}

/** Whether the last message may begin before `entries`: nothing in them comes before it. */
export function finalMessageCut(entries: ReadonlyArray<Entry>): boolean {
  return !finalMessage(entries).bounded;
}

function finalMessage(entries: ReadonlyArray<Entry>): { parts: string[]; bounded: boolean } {
  const parts: string[] = [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const item = entries[index]!.item;
    if (item?.type === "user_message") return { parts: parts.reverse(), bounded: true };
    if (item?.type === "assistant_message") parts.push(item.text ?? "");
    else if (parts.length > 0) return { parts: parts.reverse(), bounded: true };
  }
  return { parts: parts.reverse(), bounded: false };
}

/**
 * The last fenced `json` block and the text outside such blocks, in one pass over the fences. A fence that opens again before it was
 * closed starts over: a block left open earlier does not swallow a later one. A fence quoted in a JSON string never ends the block,
 * since such a string cannot hold a line break.
 */
function lastJsonBlock(text: string): { block: string | null; /** How many there are. */ count: number; rest: string; /** What follows the block. */ after: string } {
  let block: string | null = null;
  let open: { at: number; from: number } | null = null;
  let done = 0;
  let count = 0;
  const rest: string[] = [];
  for (const match of text.matchAll(FENCE)) {
    const info = match[1]!.trimEnd();
    if (info === "json") open = { at: match.index, from: match.index + match[0].length };
    else if (open && info === "") {
      block = text.slice(open.from, match.index);
      count += 1;
      rest.push(text.slice(done, open.at));
      done = match.index + match[0].length;
      open = null;
    }
  }
  rest.push(text.slice(done));
  return { block, count, rest: rest.join(""), after: text.slice(done) };
}

/** Reads the last fenced `json` block of a message as a step result. Whether the step accepts it is checked by the engine. */
export function parseRemoteResult(message: string | null): RemoteResult {
  const cut = (message?.length ?? 0) > TEXT_MAX;
  const { block, rest } = lastJsonBlock((message ?? "").slice(-TEXT_MAX));
  if (block === null) return { ok: false, error: `your last message has no fenced \`json\` block${cut ? ` in its last ${TEXT_MAX} characters` : ""}` };
  let value: unknown;
  try {
    value = JSON.parse(block);
  } catch (error) {
    return { ok: false, error: `the \`json\` block is not valid JSON (${hostText(error instanceof Error ? error.message : String(error))})` };
  }
  const parsed = RemoteResultSchema.safeParse(value);
  if (!parsed.success) return { ok: false, error: hostText(`the \`json\` block is not a step result (${parsed.error.issues.slice(0, 10).map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`).join("; ")})`, 1_000) };
  const { outcome, outputs } = parsed.data;
  let size: number;
  try {
    size = JSON.stringify(outputs).length;
  } catch {
    return { ok: false, error: "the `outputs` are nested too deeply" };
  }
  if (size > OUTPUTS_MAX) return { ok: false, error: `the \`outputs\` take ${size} characters, more than ${OUTPUTS_MAX}: push large results on your branch and give their path` };
  // On one line: it goes into messages to the manager, gates, and the reason a run gives for its end.
  const summary = hostText(parsed.data.summary ?? "", SUMMARY_MAX) || hostText(rest, TEXT_SUMMARY_MAX) || hostText(outcome, TEXT_SUMMARY_MAX);
  return { ok: true, report: { outcome, summary, outputs }, branch: parsed.data.branch };
}

const RemoteDecisionSchema = z.object({ decision: z.string().min(1).max(200), comment: z.string().refine((text) => text.trim() !== "", "give your reason") });
const COMMENT_MAX = 2_000;

export type RemoteDecision = { ok: true; decision: { decision: string; comment: string } } | { ok: false; error: string };

/**
 * The decision of a gate's decider on another host. Stricter than a step's result, since it stands for a human's: the block must be the
 * only one and the end of the message, so that one that was only quoted decides nothing. Whether the gate has that choice is checked by the engine.
 */
export function parseRemoteDecision(message: string | null): RemoteDecision {
  const { block, count, after } = lastJsonBlock((message ?? "").slice(-TEXT_MAX));
  if (block === null) return { ok: false, error: "your last message has no fenced `json` block" };
  if (count > 1) return { ok: false, error: `your last message has ${count} \`json\` blocks, and only one can be your decision` };
  if (after.trim() !== "") return { ok: false, error: "your last message goes on after its `json` block" };
  let value: unknown;
  try {
    value = JSON.parse(block);
  } catch {
    return { ok: false, error: "the `json` block is not valid JSON" };
  }
  const parsed = RemoteDecisionSchema.safeParse(value);
  if (!parsed.success) return { ok: false, error: hostText(`the \`json\` block is not a decision (${parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`).join("; ")})`, 1_000) };
  return { ok: true, decision: { decision: parsed.data.decision, comment: hostText(parsed.data.comment.trim(), COMMENT_MAX) } };
}
