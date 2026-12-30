// eslint-disable-next-line no-control-regex
const UNSEEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Outputs another host gives, as JSON on one line: the breaks and marks that JSON leaves as they are, escaped too. */
export function hostJson(value: unknown): string {
  return JSON.stringify(value).replace(UNSEEN, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Whether a text shows all it holds: no invisible character but line breaks and tabs. */
export function isPlainText(text: string): boolean {
  return text.replace(/[\n\t]/g, "").search(UNSEEN) === -1;
}

/**
 * Text another host gives (an error, a name, an id) on one line and cut, before it goes into the run's history, a prompt or a message
 * to the manager: it must not fill them, nor start a line that reads like one of the plugin's own.
 */
export function hostText(text: string, max = 500): string {
  // Cut first: the rest costs time for the whole of a text of megabytes.
  const head = text.slice(0, max * 4);
  // eslint-disable-next-line no-control-regex
  const line = head.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/ {2,}/g, " ").trim();
  return line.length > max || text.length > head.length ? `${line.slice(0, max)}…` : line;
}
