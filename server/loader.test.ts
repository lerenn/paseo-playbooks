import { verifyResources } from "./role-resources";
import { stepSystemPrompt, gateDeciderSystemPrompt } from "./prompts";
import { chmod, cp, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetDeprecationNotes } from "./config";
import { hasPlaybooks, loadPlaybooks } from "./loader";

const EXAMPLES = path.resolve(__dirname, "..", "examples");
const temps: string[] = [];

async function workspace(files: Record<string, string>, withExampleRoles = true, folder = ".paseo/plugins/playbooks", dir?: string): Promise<string> {
  if (!dir) {
    dir = await mkdtemp(path.join(tmpdir(), "playbooks-"));
    temps.push(dir);
  }
  const root = path.join(dir, folder);
  await mkdir(root, { recursive: true });
  if (withExampleRoles) await cp(path.join(EXAMPLES, ".paseo", "plugins", "playbooks", "roles"), path.join(root, "roles"), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  return dir;
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("loadPlaybooks", () => {
  it("pins helpers and injects only the owning profile's index into steps and gates", async () => {
    const dir = await workspace({});
    for (const profile of ["east", "west", "missing"]) {
      await workspace({
        "defaults/main.yaml": "skills: { inherit: false, include: [qa] }",
        "roles/implementer/role.yaml": "skills: { include: [qa] }\ncommands: { include: [check] }",
        "commands/check.md": "# Check " + profile + "\nCommand body",
        ...(profile === "missing" ? {} : {
          "skills/qa/SKILL.md": `---\nname: qa\ndescription: Check ${profile}\n---\nSkill body`,
          "skills/qa/bin/run.sh": "echo original",
        }),
        "go.yaml": "steps: [{ id: draft, role: { name: implementer } }]",
      }, true, ".paseo/plugins/playbooks/profiles/" + profile, dir);
    }
    const { entries } = await loadPlaybooks(dir, { activeProfiles: ["east", "west", "missing"] });
    expect(entries.find(e => e.id === "missing:go")?.errors.join()).toContain('skill "qa"');
    for (const profile of ["east", "west"]) {
      const pb = entries.find(e => e.id === profile + ":go")!.playbook!;
      const role = pb.roles.implementer!;
      expect(role.resources).toHaveLength(2);
      const run = { workspaceDir: dir, worktree: null };
      for (const prompt of [
        stepSystemPrompt(pb, pb.steps[0]!, role, run),
        gateDeciderSystemPrompt(pb, { id: "g", stepId: "draft" } as never, role, [], run),
      ]) {
        expect(prompt).toContain("Use only these skills: qa.");
        expect(prompt).toContain("Check " + profile);
        expect(prompt).toContain(dir + "/.paseo/plugins/playbooks/profiles/" + profile + "/commands/check.md");
        expect(prompt).not.toMatch(/Skill body|Command body/);
        expect(prompt).not.toContain(profile === "east" ? "Check west" : "Check east");
      }
      await verifyResources(role, dir);
      await writeFile(path.join(dir, role.resources![0]!.folder, "skills/qa/bin/run.sh"), "echo changed");
      await expect(verifyResources(role, dir)).rejects.toThrow("changed");
    }
  });

  it("rejects escaping paths, absent commands, malformed skills and misplaced declarations", async () => {
    const dir = await workspace({
      "roles/implementer/role.yaml": "skills: { include: [qa] }",
      "skills/qa/SKILL.md": "no front matter",
      "roles/run/role.yaml": "commands: { include: [missing] }",
      "roles/run/instructions.md": "Run",
      "roles/out/role.yaml": "skills: { include: [../escape] }",
      "roles/out/instructions.md": "Run",
      "bad.yaml": "steps: [{ id: a, role: { name: implementer } }]",
      "missing.yaml": "steps: [{ id: a, role: { name: run } }]",
      "escape.yaml": "steps: [{ id: a, role: { name: out } }]",
      "wrong.yaml": "commands: { include: [a] }\nsteps: [{ id: a, role: { name: reviewer } }]",
    });
    const { entries } = await loadPlaybooks(dir);
    for (const [id, message] of Object.entries({bad: "front matter", missing: "missing", escape: "include", wrong: "commands"}))
      expect(entries.find(e => e.id === id)?.errors.join()).toContain(message);
  });
  it("resolves role skill names and rejects typos and misplaced policies", async () => {
    const dir = await workspace({
      "defaults/main.yaml": "skills: { inherit: false, allow: [common] }",
      "roles/implementer/role.yaml": "skills: { allow: [qa, common] }",
      "roles/bad/role.yaml": "skills: { alow: [oops] }",
      "roles/bad/instructions.md": "Test",
      "good.yaml": "steps: [{ id: draft, role: { name: implementer } }]",
      "bad.yaml": "steps: [{ id: draft, role: { name: bad } }]",
      "wrong.yaml": "steps: [{ id: draft, skills: {}, role: { name: implementer } }]",
    });
    const { entries } = await loadPlaybooks(dir);
    expect(entries.find(e => e.id === "good")?.playbook?.roles.implementer?.allowedSkills).toEqual(["common", "qa"]);
    expect(entries.find(e => e.id === "bad")?.errors.join()).toContain("alow");
    expect(entries.find(e => e.id === "wrong")?.errors.join()).toContain("skills");
  });
  it("loads deferred start conditions and validates input references", async () => {
    const template = (field: string) => `inputs: { upstream: { type: string } }
start: { after: [{ run: { id: "{{ inputs.${field} }}" } }] }
steps: [{ id: draft, role: { name: implementer } }]
`;
    const dir = await workspace({ "good.yaml": template("upstream"), "bad.yaml": template("typo") });
    const { entries } = await loadPlaybooks(dir);
    expect(entries.find(({ id }) => id === "good")?.playbook?.startAfter).toEqual([
      { run: { id: "{{ inputs.upstream }}", outcome: "success" } },
    ]);
    expect(entries.find(({ id }) => id === "bad")?.errors.join(" ")).toContain("inputs.typo");
  });

  it("only accepts claims on declared required string keys", async () => {
    const template = (field: string, group = "delivery") => `inputs:
  ticket: { type: string, required: true }
  optional: { type: string, default: "" }
  flags: { type: list, required: true }
start:
  claim: { group: "${group}", input: ${field} }
  after: [{ check: { name: verify } }]
steps: [{ id: draft, role: { name: implementer } }]
`;
    const dir = await workspace({
      "good.yaml": template("ticket"), "missing.yaml": template("missing"),
      "optional.yaml": template("optional"), "type.yaml": template("flags"),
      "group.yaml": template("ticket", ""),
    });
    const { entries } = await loadPlaybooks(dir);
    expect(entries.find(e => e.id === "good")?.playbook?.startClaim).toEqual({ group: "delivery", input: "ticket" });
    for (const id of ["missing", "optional", "type", "group"])
      expect(entries.find(e => e.id === id)?.errors.join()).toContain("claim");
  });

  it.each([
    ["", true],
    [", reentry: { reuse_agent: true }", true],
    [", reentry: { reuse_agent: false }", false],
  ])("loads agent reuse with role suffix %j", async (reentry, expected) => {
    const dir = await workspace({
      "reentry.yaml": `steps: [{ id: draft, role: { name: implementer${reentry} } }]\n`,
    });
    const [entry] = (await loadPlaybooks(dir)).entries;
    expect(entry!.errors).toEqual([]);
    expect(entry!.playbook?.steps[0]?.reuseAgentOnReentry).toBe(expected);
  });

  it.each([
    "role: { name: implementer, reentry: { reuse_agent: true, typo: true } }",
    "role: { name: implementer, reentry: { reuse_agent: 'true' } }",
    "role: { name: implementer }, reentry: { reuse_agent: true }",
    "role: { name: implementer }, reuse_agent: true",
    "gate: { question: OK?, reentry: { reuse_agent: true } }",
  ])("rejects malformed or misplaced agent re-entry settings", async (step) => {
    const dir = await workspace({ "reentry.yaml": `steps: [{ id: draft, ${step} }]\n` });
    const [entry] = (await loadPlaybooks(dir)).entries;
    expect(entry!.playbook).toBeNull();
    expect(entry!.errors.join("\n")).toMatch(/reentry|reuse_agent/);
  });

  it("loads playbook pacing with an explicit role step override", async () => {
    const dir = await workspace({
      "pacing.yaml": "pacing: { on_hold: fallback }\nsteps: [{ id: a, role: { name: implementer, pacing: { on_hold: wait } } }]\n",
    });
    const [entry] = (await loadPlaybooks(dir)).entries;
    expect(entry!.errors).toEqual([]);
    expect(entry!.playbook).toMatchObject({ paceOnHold: "fallback", steps: [{ paceOnHold: "wait" }] });
  });

  it.each([
    "pacing: { on_hold: skip }\nsteps: [{ id: a, role: { name: implementer } }]\n",
    "pacing: { on_hold: fallback, typo: wait }\nsteps: [{ id: a, role: { name: implementer } }]\n",
    "steps: [{ id: a, gate: { question: OK? }, pacing: { on_hold: fallback } }]\n",
  ])("rejects invalid or misplaced pacing options", async (yaml) => {
    const dir = await workspace({ "pacing.yaml": yaml });
    const [entry] = (await loadPlaybooks(dir)).entries;
    expect(entry!.errors.join("\n")).toContain("pacing");
  });

  it.each([
    'role: { name: implementer, route: { provider: claude, model: "{{ inputs.missing }}" } }',
    'role: { name: implementer, route: { provider: claude, model: opus, mode: "{{ inputs.missing }}" } }',
    'role: { name: implementer, route: { provider: claude, model: opus, require_mode: "true" } }',
    'gate: { question: OK?, route: { provider: claude, model: opus } }',
    'role: { name: implementer }, route: { provider: claude, model: opus }',
  ])("rejects malformed or misplaced role routing", async (step) => {
    const dir = await workspace({ "route.yaml": `steps: [{ id: route, ${step} }]\n` });
    const [entry] = (await loadPlaybooks(dir)).entries;
    expect(entry!.errors.join("\n")).toContain("route");
  });

  it("loads routed modes and explicit provider fallbacks alongside string fallbacks", async () => {
    const dir = await workspace({
      "defaults/main.yaml": "providers: { fallback: [claude/claude-haiku-5-5, { provider: codex, model: gpt-5.5, mode: auto }] }\n",
      "route.yaml": "steps: [{ id: work, role: { name: implementer, route: { provider: codex, model: gpt-5.5, mode: auto, require_mode: true } } }]\n",
    });
    const [entry] = (await loadPlaybooks(dir)).entries;
    expect(entry?.errors).toEqual([]);
    expect(entry?.playbook).toMatchObject({
      steps: [{ route: { mode: "auto", require_mode: true } }],
      fallback: ["claude/claude-haiku-5-5", { provider: "codex", model: "gpt-5.5", mode: "auto" }],
    });
  });

  it("loads the example PR playbook with wiring resolved", async () => {
    const result = await loadPlaybooks(EXAMPLES);
    expect(result.exists).toBe(true);
    const pr = result.entries.find((entry) => entry.id === "pr")!;
    expect(pr.errors).toEqual([]);
    const playbook = pr.playbook!;
    expect(playbook.steps.map((step) => step.id)).toEqual(["investigate", "implement", "review", "local_qa", "babysit"]);
    const implement = playbook.steps.find((step) => step.id === "implement")!;
    expect(implement.inputs.plan).toMatchObject({ auto: true, label: "investigate.plan", source: "{{ steps.investigate.outputs.plan }}" });
    expect(implement.inputs.request).toMatchObject({ auto: true, label: "playbook.request" });
    expect(implement.agent).toEqual({ provider: "claude", model: "claude-opus-5-5", mode: "bypassPermissions", tier: "worker" });
    expect(implement.timeoutMs).toBe(3_600_000);
    const babysit = playbook.steps.find((step) => step.id === "babysit")!;
    expect(babysit.inputs.review).toMatchObject({ auto: false, label: "review.findings" });
    expect(babysit.on.changes_requested).toEqual({
      kind: "goto",
      target: "implement",
      maxLoops: 3,
      decider: { by: "role", role: "gatekeeper", agent: { provider: "claude", model: "claude-opus-5-5", mode: "bypassPermissions", tier: "worker" } },
    });
    expect(playbook.outputs.pr_url).toMatchObject({ auto: true, label: "implement.pr_url" });
    expect(playbook.manager).toMatchObject({ provider: "claude", model: "claude-opus-5-5", mode: "default" });
    expect(playbook.roles.reviewer!.readonly).toBe(true);
  });

  it("accepts every agent mode, bypassPermissions included", async () => {
    const result = await loadPlaybooks(EXAMPLES);
    const pr = result.entries.find((entry) => entry.id === "pr")!;
    expect(pr.errors).toEqual([]);
    expect(pr.playbook!.steps.find((step) => step.id === "implement")!.agent.mode).toBe("bypassPermissions");
  });

  it("reads hidden, false by default", async () => {
    const step = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n";
    const dir = await workspace({ "retro.yaml": `hidden: true\n${step}`, "pr.yaml": step });
    const { entries } = await loadPlaybooks(dir);
    expect(entries.find((entry) => entry.id === "retro")).toMatchObject({ hidden: true, errors: [] });
    expect(entries.find((entry) => entry.id === "pr")).toMatchObject({ hidden: false, errors: [] });
  });

  it("reads workspace.title, the playbook's over the default, and refuses an undeclared input", async () => {
    const step = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n";
    const dir = await workspace({
      "defaults/main.yaml": "workspace: { title: \"Run {ticket}\" }\n",
      "own.yaml": `workspace: { title: "Ship {ticket}" }\ninputs: { ticket: { type: string, required: true } }\n${step}`,
      "plain.yaml": `inputs: { ticket: { type: string } }\n${step}`,
      "bad.yaml": `workspace: { title: "Ship {tickt}" }\ninputs: { ticket: { type: string } }\n${step}`,
    });
    const { entries } = await loadPlaybooks(dir);
    expect(entries.find((entry) => entry.id === "own")?.playbook?.workspace.title).toBe("Ship {ticket}");
    expect(entries.find((entry) => entry.id === "plain")?.playbook?.workspace.title).toBe("Run {ticket}");
    expect(entries.find((entry) => entry.id === "bad")?.errors.join("\n")).toMatch(/workspace\.title uses "\{tickt\}" but the playbook declares no such input/);
  });

  it("loads a per-playbook workspace base and validates origin branch syntax", async () => {
    const step = "steps: [{ id: a, role: { name: investigator, prompt: go } }]\n";
    const dir = await workspace({
      "defaults/main.yaml": "workspace: { base: origin/main }\n",
      "inherited.yaml": step,
      "override.yaml": `workspace: { base: origin/release/stable }\n${step}`,
      "unsafe.yaml": `workspace: { base: origin/--upload-pack=bad }\n${step}`,
      "local.yaml": `workspace: { base: main }\n${step}`,
    });
    const { entries } = await loadPlaybooks(dir);
    expect(entries.find(({ id }) => id === "inherited")?.playbook?.workspace.base).toBe("origin/main");
    expect(entries.find(({ id }) => id === "override")?.playbook?.workspace.base).toBe("origin/release/stable");
    for (const id of ["unsafe", "local"]) {
      expect(entries.find((entry) => entry.id === id)?.errors.join("\n")).toContain("workspace.base must be an origin branch");
    }
  });

  it("reads workspace.metadata (defaults merged under the playbook's keys) and refuses a non-JSON, a non-string key or an oversized one", async () => {
    const step = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n";
    const big = Array.from({ length: 21 }, (_, i) => `k${i}: 1`).join(", ");
    const dir = await workspace({
      "defaults/main.yaml": 'workspace: { metadata: { a: 1, b: "x" } }\n',
      "own.yaml": `workspace: { metadata: { "k.x": { id: "s", on: true }, b: "y" } }\n${step}`,
      "plain.yaml": step,
      "typo.yaml": `workspace: { metadatas: { a: 1 } }\n${step}`,
      "many.yaml": `workspace: { metadata: { ${big} } }\n${step}`,
      "huge.yaml": `workspace: { metadata: { a: "${"x".repeat(5000)}" } }\n${step}`,
      "list.yaml": `workspace: { metadata: [1] }\n${step}`,
    });
    const { entries } = await loadPlaybooks(dir);
    const get = (id: string) => entries.find((entry) => entry.id === id)!;
    expect(get("own").playbook?.workspace.metadata).toEqual({ a: 1, b: "y", "k.x": { id: "s", on: true } });
    expect(get("plain").playbook?.workspace.metadata).toEqual({ a: 1, b: "x" });
    expect(get("typo").errors.join("\n")).toMatch(/metadatas/);
    expect(get("many").errors.join("\n")).toMatch(/at most 20 keys/);
    expect(get("huge").errors.join("\n")).toMatch(/at most 4096 bytes/);
    expect(get("list").errors.length).toBeGreaterThan(0);
  });

  it("reports when no folder exists", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "playbooks-"));
    temps.push(dir);
    expect(await hasPlaybooks(dir)).toBe(false);
    expect((await loadPlaybooks(dir)).exists).toBe(false);
  });

  it("flags cycles, unknown needs and missing roles", async () => {
    const dir = await workspace({
      "bad.yaml": `
steps:
  - { id: a, role: { name: reviewer }, needs: [b] }
  - { id: b, role: { name: reviewer }, needs: [a] }
  - { id: c, role: { name: ghost }, needs: [zzz] }
`,
    });
    const [entry] = (await loadPlaybooks(dir)).entries;
    const errors = entry!.errors.join("\n");
    expect(entry!.playbook).toBeNull();
    expect(errors).toMatch(/role "ghost"/);
    expect(errors).toMatch(/needs unknown step "zzz"/);
    expect(errors).toMatch(/cycle/);
  });

  it("refuses two concurrent steps that may both edit files", async () => {
    const dir = await workspace({
      "two.yaml": `
steps:
  - { id: a, role: { name: implementer } }
  - { id: b, role: { name: implementer } }
`,
    });
    const [entry] = (await loadPlaybooks(dir)).entries;
    expect(entry!.errors.join("\n")).toMatch(/"a" and "b" can run at the same time/);
  });

  it("errors on an ambiguous auto-matched input", async () => {
    const dir = await workspace({
      "amb.yaml": `
steps:
  - { id: a, role: { name: reviewer }, outputs: { findings: {} } }
  - { id: b, role: { name: local_qa }, outputs: { findings: {} } }
  - { id: c, role: { name: implementer }, needs: [a, b], inputs: [findings] }
`,
    });
    const [entry] = (await loadPlaybooks(dir)).entries;
    expect(entry!.errors.join("\n")).toMatch(/input "findings" matches outputs of several steps \(a, b\)/);
  });

  it("only allows inputs, run.id and attempt in prompts", async () => {
    const dir = await workspace({
      "tpl.yaml": `
inputs: { request: { required: true } }
steps:
  - id: a
    role: { name: reviewer, prompt: "{{ inputs.request }} {{ steps.x.outputs.y }} {{ inputs.nope }}" }
    inputs: [request]
`,
    });
    const errors = (await loadPlaybooks(dir)).entries[0]!.errors.join("\n");
    expect(errors).toMatch(/steps\.x\.outputs\.y/);
    expect(errors).toMatch(/inputs\.nope.*no such input/);
  });

  it("requires goto targets to be earlier steps", async () => {
    const dir = await workspace({
      "goto.yaml": `
steps:
  - id: a
    role: { name: reviewer }
    outcomes: [ok, again]
    on: { again: { goto: b } }
  - { id: b, role: { name: reviewer }, needs: [a] }
`,
    });
    const errors = (await loadPlaybooks(dir)).entries[0]!.errors.join("\n");
    expect(errors).toMatch(/goto "b" must point to an earlier step/);
  });

  it("reads gate choices in order, with labels and comment rules", async () => {
    const result = await loadPlaybooks(EXAMPLES);
    const gate = result.entries.find((entry) => entry.id === "capability")!.playbook!.steps.find((step) => step.id === "approve")!;
    expect(gate.outcomes).toEqual(["approved", "rejected"]);
    expect(gate.choices).toEqual([
      { id: "approved", label: "Release to dev", comment: "none" },
      { id: "rejected", label: "Request changes", comment: "required", color: "danger" },
    ]);
  });

  it("requires an on entry for every outcome but the first and failure, on agent steps and gates", async () => {
    const dir = await workspace({
      "bad.yaml": `
steps:
  - id: x
    role: { name: reviewer }
    outcomes: [success, failure, abort]
  - id: approve
    needs: [x]
    gate:
      question: Ship it?
      choices:
        ship: {}
        hold: {}
        failure: {}
`,
      "ok.yaml": `
steps:
  - id: x
    role: { name: reviewer }
    outcomes: [done, failure]
  - id: approve
    needs: [x]
    gate: { question: Ship it? }
  - id: pick
    needs: [approve]
    gate:
      question: Which?
      choices:
        ship: {}
        hold: {}
    on:
      hold: fail
`,
    });
    const entries = new Map((await loadPlaybooks(dir)).entries.map((entry) => [entry.id, entry]));
    const errors = entries.get("bad")!.errors.join("\n");
    expect(errors).toContain('step "x": outcome "abort" needs an `on` entry (complete, end, fail, goto or ask)');
    expect(errors).toContain('step "approve": choice "hold" needs an `on` entry (complete, end, fail or goto)');
    // On a gate, a choice named failure is not special.
    expect(errors).toContain('step "approve": choice "failure" needs an `on` entry');
    expect(errors).not.toContain('"ship"');
    expect(errors).not.toContain('"failure" needs an `on` entry (complete, end, fail, goto or ask)');
    // A gate without choices keeps Approve / Reject; rejected fails by default.
    expect(entries.get("ok")!.errors).toEqual([]);
  });

  it("says which template form to use in inputs and in prompts", async () => {
    const dir = await workspace({
      "bad.yaml": `
inputs:
  request: {}
steps:
  - id: a
    role: { name: reviewer }
    outputs: { plan: {} }
    inputs:
      req: "{{ inputs.request }}"
  - id: b
    role: { name: reviewer, prompt: "Do {{ playbook.inputs.request }} with {{ steps.a.outputs.plan }}" }
    needs: [a]
`,
    });
    const errors = (await loadPlaybooks(dir)).entries[0]!.errors.join("\n");
    expect(errors).toContain('in `inputs` write "{{ playbook.inputs.request }}"');
    expect(errors).toMatch(/prompt uses "\{\{ playbook\.inputs\.request \}\}".*declare the input in the step's `inputs`, e\.g\. "request".*write "\{\{ inputs\.request \}\}"/);
    expect(errors).toMatch(/prompt uses "\{\{ steps\.a\.outputs\.plan \}\}".*e\.g\. plan: "\{\{ steps\.a\.outputs\.plan \}\}".*write "\{\{ inputs\.plan \}\}"/);
  });

  it("refuses choices on agent steps", async () => {
    const dir = await workspace({
      "bad.yaml": "steps:\n  - id: investigate\n    role: { name: investigator }\n    choices:\n      ok: {}\n",
    });
    const entry = (await loadPlaybooks(dir)).entries.find((candidate) => candidate.id === "bad")!;
    expect(entry.errors.join("\n")).toMatch(/`choices` only applies to a gate/);
  });

  it("ignores unknown keys instead of failing", async () => {
    const dir = await workspace({
      "odd.yaml": [
        "title: Odd",
        "colour: blue",
        "inputs:",
        "  request: { type: string, hint: ignored }",
        "steps:",
        "  - id: investigate",
        "    role:",
        "      name: investigator",
        "      agent: { model: claude-haiku-5-5, flavour: mild }",
        "    owner: someone",
        "  - id: approve",
        "    needs: [investigate]",
        "    gate:",
        "      question: Looks good?",
        "      choices:",
        "        approved: { label: Approve, emoji: yes }",
      ].join("\n"),
    });
    const entry = (await loadPlaybooks(dir)).entries.find((candidate) => candidate.id === "odd")!;
    expect(entry.errors).toEqual([]);
    expect(entry.playbook!.title).toBe("Odd");
  });

  it("reads step titles, falling back to the id; a playbook step's title names its block", async () => {
    const dir = await workspace({
      "outer.yaml": `
steps:
  - { id: investigate, role: { name: investigator }, title: Investigate the bug, short_title: Investig. }
  - { id: approve, needs: [investigate], gate: { question: Go? }, title: Approve the plan }
  - { id: pr, needs: [approve], playbook: { name: inner }, title: Pull request }
`,
      "inner.yaml": "steps:\n  - { id: review, role: { name: reviewer } }\n",
    });
    const pb = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "outer")!.playbook!;
    expect(pb.steps.map((step) => [step.id, step.title, step.shortTitle])).toEqual([
      ["investigate", "Investigate the bug", "Investig."],
      ["approve", "Approve the plan", undefined],
      ["pr.review", undefined, undefined],
    ]);
    expect(pb.blocks.pr!.title).toBe("Pull request");
  });

  it("reads silence on steps and in defaults, with off; refuses it where there is no agent", async () => {
    const steps = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n  - id: b\n    role: { name: investigator, prompt: go, silence: off }\n  - id: c\n    role: { name: investigator, prompt: go, silence: 10m }\n";
    const dir = await workspace({ "defaults/main.yaml": "role: { silence: 45m }\n", "pr.yaml": steps });
    const playbook = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "pr")!.playbook!;
    expect(playbook.steps.map((step) => step.silenceMs)).toEqual([2_700_000, 0, 600_000]);

    const plain = await workspace({ "pr.yaml": "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n" });
    expect((await loadPlaybooks(plain)).entries[0]!.playbook!.steps[0]!.silenceMs).toBeUndefined();

    const bad = await workspace({
      "defaults/main.yaml": "role: { silence: soon }\n",
      "pr.yaml": "steps:\n  - id: a\n    role: { name: investigator, prompt: go, silence: 0m }\n  - id: ok\n    gate: { question: Go? }\n    silence: 5m\n    needs: [a]\n",
    });
    const errors = (await loadPlaybooks(bad)).entries.flatMap((entry) => entry.errors).join("\n");
    expect(errors).toMatch(/defaults\/main.yaml: role.silence: expected a duration such as 30m, or off/);
    expect(errors).toMatch(/step "a": role.silence: expected a duration such as 30m, or off/);
    expect(errors).toMatch(/step "ok": `silence` only applies to an agent step \(under `role:`\)/);
  });

  it("reads slow_warning in a playbook and in defaults, field by field", async () => {
    const steps = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n";
    const dir = await workspace({ "defaults/main.yaml": "slow_warning: { runs: 20 }\n", "pr.yaml": `slow_warning: { factor: 3 }\n${steps}`, "plain.yaml": steps });
    const entries = (await loadPlaybooks(dir)).entries;
    expect(entries.find((entry) => entry.id === "pr")!.playbook!.slowWarning).toEqual({ runs: 20, factor: 3 });
    expect(entries.find((entry) => entry.id === "plain")!.playbook!.slowWarning).toEqual({ runs: 20, factor: 2 });
    const none = await workspace({ "plain.yaml": steps });
    expect((await loadPlaybooks(none)).entries[0]!.playbook!.slowWarning).toEqual({ runs: 10, factor: 2 });
  });

  it("reads manager_recovery in a playbook and in defaults, field by field (unset = null); refuses a flat or unknown key", async () => {
    const steps = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n";
    const dir = await workspace({ "defaults/main.yaml": "manager_recovery: { retry: false, fallback: { provider: codex, model: gpt-5-mini } }\n", "pr.yaml": `manager_recovery: { retry: true }\n${steps}`, "plain.yaml": steps });
    const entries = (await loadPlaybooks(dir)).entries;
    expect(entries.find((entry) => entry.id === "pr")!.playbook!.managerRecovery).toEqual({ retry: true, fallback: { provider: "codex", model: "gpt-5-mini" } });
    expect(entries.find((entry) => entry.id === "plain")!.playbook!.managerRecovery).toEqual({ retry: false, fallback: { provider: "codex", model: "gpt-5-mini" } });
    const none = await workspace({ "plain.yaml": steps });
    expect((await loadPlaybooks(none)).entries[0]!.playbook!.managerRecovery).toEqual({ retry: null, fallback: null });
    const bad = await workspace({ "pr.yaml": `manager_recovery: { retry: true, fallback: { provider: codex } }\n${steps}`, "other.yaml": `manager_recovery: { fallback: codex/gpt-5-mini }\n${steps}` });
    expect((await loadPlaybooks(bad)).entries.every((entry) => entry.errors.length > 0)).toBe(true);
  });

  it("reads rate_limit.priority in a playbook and in defaults (default 0); refuses a bad or unknown rate_limit", async () => {
    const steps = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n";
    const dir = await workspace({ "defaults/main.yaml": "rate_limit: { priority: 2 }\n", "urgent.yaml": `rate_limit: { priority: 9 }\n${steps}`, "plain.yaml": steps });
    const entries = (await loadPlaybooks(dir)).entries;
    expect(entries.find((entry) => entry.id === "urgent")!.playbook!.rateLimit).toEqual({ priority: 9 });
    expect(entries.find((entry) => entry.id === "plain")!.playbook!.rateLimit).toEqual({ priority: 2 });
    const none = await workspace({ "plain.yaml": steps });
    expect((await loadPlaybooks(none)).entries[0]!.playbook!.rateLimit).toEqual({ priority: 0 });
    for (const block of ["{ priority: high }", "{ priority: 1.5 }", "{ weight: 3 }", "3"]) {
      const bad = await workspace({ "pr.yaml": `rate_limit: ${block}\n${steps}` });
      expect((await loadPlaybooks(bad)).entries[0]!.errors.length, block).toBeGreaterThan(0);
    }
  });

  it("reads quota_limit.priority (and the old rate_limit alias, noted once; the new key wins) in a playbook and in defaults", async () => {
    const steps = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      resetDeprecationNotes();
      const dir = await workspace({ "defaults/main.yaml": "quota_limit: { priority: 2 }\n", "new.yaml": `quota_limit: { priority: 9 }\n${steps}`, "old.yaml": `rate_limit: { priority: 7 }\n${steps}`, "both.yaml": `rate_limit: { priority: 7 }\nquota_limit: { priority: 4 }\n${steps}`, "plain.yaml": steps });
      const entries = (await loadPlaybooks(dir)).entries;
      const priority = (id: string) => entries.find((entry) => entry.id === id)!.playbook!.rateLimit.priority;
      expect([priority("new"), priority("old"), priority("both"), priority("plain")]).toEqual([9, 7, 4, 2]);
      const old = await workspace({ "defaults/main.yaml": "rate_limit: { priority: 3 }\n", "plain.yaml": steps });
      expect((await loadPlaybooks(old)).entries[0]!.playbook!.rateLimit.priority).toBe(3);
      expect(warn.mock.calls.filter(([text]) => String(text).includes("`rate_limit` is deprecated") && String(text).includes("`quota_limit`"))).toHaveLength(1);
      for (const block of ["{ priority: high }", "{ weight: 3 }"]) {
        const bad = await workspace({ "pr.yaml": `quota_limit: ${block}\n${steps}` });
        expect((await loadPlaybooks(bad)).entries[0]!.errors.length, block).toBeGreaterThan(0);
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("reads quota_limits in defaults into every playbook; usable_percent alone turns pacing on; rate_limits stays an alias; the new key wins", async () => {
    const steps = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      resetDeprecationNotes();
      const only = await workspace({ "defaults/main.yaml": "quota_limits: { quota: { usable_percent: 90 } }\n", "plain.yaml": steps });
      expect((await loadPlaybooks(only)).entries[0]!.playbook!.quotaLimits).toEqual({ quota: { pacing: true, usablePercent: 90 } });
      const full = await workspace({ "defaults/main.yaml": "quota_limits: { steps: 4, playbooks: 2, quota: { pacing: false, usable_percent: 80, refresh_interval: 2m, max_age: 10m } }\n", "plain.yaml": steps });
      expect((await loadPlaybooks(full)).entries[0]!.playbook!.quotaLimits).toEqual({ steps: 4, playbooks: 2, quota: { pacing: false, usablePercent: 80, refreshMs: 120_000, maxAgeMs: 600_000 } });
      const legacy = await workspace({ "defaults/main.yaml": "rate_limits: { quota: { usable_percent: 90 } }\n", "plain.yaml": steps });
      expect((await loadPlaybooks(legacy)).entries[0]!.playbook!.quotaLimits).toEqual({ quota: { usablePercent: 90 } });
      expect(warn.mock.calls.filter(([text]) => String(text).includes("`rate_limits` is deprecated") && String(text).includes("`quota_limits`"))).toHaveLength(1);
      const both = await workspace({ "defaults/main.yaml": "rate_limits: { steps: 9 }\nquota_limits: { playbooks: 1 }\n", "plain.yaml": steps });
      expect((await loadPlaybooks(both)).entries[0]!.playbook!.quotaLimits).toEqual({ playbooks: 1 });
      const none = await workspace({ "plain.yaml": steps });
      expect((await loadPlaybooks(none)).entries[0]!.playbook!.quotaLimits).toEqual({});
    } finally {
      warn.mockRestore();
    }
  });

  it("reads quota.gate_release_after: a duration, 0 (at once) or off (never); anything else is refused", async () => {
    const steps = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n";
    for (const [value, expected] of [["10m", 600_000], ["90s", 90_000], ["0", 0], ["off", null]] as const) {
      const ws = await workspace({ "defaults/main.yaml": `quota_limits: { quota: { gate_release_after: ${value} } }\n`, "plain.yaml": steps });
      expect((await loadPlaybooks(ws)).entries[0]!.playbook!.quotaLimits, value).toEqual({ quota: { gateReleaseMs: expected } });
    }
    for (const value of ["soon", "-5m", "10"]) {
      const bad = await workspace({ "defaults/main.yaml": `quota_limits: { quota: { gate_release_after: ${value} } }\n`, "plain.yaml": steps });
      expect((await loadPlaybooks(bad)).entries[0]!.errors.join("\n"), value).toContain("gate_release_after");
    }
  });

  it("reads quota.closed_hours and refuses a bad day, time, slot or timezone with a clear message", async () => {
    const steps = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n";
    const good = await workspace({ "defaults/main.yaml": "quota_limits: { quota: { usable_percent: 90 } }\nclosed_hours:\n  timezone: Europe/Paris\n  slots:\n    - { days: [saturday, sunday], from: \"00:00\", to: \"24:00\" }\n    - { days: monday, from: \"00:00\", to: \"08:00\" }\n", "pr.yaml": steps });
    const loaded = await loadPlaybooks(good);
    expect(JSON.stringify(loaded.entries[0]!.errors)).toBe("[]");
    expect(loaded.entries[0]!.playbook!.quotaLimits.quota?.closedHours?.timezone).toBe("Europe/Paris");
    expect(loaded.entries[0]!.playbook!.quotaLimits.quota?.usablePercent).toBe(90);
    // The earlier location, quota_limits.quota.closed_hours, still works; the top-level block wins when both are there.
    const old = await workspace({ "defaults/main.yaml": "quota_limits: { quota: { closed_hours: { timezone: UTC, slots: [{ days: monday, from: \"00:00\", to: \"08:00\" }] } } }\n", "pr.yaml": steps });
    expect((await loadPlaybooks(old)).entries[0]!.playbook!.quotaLimits.quota?.closedHours?.timezone).toBe("UTC");
    const both = await workspace({ "defaults/main.yaml": "quota_limits: { quota: { closed_hours: { timezone: UTC, slots: [{ days: monday, from: \"00:00\", to: \"08:00\" }] } } }\nclosed_hours: { timezone: Asia/Tokyo, slots: [{ days: monday, from: \"00:00\", to: \"08:00\" }] }\n", "pr.yaml": steps });
    expect((await loadPlaybooks(both)).entries[0]!.playbook!.quotaLimits.quota?.closedHours?.timezone).toBe("Asia/Tokyo");
    const inPlaybook = await workspace({ "pr.yaml": `closed_hours: { slots: [{ days: monday, from: "00:00", to: "08:00" }] }\n${steps}` });
    expect(JSON.stringify(await loadPlaybooks(inPlaybook))).toContain("not set in a playbook");
    const cases: Array<[string, string]> = [
      ["{ days: funday, from: \"00:00\", to: \"08:00\" }", "unknown day"],
      ["{ days: monday, from: \"8am\", to: \"09:00\" }", "not a time"],
      ["{ days: monday, from: \"25:00\", to: \"26:00\" }", "not a time"],
      ["{ days: monday, from: \"08:00\", to: \"08:00\" }", "must be after"],
      ["{ days: monday, from: \"22:00\", to: \"06:00\" }", "does not wrap"],
      ["{ days: monday, from: \"00:00\" }", "to"],
    ];
    for (const [slot, message] of cases) {
      const bad = await workspace({ "defaults/main.yaml": `closed_hours: { timezone: UTC, slots: [${slot}] }\n`, "pr.yaml": steps });
      expect(JSON.stringify(await loadPlaybooks(bad)), slot).toContain(message);
    }
    // Nested form: several ranges per day group, accepted; mixed, empty, incomplete or bad ranges refused with a clear message.
    const nested = await workspace({ "defaults/main.yaml": "closed_hours:\n  timezone: Europe/Paris\n  slots:\n    - days: [saturday, sunday]\n      slots:\n        - { from: \"00:00\", to: \"24:00\" }\n    - days: weekdays\n      slots:\n        - { from: \"00:00\", to: \"08:00\" }\n        - { from: \"20:00\", to: \"24:00\" }\n    - { days: monday, from: \"09:00\", to: \"10:00\" }\n", "pr.yaml": steps });
    expect((await loadPlaybooks(nested)).entries[0]!.errors).toEqual([]);
    const nestedCases: Array<[string, string]> = [
      ["{ days: monday, from: \"00:00\", to: \"08:00\", slots: [{ from: \"09:00\", to: \"10:00\" }] }", "not both"],
      ["{ days: monday, to: \"08:00\", slots: [{ from: \"09:00\", to: \"10:00\" }] }", "not both"],
      ["{ days: monday, slots: [] }", "nested `slots` list is empty"],
      ["{ days: monday }", "needs `from` and `to`"],
      ["{ days: monday, slots: [{ from: \"09:00\", to: \"08:00\" }] }", "must be after"],
      ["{ days: monday, slots: [{ from: \"9am\", to: \"10:00\" }] }", "not a time"],
      ["{ days: funday, slots: [{ from: \"09:00\", to: \"10:00\" }] }", "unknown day"],
    ];
    for (const [slot, message] of nestedCases) {
      const bad = await workspace({ "defaults/main.yaml": `closed_hours: { timezone: UTC, slots: [${slot}] }\n`, "pr.yaml": steps });
      expect(JSON.stringify(await loadPlaybooks(bad)), slot).toContain(message);
    }
    const tz = await workspace({ "defaults/main.yaml": "closed_hours: { timezone: Mars/Olympus, slots: [{ days: monday, from: \"00:00\", to: \"08:00\" }] }\n", "pr.yaml": steps });
    expect(JSON.stringify(await loadPlaybooks(tz))).toContain("IANA timezone");
    const empty = await workspace({ "defaults/main.yaml": "closed_hours: { slots: [] }\n", "pr.yaml": steps });
    expect((await loadPlaybooks(empty)).entries[0]!.errors.length).toBeGreaterThan(0);
  });

  it("refuses a bad quota_limits in defaults (and in the old rate_limits), and a playbook's own quota_limits", async () => {
    const steps = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n";
    for (const block of ["{ steps: 0 }", "{ playbooks: 1.5 }", "{ quota: { usable_percent: 400 } }", "{ quota: { usable_percent: 0 } }", "{ quota: { pacing: yes please } }", "{ quota: { max_age: soon } }", "{ quota: { refresh_interval: 0 } }", "{ speed: 3 }", "{ quota: { window: weekly } }", "5"]) {
      for (const key of ["quota_limits", "rate_limits"]) {
        const bad = await workspace({ "defaults/main.yaml": `${key}: ${block}\n`, "pr.yaml": steps });
        const loaded = await loadPlaybooks(bad);
        expect(JSON.stringify(loaded), `${key}: ${block}`).toContain("defaults/main.yaml");
        expect(loaded.entries[0]!.errors.length, `${key}: ${block}`).toBeGreaterThan(0);
      }
    }
    const own = await workspace({ "pr.yaml": `quota_limits: { steps: 2 }\n${steps}` });
    expect((await loadPlaybooks(own)).entries[0]!.errors.length).toBeGreaterThan(0);
  });

  it("refuses the removed rate_limit.estimate with a message saying so, in a playbook and in defaults", async () => {
    const steps = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n";
    const inPlaybook = await workspace({ "pr.yaml": `rate_limit: { priority: 1, estimate: 3 }\n${steps}` });
    expect((await loadPlaybooks(inPlaybook)).entries[0]!.errors.join("\n")).toMatch(/rate_limit\.estimate.*was removed/);
    const inDefaults = await workspace({ "defaults/main.yaml": "rate_limit: { estimate: 3 }\n", "pr.yaml": steps });
    const loaded = await loadPlaybooks(inDefaults);
    expect(JSON.stringify(loaded)).toMatch(/rate_limit\.estimate.*was removed/);
  });

  it("reads agent_rules: defaults first, then the playbook's, each once; absent means none", async () => {
    const steps = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n";
    const dir = await workspace({
      "defaults/main.yaml": 'agent_rules: ["  Prefer simple, separate shell commands.  ", "Check the listener first.", "Check the listener first."]\n',
      "pr.yaml": `agent_rules: ["Check the listener first.", "Be brief."]\n${steps}`,
      "plain.yaml": steps,
    });
    const entries = (await loadPlaybooks(dir)).entries;
    expect(entries.every((entry) => entry.errors.length === 0)).toBe(true);
    expect(entries.find((entry) => entry.id === "pr")!.playbook!.agentRules).toEqual(["Prefer simple, separate shell commands.", "Check the listener first.", "Be brief."]);
    expect(entries.find((entry) => entry.id === "plain")!.playbook!.agentRules).toEqual(["Prefer simple, separate shell commands.", "Check the listener first."]);
    const none = await workspace({ "plain.yaml": steps });
    expect((await loadPlaybooks(none)).entries[0]!.playbook!.agentRules).toEqual([]);
    const own = await workspace({ "pr.yaml": `agent_rules: [Be brief.]\n${steps}` });
    expect((await loadPlaybooks(own)).entries[0]!.playbook!.agentRules).toEqual(["Be brief."]);
  });

  it("adds a sub-playbook's agent_rules to its parent's", async () => {
    const steps = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n";
    const dir = await workspace({
      "defaults/main.yaml": "agent_rules: [Repo rule.]\n",
      "child.yaml": `agent_rules: [Child rule.]\n${steps}`,
      "parent.yaml": `agent_rules: [Parent rule.]\nsteps:\n  - { id: c, playbook: { name: child } }\n`,
    });
    const parent = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "parent")!;
    expect(parent.errors).toEqual([]);
    expect(parent.playbook!.agentRules).toEqual(["Repo rule.", "Parent rule.", "Child rule."]);
  });

  it("refuses a malformed agent_rules, in a playbook and in defaults", async () => {
    const steps = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n";
    const cases: Array<[string, RegExp]> = [
      ["agent_rules: be nice", /agent_rules: expected a list of strings/],
      ["agent_rules: { a: b }", /agent_rules: expected a list of strings/],
      ["agent_rules: [ok, 3]", /agent_rules\.1: expected a string/],
      ['agent_rules: ["  "]', /agent_rules\.0: empty rule/],
      [`agent_rules: ["${"x".repeat(501)}"]`, /agent_rules\.0: 501 characters, at most 500/],
      [`agent_rules: [${Array.from({ length: 21 }, (_, i) => `r${i}`).join(", ")}]`, /agent_rules: 21 rules, at most 20/],
    ];
    for (const [line, message] of cases) {
      const inPlaybook = (await loadPlaybooks(await workspace({ "pr.yaml": `${line}\n${steps}` }))).entries[0]!;
      expect(inPlaybook.errors.join("\n"), line).toMatch(message);
      const inDefaults = (await loadPlaybooks(await workspace({ "defaults/main.yaml": `${line}\n`, "pr.yaml": steps }))).entries[0]!;
      expect(inDefaults.errors.join("\n"), line).toMatch(message);
    }
  });

  it("refuses a bad or unknown slow_warning", async () => {
    const steps = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n";
    for (const block of ["{ runs: 2 }", "{ factor: 1 }", "{ every: 3 }", "3"]) {
      const dir = await workspace({ "pr.yaml": `slow_warning: ${block}\n${steps}` });
      expect((await loadPlaybooks(dir)).entries[0]!.errors.length, block).toBeGreaterThan(0);
    }
  });

  it("reads archive_agents on steps and in defaults; refuses it where there is no agent", async () => {
    const steps = "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n  - id: b\n    role: { name: investigator, prompt: go, archive_agents: true }\n";
    const dir = await workspace({ "defaults/main.yaml": "role: { archive_agents: false }\n", "pr.yaml": steps });
    const playbook = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "pr")!.playbook!;
    expect(playbook.steps.map((step) => step.archiveAgents)).toEqual([false, true]);

    const plain = await workspace({ "pr.yaml": "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n" });
    expect((await loadPlaybooks(plain)).entries[0]!.playbook!.steps[0]!.archiveAgents).toBeUndefined();

    const bad = await workspace({ "pr.yaml": "steps:\n  - id: a\n    role: { name: investigator, prompt: go }\n  - id: ok\n    gate: { question: Go? }\n    archive_agents: false\n    needs: [a]\n" });
    expect((await loadPlaybooks(bad)).entries.flatMap((entry) => entry.errors).join("\n")).toMatch(/step "ok": `archive_agents` only applies to an agent step/);
  });

  describe("step description", () => {
    it("is kept, trimmed, on an agent, script and gate step, and never put in the prompt", async () => {
      const dir = await workspace({
        "d.yaml": "steps:\n  - id: a\n    description: '  Why: reviews. How: reads the diff.  '\n    role: { name: reviewer, prompt: go }\n  - id: g\n    needs: [a]\n    description: Ask a human.\n    gate: { question: Go? }\n",
        "s.yaml": "steps:\n  - id: w\n    description: Waits for CI.\n    script: { run: wait.sh }\n",
      });
      await mkdir(path.join(dir, ".paseo/plugins/playbooks/scripts"), { recursive: true });
      await writeFile(path.join(dir, ".paseo/plugins/playbooks/scripts/wait.sh"), "#!/bin/sh\n", { mode: 0o755 });
      const entries = (await loadPlaybooks(dir)).entries;
      const d = entries.find((entry) => entry.id === "d")!;
      expect(d.errors).toEqual([]);
      const [a, g] = d.playbook!.steps;
      expect(a!.description).toBe("Why: reviews. How: reads the diff.");
      expect(g!.description).toBe("Ask a human.");
      expect(a!.prompt).not.toContain("reviews");
      expect(JSON.stringify(a!.inputs)).not.toContain("reviews");
      const s = entries.find((entry) => entry.id === "s")!;
      expect(s.errors).toEqual([]);
      expect(s.playbook!.steps[0]!.description).toBe("Waits for CI.");
    });
    it("is absent when not written", async () => {
      const dir = await workspace({ "d.yaml": "steps:\n  - { id: a, role: { name: reviewer } }\n" });
      const d = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "d")!;
      expect(d.playbook!.steps[0]!).not.toHaveProperty("description");
    });
    it("refuses an empty, blank, non-string or too long description", async () => {
      for (const value of ['""', "'   '", "[a]", `"${"x".repeat(2001)}"`]) {
        const dir = await workspace({ "d.yaml": `steps:\n  - id: a\n    description: ${value}\n    role: { name: reviewer }\n` });
        const d = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "d")!;
        expect(d.errors.join("\n")).toMatch(/description/);
      }
    });
    it("is accepted on an after-task step", async () => {
      const dir = await workspace({ "d.yaml": "steps:\n  - { id: a, role: { name: reviewer } }\nafter:\n  - id: retro\n    trigger: manual\n    description: Looks back.\n    role: { name: reviewer }\n" });
      const d = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "d")!;
      expect(d.errors).toEqual([]);
      expect(d.playbook!.steps.find((step) => step.id === "retro")?.description).toBe("Looks back.");
    });
  });

  it("refuses short_title on a playbook step", async () => {
    const dir = await workspace({
      "outer.yaml": "steps:\n  - { id: pr, playbook: { name: inner }, short_title: PR }\n",
      "inner.yaml": "steps:\n  - { id: review, role: { name: reviewer } }\n",
    });
    const entry = (await loadPlaybooks(dir)).entries.find((candidate) => candidate.id === "outer")!;
    expect(entry.errors.join("\n")).toMatch(/`short_title` does not apply to a playbook step/);
  });

  describe("step kind blocks", () => {
    const errorsOf = async (files: Record<string, string>, id = "pb") =>
      (await loadPlaybooks(await workspace(files))).entries.find((entry) => entry.id === id)!.errors;

    describe("manage", () => {
      const load = async (files: Record<string, string>) => (await loadPlaybooks(await workspace(files))).entries.find((entry) => entry.id === "pb")!;
      it("reads auto_start and notify on a step", async () => {
        const entry = await load({ "pb.yaml": "steps:\n  - { id: a, role: { name: reviewer }, manage: { auto_start: false, notify: true } }\n  - { id: b, needs: [a], role: { name: reviewer } }\n" });
        expect(entry.errors).toEqual([]);
        expect(entry.playbook!.steps[0]).toMatchObject({ autoStart: false, notify: true });
        expect(entry.playbook!.steps[1]!.autoStart).toBeUndefined();
        expect(entry.playbook!.steps[1]!.notify).toBeUndefined();
      });
      it("takes the defaults' manage, which a step overrides", async () => {
        const entry = await load({ "defaults/main.yaml": "manage: { auto_start: false, notify: true }\n", "pb.yaml": "steps:\n  - { id: a, role: { name: reviewer } }\n  - { id: b, needs: [a], role: { name: reviewer }, manage: { auto_start: true, notify: false } }\n" });
        expect(entry.errors).toEqual([]);
        expect(entry.playbook!.steps[0]).toMatchObject({ autoStart: false, notify: true });
        expect(entry.playbook!.steps[1]!.autoStart).toBeUndefined();
        expect(entry.playbook!.steps[1]!.notify).toBeUndefined();
      });
      it("refuses auto_start on a gate and an unknown key, and a flat field", async () => {
        expect((await load({ "pb.yaml": "steps:\n  - { id: g, gate: { question: Ok? }, manage: { auto_start: false } }\n" })).errors.join("\n")).toMatch(/manage.auto_start. only applies to an agent step/);
        expect((await load({ "pb.yaml": "steps:\n  - { id: a, role: { name: reviewer }, manage: { auto: false } }\n" })).errors.length).toBeGreaterThan(0);
      });
    });

    describe("role.completion.auto", () => {
      const step = (extra: string) => `
steps:
  - id: qa
    outcomes: [success, merged, needs_work, failure]
    on: { needs_work: { goto: qa, max_loops: 2 }, merged: end }
    role: { name: reviewer, completion: ${extra} }
`;
      it("reads the outcomes the plugin applies", async () => {
        const entry = (await loadPlaybooks(await workspace({ "pb.yaml": step("{ auto: [success, merged, needs_work] }") }))).entries.find((candidate) => candidate.id === "pb")!;
        expect(entry.errors).toEqual([]);
        expect(entry.playbook!.steps[0]!.autoComplete).toEqual(["success", "merged", "needs_work"]);
      });
      it("is unset by default", async () => {
        const entry = (await loadPlaybooks(await workspace({ "pb.yaml": "steps:\n  - { id: a, role: { name: reviewer } }\n" }))).entries.find((candidate) => candidate.id === "pb")!;
        expect(entry.playbook!.steps[0]!.autoComplete).toBeUndefined();
      });
      it("refuses an outcome the step does not declare", async () => {
        expect(await errorsOf({ "pb.yaml": step("{ auto: [success, nope] }") })).toEqual([expect.stringContaining('role.completion.auto: "nope" is not an outcome of this step')]);
      });
      it("refuses failures and asks", async () => {
        expect(await errorsOf({ "pb.yaml": step("{ auto: [failure] }") })).toEqual([expect.stringContaining('"failure" is a failure')]);
        const asks = `
steps:
  - id: qa
    outcomes: [success, asking]
    on: { asking: { ask: "Which way?" } }
    role: { name: reviewer, completion: { auto: [asking] } }
`;
        expect(await errorsOf({ "pb.yaml": asks })).toEqual([expect.stringContaining('"asking" opens an ask for a human')]);
      });
      it("refuses an empty list, a duplicate and an unknown key", async () => {
        expect((await errorsOf({ "pb.yaml": step("{ auto: [] }") })).length).toBeGreaterThan(0);
        expect((await errorsOf({ "pb.yaml": step("{ auto: [success], manager: false }") })).length).toBeGreaterThan(0);
        expect(await errorsOf({ "pb.yaml": step("{ auto: [success, success] }") })).toEqual([expect.stringContaining("duplicate outcome")]);
      });
      it("is refused on a gate, script, hand-off, branch and fan-out step", async () => {
        for (const kind of ["gate: { question: Ok? }", "script: { run: x.sh }", "handoff: { name: other }", "branch: { cases: [{ name: other }] }", "fanout: { playbook: sub, items: '[]', inputs: {} }"]) {
          const errors = await errorsOf({ "pb.yaml": `steps:\n  - { id: a, role: { name: reviewer, completion: { auto: [success] } }, ${kind} }\n` });
          expect(errors.some((message) => message.includes("set exactly one of"))).toBe(true);
        }
      });
    });

    it("reads each kind's block into the step", async () => {
      const dir = await workspace({
        "scripts/wait.sh": "#!/bin/sh\nexit 0\n",
        "sub.yaml": "steps:\n  - { id: look, role: { name: reviewer } }\n",
        "pb.yaml": `
steps:
  - id: review
    role:
      name: reviewer
      prompt: |
        Look closely.
      silence: 30m
      archive_agents: false
      agent: { model: claude-haiku-5-5 }
  - id: approve
    needs: [review]
    gate: { question: Ship it?, choices: { ship: ~, hold: { comment: required } } }
    on: { hold: { goto: review } }
  - id: wait
    needs: [approve]
    script: { run: wait.sh, poll: 30s }
  - id: sub
    needs: [wait]
    playbook: { name: sub }
`,
      });
      await chmod(path.join(dir, ".paseo/plugins/playbooks/scripts/wait.sh"), 0o755);
      const entry = (await loadPlaybooks(dir)).entries.find((candidate) => candidate.id === "pb")!;
      expect(entry.errors).toEqual([]);
      const byId = Object.fromEntries(entry.playbook!.steps.map((step) => [step.id, step]));
      expect(byId.review).toMatchObject({ kind: "agent", role: "reviewer", prompt: "Look closely.\n", silenceMs: 1_800_000, archiveAgents: false });
      expect(byId.review!.agent.model).toBe("claude-haiku-5-5");
      expect(byId.approve).toMatchObject({ kind: "gate", gate: "Ship it?", outcomes: ["ship", "hold"] });
      expect(byId.approve!.choices.map((choice) => [choice.id, choice.comment])).toEqual([["ship", "none"], ["hold", "required"]]);
      expect(byId.wait).toMatchObject({ kind: "script", script: ".paseo/plugins/playbooks/scripts/wait.sh", pollMs: 30_000 });
      expect(byId["sub.look"]).toMatchObject({ kind: "agent", role: "reviewer" });
    });

    it("refuses the plain-string form with the block to write", async () => {
      const errors = await errorsOf({
        "sub.yaml": "steps:\n  - { id: look, role: { name: reviewer } }\n",
        "pb.yaml": `
steps:
  - id: review
    role: reviewer
    prompt: Look closely.
  - id: approve
    needs: [review]
    gate: Ship it?
  - id: sub
    needs: [approve]
    playbook: sub
after:
  - id: wait
    script: wait_ci
    poll: 30s
`,
      });
      expect(errors).toContain('.paseo/plugins/playbooks/pb.yaml: step "review": role: write `role: { name: reviewer, prompt: Look closely. }`');
      expect(errors).toContain('.paseo/plugins/playbooks/pb.yaml: step "approve": gate: write `gate: { question: Ship it? }`');
      expect(errors).toContain('.paseo/plugins/playbooks/pb.yaml: step "sub": playbook: write `playbook: { name: sub }`');
      expect(errors).toContain('.paseo/plugins/playbooks/pb.yaml: after "wait": script: write `script: { run: wait_ci, poll: 30s }`');
    });

    it("refuses a kind field written flat on the step, with where it moved", async () => {
      const errors = await errorsOf({
        "pb.yaml": `
steps:
  - id: review
    role: { name: reviewer }
    prompt: "Review {{ inputs.x }}"
    silence: 30m
    agent: { model: claude-haiku-5-5 }
  - id: approve
    needs: [review]
    gate: { question: Ship it? }
    choices: { ship: ~, hold: ~ }
  - id: other
    needs: [approve]
    role: { name: reviewer }
    archive_agents: false
    poll: 1m
`,
      });
      const at = ".paseo/plugins/playbooks/pb.yaml";
      expect(errors).toContain(
        `${at}: step "review": \`prompt\`, \`silence\` and \`agent\` moved under \`role:\`: write \`role: { name: reviewer, prompt: "Review {{ inputs.x }}", silence: 30m, agent: { model: claude-haiku-5-5 } }\``,
      );
      expect(errors).toContain(`${at}: step "approve": \`choices\` moved under \`gate:\`: write \`gate: { question: Ship it?, choices: { ship: ~, hold: ~ } }\``);
      expect(errors).toContain(`${at}: step "other": \`archive_agents\` moved under \`role:\`: write \`role: { name: reviewer, archive_agents: false }\``);
      expect(errors).toContain(`${at}: step "other": \`poll\` only applies to a script step (under \`script:\`)`);
    });

    it("loads script.wake_on and refuses its misuse", async () => {
      const files = {
        "scripts/wait.sh": "#!/bin/sh\n",
        "ok.yaml": `
steps:
  - id: wait
    script:
      run: wait.sh
      poll: 10m
      wake_on:
        - { types: [job.advanced, job.settled], filter: { playbook: other_pipeline, stage: production } }
        - { types: ["step.*"] }
        - { types: [job.boarded, job.joined], filter: { station: staging, trainRunId: b1 } }
`,
        "schema.yaml": `
steps:
  - id: e
    role: { name: reviewer, wake_on: [{ types: [job.settled] }] }
`,
        "empty.yaml": `
steps:
  - id: f
    script: { run: wait.sh, poll: 1m, wake_on: [] }
`,
        "bad.yaml": `
steps:
  - id: a
    script: { run: wait.sh, wake_on: [{ types: [job.settled] }] }
  - id: b
    needs: [a]
    script: { run: wait.sh, poll: 1m, wake_on: [{ types: [job.settledd] }] }
  - id: c
    needs: [b]
    script: { run: wait.sh, poll: 1m, wake_on: [{ types: [job.settled], filter: { nope: 1 } }] }
  - id: d
    needs: [c]
    role: { name: reviewer }
    wake_on: [{ types: [job.settled] }]
  - id: g
    needs: [d]
    script: { run: wait.sh, poll: 1m, wake_on: [{ types: [job.settled], filter: { olderThanMinutes: 5 } }] }
`,
      };
      const dir = await workspace(files);
      await chmod(path.join(dir, ".paseo/plugins/playbooks/scripts/wait.sh"), 0o755);
      const result = await loadPlaybooks(dir);
      const ok = result.entries.find((candidate) => candidate.id === "ok")!;
      expect(ok.errors).toEqual([]);
      const wait = ok.playbook!.steps.find((step) => step.id === "wait")!;
      expect(wait.wakeOn).toEqual([
        { types: ["job.advanced", "job.settled"], filter: { playbook: "other_pipeline", stage: "production" } },
        { types: ["step.*"], filter: {} },
        // The deprecated names (ADR 2026-11-12-stage-batch-rename) still load: the events carry both.
        { types: ["job.boarded", "job.joined"], filter: { station: "staging", trainRunId: "b1" } },
      ]);
      const errors = result.entries.find((candidate) => candidate.id === "bad")!.errors.join("\n");
      expect(errors).toMatch(/step "a": script.wake_on needs `poll`/);
      expect(errors).toMatch(/step "b": script.wake_on\[0\]: no event type matches "job.settledd" \(known: .*job.settled/);
      expect(errors).toMatch(/step "c": script.wake_on\[0\]: filter "nope" is not a field of job.settled \(fields: .*stage/);
      expect(errors).toContain('step "d": `wake_on` only applies to a script step (under `script:`)');
      expect(result.entries.find((candidate) => candidate.id === "schema")!.errors.join("\n")).toMatch(/steps.0.role: Unrecognized key: "wake_on"/);
      expect(result.entries.find((candidate) => candidate.id === "empty")!.errors.join("\n")).toMatch(/steps.0.script.wake_on/);
      expect(errors).toMatch(/step "g": script.wake_on\[0\]: filter "olderThanMinutes" is only for subscribe_events/);
    });

    it("loads script.interpreter and refuses an empty one", async () => {
      const files = {
        "scripts/run.py": "print(1)\n",
        "ok.yaml": "steps:\n  - id: a\n    script: { run: run.py, interpreter: python }\n  - id: b\n    needs: [a]\n    script: { run: run.py }\n",
        "empty.yaml": "steps:\n  - id: a\n    script: { run: run.py, interpreter: '' }\n",
      };
      const dir = await workspace(files);
      await chmod(path.join(dir, ".paseo/plugins/playbooks/scripts/run.py"), 0o755);
      const result = await loadPlaybooks(dir);
      const ok = result.entries.find((candidate) => candidate.id === "ok")!;
      expect(ok.errors).toEqual([]);
      expect(ok.playbook!.steps.find((step) => step.id === "a")!.interpreter).toBe("python");
      expect(ok.playbook!.steps.find((step) => step.id === "b")!.interpreter).toBeUndefined();
      expect(result.entries.find((candidate) => candidate.id === "empty")!.errors.join("\n")).toMatch(/steps.0.script.interpreter/);
    });

    it("refuses an unknown key or a missing required field in a block", async () => {
      expect(await errorsOf({ "pb.yaml": "steps:\n  - id: a\n    role: { name: reviewer, promt: hi }\n" })).toEqual([
        '.paseo/plugins/playbooks/pb.yaml: steps.0.role: Unrecognized key: "promt"',
      ]);
      expect((await errorsOf({ "pb.yaml": "steps:\n  - id: a\n    script: { run: x.sh, timeout: 5m }\n" })).join("\n")).toMatch(/steps.0.script: Unrecognized key: "timeout"/);
      expect((await errorsOf({ "pb.yaml": "steps:\n  - id: a\n    gate: { choices: { ok: ~ } }\n" })).join("\n")).toMatch(/steps.0.gate.question: Invalid input/);
      expect((await errorsOf({ "pb.yaml": "steps:\n  - id: a\n    role: { name: reviewer }\nafter:\n  - id: b\n    playbook: { name: x, inputs: {} }\n" })).join("\n")).toMatch(
        /after.0.playbook: Unrecognized key: "inputs"/,
      );
    });

    it("keeps the shared fields on the step and refuses them on the kinds they do not fit", async () => {
      const errors = (
        await errorsOf({
          "sub.yaml": "steps:\n  - { id: look, role: { name: reviewer } }\n",
          "pb.yaml": "steps:\n  - id: a\n    gate: { question: Go? }\n    timeout: 5m\n  - id: b\n    needs: [a]\n    playbook: { name: sub }\n    outputs: { x: {} }\n",
        })
      ).join("\n");
      expect(errors).toMatch(/step "a": `timeout` does not apply to a gate/);
      expect(errors).toMatch(/step "b": `outputs` does not apply to a playbook step/);
    });

    it("reads silence and archive_agents under role: in the defaults, and refuses them flat", async () => {
      const steps = "steps:\n  - { id: a, role: { name: reviewer } }\n";
      const dir = await workspace({ "defaults/main.yaml": "timeout: 1h\nrole: { silence: 20m, archive_agents: false }\n", "pb.yaml": steps });
      const step = (await loadPlaybooks(dir)).entries[0]!.playbook!.steps[0]!;
      expect(step).toMatchObject({ timeoutMs: 3_600_000, silenceMs: 1_200_000, archiveAgents: false });

      const old = await errorsOf({ "defaults/main.yaml": "silence: 20m\narchive_agents: false\n", "pb.yaml": steps });
      expect(old).toContain(
        ".paseo/plugins/playbooks/defaults/main.yaml: `silence` and `archive_agents` moved under `role:`: write `role: { silence: 20m, archive_agents: false }`",
      );
      expect((await errorsOf({ "defaults/main.yaml": "role: { silence: 20m, prompt: hi }\n", "pb.yaml": steps })).join("\n")).toMatch(
        /defaults\/main.yaml: role: Unrecognized key: "prompt"/,
      );
    });
  });

  it("refuses the removed next key", async () => {
    const dir = await workspace({
      "first.yaml": `
next: [{ playbook: second }]
steps:
  - { id: a, role: { name: reviewer } }
`,
      "second.yaml": "steps:\n  - { id: b, role: { name: reviewer } }\n",
    });
    const first = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "first")!;
    expect(first.playbook).toBeNull();
    expect(first.errors.join("\n")).toMatch(/`next` was removed/);
  });

  it("lists manager instructions: the repository's, the playbook's, then each sub-playbook's once", async () => {
    const dir = await workspace({
      "defaults/manager.md": "Post updates in #releases.\n",
      "outer.yaml": `
manager: { prompt: "Brief steps in French." }
steps:
  - { id: a, playbook: { name: inner } }
  - { id: b, playbook: { name: inner }, needs: [a] }
  - { id: c, playbook: { name: quiet }, needs: [b] }
after:
  - { id: retro, playbook: { name: retro } }
`,
      "inner.yaml": "manager:\n  prompt: |\n    Check the PR exists.\nsteps:\n  - { id: x, playbook: { name: deep } }\n",
      "deep.yaml": "manager: { prompt: Read the CI logs. }\nsteps:\n  - { id: y, role: { name: reviewer } }\n",
      "quiet.yaml": "manager: { prompt: \"  \" }\nsteps:\n  - { id: z, role: { name: reviewer } }\n",
      "retro.yaml": "manager: { prompt: Keep the retro short. }\nsteps:\n  - { id: r, role: { name: reviewer } }\n",
    });
    const outer = (await loadPlaybooks(dir)).entries.find((entry) => entry.id === "outer")!;
    expect(outer.errors).toEqual([]);
    expect(outer.playbook!.managerInstructions).toEqual([
      { playbook: null, text: "Post updates in #releases." },
      { playbook: "outer", text: "Brief steps in French." },
      { playbook: "inner", text: "Check the PR exists." },
      { playbook: "deep", text: "Read the CI logs." },
      { playbook: "retro", text: "Keep the retro short." },
    ]);
  });

  it("has no manager instructions by default; refuses an empty defaults/manager.md and unknown manager keys", async () => {
    const step = "steps:\n  - { id: a, role: { name: reviewer } }\n";
    const plain = await workspace({ "pr.yaml": step });
    expect((await loadPlaybooks(plain)).entries[0]!.playbook!.managerInstructions).toEqual([]);
    expect((await loadPlaybooks(plain)).entries[0]!.playbook!.managerMode).toBe("caller");
    const dedicated = await workspace({ "pr.yaml": `manager: { mode: dedicated }\n${step}` });
    expect((await loadPlaybooks(dedicated)).entries[0]!.playbook!.managerMode).toBe("dedicated");
    const empty = await workspace({ "pr.yaml": step, "defaults/manager.md": "\n" });
    expect((await loadPlaybooks(empty)).entries[0]!.errors.join("\n")).toMatch(/defaults\/manager\.md: empty/);
    const unknown = await workspace({ "pr.yaml": `manager: { mode: default }\n${step}` });
    const entry = (await loadPlaybooks(unknown)).entries[0]!;
    expect(entry.playbook).toBeNull();
    expect(entry.errors.join("\n")).toMatch(/manager/);
  });

  it("also loads .paseo/playbooks/, with its own roles", async () => {
    const dir = await workspace({ "lite.yaml": "steps:\n  - { id: a, role: { name: reviewer } }\n" }, true, ".paseo/playbooks");
    expect(await hasPlaybooks(dir)).toBe(true);
    const result = await loadPlaybooks(dir);
    expect(result.roots).toEqual([path.join(dir, ".paseo/playbooks")]);
    const [entry] = result.entries;
    expect(entry!.errors).toEqual([]);
    expect(entry!.file).toBe(".paseo/playbooks/lite.yaml");
  });

  it("merges both folders and reports a playbook id defined in both", async () => {
    const dir = await workspace({ "one.yaml": "steps:\n  - { id: a, role: { name: reviewer } }\n", "same.yaml": "steps:\n  - { id: a, role: { name: reviewer } }\n" });
    await workspace({ "two.yaml": "steps:\n  - { id: b, role: { name: local_qa } }\n", "same.yaml": "steps:\n  - { id: b, role: { name: local_qa } }\n" }, true, ".paseo/playbooks", dir);
    const result = await loadPlaybooks(dir);
    expect(result.roots).toHaveLength(2);
    const byFile = Object.fromEntries(result.entries.map((entry) => [entry.file, entry]));
    expect(byFile[".paseo/plugins/playbooks/one.yaml"]!.playbook).not.toBeNull();
    expect(byFile[".paseo/playbooks/two.yaml"]!.playbook).not.toBeNull();
    for (const file of [".paseo/plugins/playbooks/same.yaml", ".paseo/playbooks/same.yaml"]) {
      expect(byFile[file]!.playbook).toBeNull();
      expect(byFile[file]!.errors.join("\n")).toMatch(/playbook id "same" is also defined in/);
    }
  });

  it("does not share roles across folders", async () => {
    const dir = await workspace({}, true);
    await workspace({ "solo.yaml": "steps:\n  - { id: a, role: { name: reviewer } }\n" }, false, ".paseo/playbooks", dir);
    const [entry] = (await loadPlaybooks(dir)).entries;
    expect(entry!.errors.join("\n")).toMatch(/\.paseo\/playbooks\/roles\/reviewer\/role\.yaml: file not found/);
  });
});

describe("fanout admission", () => {
  it.each([
    ["admission: { limit_input: slots, keys_input: keys, manual: false }", true],
    ["admission: { limit_input: typo }", false],
    ["admission: { limit_input: slots, keys_input: typo }", false],
    ["admission: { limit_input: slots, manual: 'false' }", false],
    ["admission: { limit_input: slots, extra: yes }", false],
    ["admission: true", false], ["limit_input: slots", false], ["initial: true", false],
  ])("checks %s", async (option, valid) => {
    const dir = await workspace({
      "child.yaml": "steps: [{ id: change, role: { name: implementer } }]",
      "batch.yaml": `steps:
  - id: batch
    inputs: { keys: '["a"]', slots: "1" }
    fanout:
      playbook: child
      items: "{{ inputs.keys }}"
      ${option}
`,
    });
    const batch = (await loadPlaybooks(dir)).entries.find(e => e.id === "batch")!;
    expect(Boolean(batch.playbook), batch.errors.join()).toBe(valid);
    if (valid) expect(batch.playbook!.steps[0]?.fanout?.admission).toEqual({ limitInput: "slots", keysInput: "keys", manual: false });
  });
});

describe("permissions.allow", () => {
  const rule = "{ provider: copilot, tool: execute, command: git status }";
  const defaults = `permissions: { on_request: escalate, allow: [${rule}] }`;
  async function load(block: string, step = "") {
    const dir = await workspace({
      "defaults/main.yaml": defaults,
      "main.yaml": `title: Main\n${block}\nsteps:\n  - id: work\n    role: { name: implementer }\n    ${step}\n`,
    });
    return (await loadPlaybooks(dir)).entries[0]!;
  }
  it("inherits only when absent and replaces exceptions as a unit", async () => {
    expect((await load("")).playbook!.permissions.allow).toHaveLength(1);
    expect((await load(defaults.replace("git status", "git diff"))).playbook!.permissions.allow?.map(r => r.command)).toEqual(["git diff"]);
    for (const policy of ["escalate", "deny", "authorize"]) {
      expect((await load(`permissions: { on_request: ${policy} }`)).playbook!.permissions.allow).toBeUndefined();
    }
  });
  it("rejects implicit escalation, incompatible policies, unsafe commands, typos and step placement", async () => {
    for (const block of [defaults.replace("on_request: escalate, ", ""), defaults.replace("escalate", "deny"),
      defaults.replace("escalate", "authorize"), defaults.replace("copilot", "claude"), defaults.replace("tool:", "tools:"),
      defaults.replace("git status", "git *"), defaults.replace("git status", "git status && echo hi")]) {
      expect((await load(block)).errors.join()).toMatch(/permissions/);
    }
    expect((await load("", defaults)).errors.join()).toMatch(/permissions/);
  });
});
