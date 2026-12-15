import { describe, expect, it } from "vitest";
import { isQuotaError, isQuotaMessage } from "./quota";

describe("isQuotaError", () => {
  it.each([
    "429 Too Many Requests",
    "Error: rate limit exceeded, retry in 20s",
    "You've hit your usage limit. Try again at 3pm.",
    "Claude AI usage limit reached|1731000000",
    "You exceeded your current quota, please check your plan and billing details.",
    "insufficient_quota",
    "Your credit balance is too low to access the Anthropic API",
    "Insufficient credits",
    "The account is out of tokens",
    "RESOURCE_EXHAUSTED: quota for requests per minute",
    "You have reached your weekly limit",
    "You\u2019ve hit your session limit \u00b7 resets 3:45pm",
    "You've hit your weekly limit \u00b7 resets Mon 12:00am",
    "You've hit your limit \u00b7 resets 11:20pm (Europe/Paris)",
    "Usage limit reached",
    "This request would exceed your account's rate limit.",
    '{"type":"error","error":{"type":"rate_limit_error"}}',
    "You've hit your usage limit. Try again at Apr 30th, 2026 11:21 AM.",
    "Upgrade to Plus to continue using Codex, or try again later. You've hit your usage limit",
    "You've hit your usage limit; send a request to your admin or try again at 11:21 AM",
    "You exceeded your current quota",
    "You've hit your weekly limit \u00b7 resets Nov 16, 2pm (Europe/Paris)",
    "You\u2019ve hit your Opus limit \u00b7 resets 5am",
    "Weekly limit reached \u2219 resets Nov 16 at 2pm",
    "API Error: HTTP 429",
    "Request failed with status code 429",
    "You're out of extra usage \u00b7 resets 4pm",
  ])("recognizes %s", (text) => expect(isQuotaError(text)).toBe(true));

  it("ignores a manager's own short status that mentions a limit", () => {
    expect(isQuotaMessage("The run is on a rate limit hold (claude weekly pace). The plugin resumes it by itself, so I'm doing nothing and waiting.")).toBe(false);
    expect(isQuotaMessage("Waiting: the advisor role is deciding the gate on PR #1885 (no ci.yml run on the head, Codex usage limit), so I'm not asking a human.")).toBe(false);
    expect(isQuotaMessage("The human accepted the Codex gap under the standing usage-limit waiver, and I resumed the gate.")).toBe(false);
  });

  it.each(["", null, undefined, "TypeError: cannot read properties of undefined", "network timeout", "tests failed: 3 of 10", "Tool permission denied", "connection reset by peer"])(
    "ignores %s",
    (text) => expect(isQuotaError(text)).toBe(false),
  );
});

describe("isQuotaMessage", () => {
  it("recognizes a short out-of-tokens notice ending a completed turn", () => {
    expect(isQuotaMessage("You've hit your weekly limit \u00b7 resets Nov 16, 2pm (Europe/Paris)")).toBe(true);
    expect(isQuotaMessage("  Claude AI usage limit reached|1731000000\n")).toBe(true);
  });

  it("recognizes Antigravity's individual quota notice", () => {
    expect(isQuotaMessage("\u26a0 Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 95h14m37s.")).toBe(true);
    expect(isQuotaMessage("\u26a0\ufe0f Individual quota reached. Resets in 2h3m.")).toBe(true);
    expect(isQuotaMessage("Individual quota reached.")).toBe(true);
  });

  it("does not treat an agent's report about an individual quota as the notice", () => {
    expect(isQuotaMessage("Individual quota reached on the reviewer, so the step waits for the plugin to fail over.")).toBe(false);
    expect(isQuotaMessage("Individual quota planning is done: I wrote the budget table.")).toBe(false);
  });

  it("ignores an agent's own long text that mentions limits", () => {
    const report = `Fixed the retry logic so the client backs off on a rate limit (HTTP 429). ${"Details of the change follow. ".repeat(20)}`;
    expect(isQuotaError(report)).toBe(true);
    expect(isQuotaMessage(report)).toBe(false);
  });

  it.each(["", null, undefined, "Done: all three PRs are green.", "I opened the PR and requested a review."])("ignores %s", (text) => expect(isQuotaMessage(text)).toBe(false));
});
