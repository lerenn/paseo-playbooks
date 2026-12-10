import { describe, expect, it } from "vitest";
import type { Step } from "../shared/types";
import { scriptResult } from "./runtime";

const step = { script: "check.sh", outcomes: ["success"], pollMs: 1000 } as Step;
const check = (stdout: string, code = 0) => scriptResult(step, { code, signal: null }, stdout, "");

describe("script progress reports", () => {
  it("reads progress from the last stdout report, including an exit-75 poll", () => {
    expect(check('log line\n{"progress":{"done":3,"total":8,"label":"Deploying"}}\n', 75)).toEqual({
      report: "not_yet", progress: { done: 3, total: 8, label: "Deploying" },
    });
    expect(check('{"outcome":"success","summary":"Done","outputs":{"sha":"abc"},"progress":{"done":8,"total":8}}')).toEqual({
      report: { outcome: "success", summary: "Done", outputs: { sha: "abc" } }, progress: { done: 8, total: 8 },
    });
  });

  it("caps done, preserves fractional counts, and truncates labels to 80 characters", () => {
    expect(check(JSON.stringify({ progress: { done: 12, total: 8, label: "x".repeat(81) } }))).toMatchObject({ progress: { done: 8, total: 8, label: "x".repeat(80) } });
    expect(check('{"progress":{"done":0.5,"total":2.5}}')).toMatchObject({ progress: { done: 0.5, total: 2.5 } });
    expect(check('{"progress":{"done":0,"total":1}}')).toMatchObject({ progress: { done: 0, total: 1 } });
  });

  it.each([
    null, [], {}, { done: 1 }, { total: 2 }, { done: "1", total: 2 },
    { done: -1, total: 2 }, { done: 1, total: -2 }, { done: 0, total: 0 },
    { done: 1, total: 2, label: 5 },
  ])("ignores invalid progress without failing the report: %j", (progress) => {
    expect(check(JSON.stringify({ summary: "Still valid", progress }))).toEqual({
      report: { outcome: "success", summary: "Still valid", outputs: {} }, progress: null,
    });
  });

  it.each(['{"done":1e999,"total":2}', '{"done":1,"total":1e999}'])("ignores non-finite numbers: %s", progress => {
    expect(check(`{"progress":${progress}}`).progress).toBeNull();
  });

  it("keeps plain text, old reports, malformed JSON and exit semantics unchanged", () => {
    expect(check("checking 3/8", 75)).toEqual({ report: "not_yet", progress: null });
    expect(check('{"summary":"old report","outputs":{"sha":"abc"}}')).toEqual({ report: { outcome: "success", summary: "old report", outputs: { sha: "abc" } }, progress: null });
    expect(check('{broken')).toEqual({ report: { outcome: "success", summary: "check.sh exited 0", outputs: {} }, progress: null });
    expect(check('{"progress":{"done":1,"total":2}}\nplain text', 75).progress).toBeNull();
    expect(check('{"summary":"Failed","progress":{"done":1,"total":2}}', 3)).toEqual({ report: { outcome: "failure", summary: "Failed", outputs: {} }, progress: { done: 1, total: 2 } });
    expect(scriptResult({ ...step, pollMs: undefined }, { code: 75, signal: null }, "plain text", "reason")).toEqual({
      report: { outcome: "failure", summary: 'check.sh: exit 75 ("not yet"), but the step has no `script.poll`: reason', outputs: {} }, progress: null,
    });
  });
});
