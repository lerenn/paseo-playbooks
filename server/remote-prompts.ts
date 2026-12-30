/** A prompt for an agent on another host, saved before it is sent and until that host has it. */
export interface OwedPrompt {
  /** The line that ends the text, by which the prompt is found again in the conversation. */
  mark: string;
  text: string;
}

const PREFIX = "[playbooks prompt ";

/** `text` with a last line that no other prompt of the plugin has. */
export function owedPrompt(text: string, ...of: Array<string | number>): OwedPrompt {
  const mark = `${PREFIX}${of.join("/")}]`;
  return { mark, text: `${text}\n\n${mark}` };
}

interface Page { entries: unknown[]; hasOlder: boolean; startCursor: { epoch: string; seq: number } | null }
export interface PromptedAgent {
  refresh(): Promise<{ agent: { status: string; archivedAt?: string | null } } | null>;
  timeline: { refetch(options: { direction: "tail" | "before"; limit: number; cursor?: { epoch: string; seq: number } }): Promise<Page> };
}

const PAGE = 200;
/** A conversation longer than this many pages since the last prompt is not decided on. */
const PAGES = 50;

/** Whether the prompt is in the conversation. Looks back to the latest prompt with a mark: an owed prompt is the last one that was sent. */
async function arrived(agent: PromptedAgent, mark: string): Promise<boolean> {
  let page = await agent.timeline.refetch({ direction: "tail", limit: PAGE });
  for (let read = 1; ; read++) {
    for (const entry of [...page.entries].reverse()) {
      const item = (entry as { item?: { type?: string; text?: unknown } }).item;
      if (item?.type !== "user_message" || typeof item.text !== "string" || !item.text.includes(PREFIX)) continue;
      return item.text.includes(mark);
    }
    if (!page.hasOlder || !page.startCursor) return false;
    if (read >= PAGES) throw new Error("its conversation is too long to tell whether it has the last prompt");
    page = await agent.timeline.refetch({ direction: "before", cursor: page.startCursor, limit: PAGE });
  }
}

/**
 * What became of an owed prompt, read from the agent's conversation: `there`, `missing`, `busy` (the agent works on something, and the prompt
 * may still be waiting to enter its conversation), or `gone` (there is no such agent any more). Throws when it cannot be told.
 */
export async function findPrompt(agent: PromptedAgent, { mark }: OwedPrompt): Promise<"there" | "missing" | "busy" | "gone"> {
  const before = (await agent.refresh())?.agent;
  if (!before || before.archivedAt) return "gone";
  if (await arrived(agent, mark)) return "there";
  return before.status === "running" || before.status === "initializing" ? "busy" : "missing";
}
