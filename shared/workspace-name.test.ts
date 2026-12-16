import { describe, expect, it } from "vitest";
import { sanitizeWorkspaceName, workspaceTitle, workspaceTitleRefs, WORKSPACE_NAME_MAX } from "./workspace-name";

describe("sanitizeWorkspaceName", () => {
  it("trims and collapses whitespace and control characters", () => {
    expect(sanitizeWorkspaceName("  fix \n\t the   login\u0000 ")).toBe("fix the login");
  });
  it("is undefined when empty", () => {
    expect(sanitizeWorkspaceName("   \n")).toBeUndefined();
    expect(sanitizeWorkspaceName(undefined)).toBeUndefined();
  });
  it("caps the length without leaving a trailing space", () => {
    const name = sanitizeWorkspaceName(`${"a".repeat(WORKSPACE_NAME_MAX - 1)} bbbb`)!;
    expect(name.length).toBeLessThanOrEqual(WORKSPACE_NAME_MAX);
    expect(name.endsWith(" ")).toBe(false);
  });
  it("keeps branch-hostile characters: the branch never uses the title", () => {
    expect(sanitizeWorkspaceName("a/b: c..d")).toBe("a/b: c..d");
  });
});

describe("workspaceTitle", () => {
  it("defaults to the playbook title and the request headline", () => {
    expect(workspaceTitle("Fix", { request: "login" })).toBe("Fix: login");
    expect(workspaceTitle("Fix", {})).toBe("Fix");
    expect(workspaceTitle("Fix", { request: "x".repeat(100) }, "  ")).toBe(`Fix: ${"x".repeat(60)}`);
  });
  it("uses the chosen name", () => {
    expect(workspaceTitle("Fix", { request: "login" }, " My ws ")).toBe("My ws");
  });
  it.each(["ANY-3774", "ANY-3773", "ANY-3687"])("names a PR workspace after %s even with a leading flag", (ticket) => {
    const inputs = { name_ticket_workspace: "false", ticket, base_branch: "main", auto_enqueue: "false", force_qa: "true" };
    expect(workspaceTitle("Open PR", inputs)).toBe(`Open PR: ${ticket}`);
  });
  it("prefers a meaningful request, then the ticket, then other inputs in order", () => {
    const inputs = { branch: "main", ticket: "OPS-1", request: "fix login" };
    expect(workspaceTitle("Fix", inputs)).toBe("Fix: fix login");
    expect(workspaceTitle("Fix", { ...inputs, request: " " })).toBe("Fix: OPS-1");
    expect(workspaceTitle("Fix", { branch: "main", other: "later" })).toBe("Fix: main");
    expect(workspaceTitle("Fix", { force: false, issue: 0 })).toBe("Fix: 0");
  });
  it.each([undefined, null, "", " \n ", false, true, "false", "true", " FALSE ", "True"])("skips %j in default titles", (value) => {
    expect(workspaceTitle("Fix", { request: value, ticket: "OPS-1" })).toBe("Fix: OPS-1");
    expect(workspaceTitle("Fix", { ticket: value, target: "test" })).toBe("Fix: test");
    expect(workspaceTitle("Fix", { flag: value })).toBe("Fix");
  });
  it("keeps the ticket-to-code template and explicit flag placeholders ahead of the default", () => {
    const inputs = { ticket: "OPS-1", request: "fix login", force: false };
    expect(workspaceTitle("Implement and merge a ticket", inputs, undefined, "{ticket}")).toBe("OPS-1");
    expect(workspaceTitle("Fix", inputs, undefined, "Force {force}")).toBe("Force false");
    expect(workspaceTitle("Fix", inputs, "Custom", "{ticket}")).toBe("Custom");
  });
  describe("workspace.title template", () => {
    it("fills {input} from the inputs", () => {
      expect(workspaceTitle("Ship it", { ticket: "OPS-1" }, undefined, "Ship {ticket}")).toBe("Ship OPS-1");
      expect(workspaceTitle("P", { a: "x", n: 3 }, null, "{a}/{n}")).toBe("x/3");
    });
    it("an explicit name wins over the template", () => {
      expect(workspaceTitle("Ship it", { ticket: "OPS-1" }, "Mine", "Ship {ticket}")).toBe("Mine");
      const prs = "https://github.com/anyshift-io/annie-brain/pull/220\nhttps://github.com/anyshift-io/tf-aws/pull/5/files";
      expect(workspaceTitle("Ship it", { pr_urls: prs }, undefined, "Ship {pr_urls|pr}")).toBe("Ship anyshift-io/annie-brain#220, anyshift-io/tf-aws#5");
      expect(workspaceTitle("Ship it", { pr_urls: "a/b#1\nc/d#2" }, undefined, "Ship {pr_urls|pr}")).toBe("Ship a/b#1, c/d#2");
    });
    it("keeps the default title when an input is missing or empty", () => {
      expect(workspaceTitle("Ship it", { ticket: "OPS-1" }, undefined, "Ship {nope}")).toBe("Ship it: OPS-1");
      expect(workspaceTitle("Ship it", { ticket: "" }, undefined, "Ship {ticket}")).toBe("Ship it");
      expect(workspaceTitle("Ship it", { ticket: "T", other: "" }, undefined, "{ticket} {other}")).toBe("Ship it: T");
    });
    it("trims to one line of at most 80 characters", () => {
      const title = workspaceTitle("P", { a: `x\ny ${"z".repeat(200)}` }, undefined, "Ship {a}");
      expect(title).toHaveLength(80);
      expect(title).not.toMatch(/\n/);
      expect(title.startsWith("Ship x y z")).toBe(true);
    });
    it("lists the placeholders", () => {
      expect(workspaceTitleRefs("a {x} {{ y }} {z-1}")).toEqual(["x", "z-1"]);
    });
  });
});
