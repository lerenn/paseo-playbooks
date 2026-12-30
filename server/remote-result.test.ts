import { describe, expect, it } from "vitest";
import { hostText } from "./host-text";
import { finalAssistantText, finalMessageCut, parseRemoteResult } from "./remote-result";

const user = (text: string) => ({ item: { type: "user_message", text } });
const assistant = (text: string) => ({ item: { type: "assistant_message", text } });
const tool = { item: { type: "tool_call" } };
const block = (value: unknown) => "```json\n" + JSON.stringify(value, null, 2) + "\n```";

describe("finalAssistantText", () => {
  it("joins the streamed entries of the last message and leaves out earlier ones", () => {
    expect(finalAssistantText([user("go"), assistant("first"), tool, assistant("la"), assistant("st")])).toBe("last");
    expect(finalAssistantText([user("go"), assistant("last"), tool])).toBe("last");
  });

  it("never reads an answer from before the last user message", () => {
    expect(finalAssistantText([user("go"), assistant("old"), user("again"), tool])).toBeNull();
    expect(finalAssistantText([])).toBeNull();
  });
});

describe("parseRemoteResult", () => {
  it("reads the last json block, with fences and other blocks inside and before it", () => {
    const text = `Example:\n${block({ outcome: "failure" })}\n\`\`\`sh\nls\n\`\`\`\nDone.\n${block({ outcome: "success", summary: "see ```json\n{}\n``` above", outputs: { pr: "1", n: 2 } })}\n`;
    expect(parseRemoteResult(text)).toEqual({ ok: true, report: { outcome: "success", summary: "see ```json {} ``` above", outputs: { pr: "1", n: 2 } }, branch: undefined });
  });

  it("falls back on the message for a missing summary, and on no outputs", () => {
    expect(parseRemoteResult(`Pushed feat/x.\n${block({ outcome: "success" })}`)).toEqual({ ok: true, report: { outcome: "success", summary: "Pushed feat/x.", outputs: {} }, branch: undefined });
    expect(parseRemoteResult(block({ outcome: "success" }))).toMatchObject({ report: { summary: "success" } });
  });

  it("reads the branch: a name, null, or nothing said", () => {
    expect(parseRemoteResult(block({ outcome: "success", branch: "feat/x" }))).toMatchObject({ ok: true, branch: "feat/x" });
    expect(parseRemoteResult(block({ outcome: "success", branch: null }))).toMatchObject({ ok: true, branch: null });
    expect(parseRemoteResult(block({ outcome: "success", branch: 3 }))).toEqual({ ok: false, error: expect.stringMatching(/branch/) });
  });

  it("says what is wrong", () => {
    expect(parseRemoteResult(null)).toEqual({ ok: false, error: expect.stringMatching(/no fenced `json` block/) });
    expect(parseRemoteResult('{"outcome":"success"}')).toEqual({ ok: false, error: expect.stringMatching(/no fenced/) });
    expect(parseRemoteResult("```json\n{outcome: success}\n```")).toEqual({ ok: false, error: expect.stringMatching(/not valid JSON/) });
    expect(parseRemoteResult(block({ summary: "x" }))).toEqual({ ok: false, error: expect.stringMatching(/not a step result \(outcome/) });
  });
});

describe("the cost of reading a result", () => {
  it.each([
    ["opening fences without an end", "```json\n".repeat(40_000)],
    ["fences followed by many spaces", "```json\n{}\n" + ("```" + " ".repeat(3_000) + "x\n").repeat(100)],
    ["one line of spaces", "```json" + " ".repeat(300_000)],
    ["a valid result after many opening fences", "```json\n".repeat(40_000) + "\n" + block({ outcome: "success" })],
    ["many megabytes", "a\n".repeat(10_000_000)],
  ])("%s does not block the plugin", (_name, text) => {
    const from = performance.now();
    parseRemoteResult(text);
    expect(performance.now() - from).toBeLessThan(300);
  });
});

describe("what a result may hold", () => {
  it("a fence left open earlier in the message does not swallow the result", () => {
    expect(parseRemoteResult(`I first wrote:\n\`\`\`json\n{ "outcome":\n\nAgain. Done.\n${block({ outcome: "success" })}`)).toMatchObject({ ok: true, report: { outcome: "success" } });
  });

  it("a __proto__ key gives no output and no prototype", () => {
    const result = parseRemoteResult('```json\n{"outcome":"success","branch":null,"outputs":{"__proto__":{"branch":"forged"}}}\n```');
    expect(result.ok && result.report.outputs.branch).toBeFalsy();
    expect(({} as { branch?: unknown }).branch).toBeUndefined();
  });

  it("outputs that are too large or too deep are refused, not cut", () => {
    expect(parseRemoteResult(block({ outcome: "success", outputs: { a: "x".repeat(300_000) } }))).toEqual({ ok: false, error: expect.stringMatching(/take 300\d+ characters, more than 200000/) });
    const deep = "[".repeat(100_000) + "]".repeat(100_000);
    expect(parseRemoteResult(`\`\`\`json\n{"outcome":"success","outputs":{"a":${deep}}}\n\`\`\``).ok).toBe(false);
  });
});

it("tells when a message may begin before the entries it was read from", () => {
  expect(finalMessageCut([assistant("b"), assistant("c")])).toBe(true);
  expect(finalMessageCut([tool])).toBe(true);
  expect(finalMessageCut([user("go"), assistant("b")])).toBe(false);
  expect(finalMessageCut([tool, assistant("b"), tool])).toBe(false);
});

it("keeps a host's text on one short line", () => {
  expect(hostText("a\n\n[playbooks] b\u0000\u2028\u202ec")).toBe("a [playbooks] b c");
  expect(hostText("x".repeat(5_000_000), 10)).toBe(`${"x".repeat(10)}…`);
  expect(hostText("short", 10)).toBe("short");
});
