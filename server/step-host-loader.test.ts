import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stepHost } from "../shared/types";
import { loadPlaybooks, loadProjectPlaybooksManager } from "./loader";

const EXAMPLES = path.resolve(__dirname, "..", "examples");
const temps: string[] = [];
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const HOST = { serverId: "srv_gpu", cwd: "/home/me/repo" };
const TIERS = `
tiers:
  gpu: { provider: claude, model: claude-opus-5-5, host: { serverId: srv_gpu, cwd: /home/me/repo } }
  here: { provider: claude, model: claude-haiku-5-5 }
`;

async function dirWith(files: Record<string, string>, defaults: string) {
  const dir = await mkdtemp(path.join(tmpdir(), "step-host-"));
  temps.push(dir);
  const root = path.join(dir, ".paseo/playbooks");
  await cp(path.join(EXAMPLES, ".paseo/plugins/playbooks/roles"), path.join(root, "roles"), { recursive: true });
  for (const [name, body] of Object.entries({ "defaults/main.yaml": defaults, ...files })) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), body);
  }
  return dir;
}
async function load(source: string, defaults = TIERS, files: Record<string, string> = {}) {
  const { entries } = await loadPlaybooks(await dirWith({ "p.yaml": source, ...files }, defaults));
  return entries.find((entry) => entry.id === "p")!;
}
const one = (role: string, extra = "") => `title: P\n${extra}steps:\n  - id: work\n    role: ${role}\n`;
const errorsOf = async (source: string, defaults = TIERS, files: Record<string, string> = {}) => (await load(source, defaults, files)).errors.join("\n");
const hostOf = async (source: string, defaults = TIERS, files: Record<string, string> = {}) => {
  const entry = await load(source, defaults, files);
  expect(entry.errors).toEqual([]);
  return stepHost(entry.playbook!.steps[0]!);
};

describe("host on a tier and on role.route", () => {
  it("is accepted on both, the route's winning; such a step never reuses its agent", async () => {
    const entry = await load(one("{ name: implementer, agent: { tier: gpu } }"));
    expect(entry.errors).toEqual([]);
    expect(entry.playbook!.steps[0]!.agent.host).toEqual(HOST);
    expect(entry.playbook!.steps[0]!.reuseAgentOnReentry).toBe(false);
    const route = 'route: { provider: claude, model: claude-opus-5-5, host: { serverId: srv_b, cwd: "C:\\\\repo" } }';
    expect(await hostOf(one(`{ name: implementer, agent: { tier: gpu }, ${route} }`))).toEqual({ serverId: "srv_b", cwd: "C:\\repo" });
    expect(await hostOf(one("{ name: implementer, route: { provider: claude, model: x }, agent: { tier: gpu } }"))).toEqual(HOST);
  });

  it("is accepted on a list with a single target", async () => {
    expect(await hostOf(one("{ name: implementer, agent: { tier: gpu } }"), "tiers:\n  gpu:\n    - { provider: claude, model: m, host: { serverId: srv_gpu, cwd: /home/me/repo } }\n")).toEqual(HOST);
  });

  it("leaves local steps as they were", async () => {
    const step = (await load(one("{ name: implementer, agent: { tier: here } }"))).playbook!.steps[0]!;
    expect(stepHost(step)).toBeNull();
    expect(step.agent).not.toHaveProperty("host");
    expect(step.reuseAgentOnReentry).toBe(true);
  });

  it("belongs to the tier: another tier replaces it, a model override keeps it", async () => {
    const defaults = `${TIERS}agent: { tier: gpu }\n`;
    expect(await hostOf(one("{ name: implementer }"), defaults)).toEqual(HOST);
    expect(await hostOf(one("{ name: implementer, agent: { tier: here } }"), defaults)).toBeNull();
    expect(await hostOf(one("{ name: implementer, agent: { provider: codex, model: gpt-5.5 } }"), defaults)).toEqual(HOST);
    expect(await hostOf(one("{ name: implementer, agent: { tier: gpu, model: claude-sonnet-5-5 } }"))).toEqual(HOST);
  });

  it("does not follow the defaults' agent into the manager", async () => {
    const entry = await load(one("{ name: implementer }"), `${TIERS}agent: { tier: gpu }\n`);
    expect(entry.playbook!.manager).toEqual({ provider: "claude", model: "claude-opus-5-5" });
  });
});

describe("host refused at load time", () => {
  const tier = (host: string) => `tiers:\n  gpu: { provider: claude, model: m, host: ${host} }\n`;
  const GPU = "{ name: implementer, agent: { tier: gpu } }";

  it.each([
    ["a relative cwd", "{ serverId: s, cwd: repo }", /must be an absolute path/],
    ["a home shorthand", '{ serverId: s, cwd: "~/repo" }', /must be an absolute path/],
    ["a missing cwd", "{ serverId: s }", /cwd/],
    ["a missing serverId", "{ cwd: /r }", /serverId/],
    ["an empty serverId", '{ serverId: "", cwd: /r }', /host id from list_hosts/],
    ["a template", '{ serverId: s, cwd: "/r/{{ inputs.x }}" }', /template is not accepted/],
    ["an unknown key", "{ serverId: s, cwd: /r, branch: b }", /branch/],
  ])("%s", async (_name, host, message) => {
    expect(await errorsOf(one(GPU), tier(host))).toMatch(message);
  });

  it("a template or a relative cwd in a route", async () => {
    expect(await errorsOf(one("{ name: implementer, route: { provider: claude, model: m, host: { serverId: s, cwd: here } } }"))).toMatch(/must be an absolute path/);
  });

  it("an inline agent block, at every layer", async () => {
    const inline = "{ provider: claude, model: m, host: { serverId: s, cwd: /r } }";
    expect(await errorsOf(one(`{ name: implementer, agent: ${inline} }`))).toMatch(/`host` is not set in an `agent` block/);
    expect(await errorsOf(one("{ name: implementer }", `agent: ${inline}\n`))).toMatch(/`host` is not set in an `agent` block/);
    expect(await errorsOf(one("{ name: implementer }"), `agent: ${inline}\n`)).toMatch(/`host` is not set in an `agent` block/);
    expect(await errorsOf(one("{ name: r }"), TIERS, { "roles/r/role.yaml": `agent: ${inline}\n`, "roles/r/instructions.md": "Do it." })).toMatch(/`host` is not set in an `agent` block/);
  });

  it("isolation: worktree, from the playbook, the defaults or a parent playbook", async () => {
    const message = /step "work": `host` \(srv_gpu\) does not work with `isolation: \{ mode: worktree \}`/;
    expect(await errorsOf(one(GPU, "isolation: { mode: worktree }\n"))).toMatch(message);
    expect(await errorsOf(one(GPU), `${TIERS}isolation: { mode: worktree }\n`)).toMatch(message);
    const parent = "title: P\nisolation: { mode: worktree }\nsteps:\n  - id: sub\n    playbook: { name: child }\n";
    expect(await errorsOf(parent, TIERS, { "child.yaml": one(GPU).replace("title: P", "title: C") })).toMatch(/step "sub\.work": `host`/);
  });

  it("a readonly role", async () => {
    expect(await errorsOf(one("{ name: investigator, agent: { tier: gpu } }"))).toMatch(/does not work with the readonly role "investigator"/);
  });

  it("a step that implements a reviewed plan", async () => {
    const source = `title: P
inputs: { plan: {}, verification_map: {} }
steps:
  - id: review
    role: { name: reviewer }
    inputs: { plan: "{{ playbook.inputs.plan }}", verification_map: "{{ playbook.inputs.verification_map }}" }
    outcomes: [approved, revise]
    on: { revise: fail }
  - id: work
    needs: [review]
    role: ${GPU}
`;
    expect(await errorsOf(source)).toMatch(/step "work": `host` \(srv_gpu\) cannot implement a reviewed plan/);
  });

  it("a wrong tier is named only when it has a host: without one the text is the one of a plugin without hosts", async () => {
    const bad = (entry: string) => errorsOf(one("{ name: implementer }"), `tiers:\n  gpu: ${entry}\n`);
    // Main's texts, word for word.
    for (const [entry, text] of [
      ["{ provider: 3 }", "tiers.gpu: Invalid input"],
      ["{ provider: 3, modle: x }", "tiers.gpu: Invalid input"],
      ["[{ provider: 3 }, { model: 4, x: 1 }]", "tiers.gpu: Invalid input"],
      ["claude", "tiers.gpu: Invalid input"],
      ["{ provider: claude, modle: x }", 'tiers.gpu: Unrecognized key: "modle"'],
      ["[]", "tiers.gpu: Too small: expected array to have >=1 items"],
    ]) expect(await bad(entry!)).toBe(`.paseo/playbooks/defaults/main.yaml: ${text}`);
    expect(await bad("{ provider: 3, host: { serverId: s, cwd: /r } }")).toMatch(/tiers\.gpu: provider: /);
  });

  it("a tier whose targets do not all name the same host and cwd", async () => {
    const pair = (a: string, b: string) => errorsOf(one("{ name: implementer }"), `tiers:\n  gpu:\n    - { provider: claude, model: m${a} }\n    - { provider: codex, model: n${b} }\n`);
    const at = (serverId: string, cwd: string) => `, host: { serverId: ${serverId}, cwd: ${cwd} }`;
    for (const [a, b] of [["", at("s", "/r")], [at("s", "/r"), ""], [at("s", "/r"), at("t", "/r")], [at("s", "/r"), at("s", "/other")]]) {
      expect(await pair(a!, b!)).toMatch(/tiers\.gpu: every target of a tier with a `host` must name the same one/);
    }
    expect(await pair(at("s", "/r"), at("s", "/r"))).toBe("");
  });

  it("providers.fallback entries", async () => {
    expect(await errorsOf(one("{ name: implementer }"), "providers: { fallback: [{ provider: claude, model: m, host: { serverId: s, cwd: /r } }] }\n")).toMatch(/providers\.fallback/);
  });

  it("pace fallback on the step; agent reuse is accepted when it is written", async () => {
    const reuse = async (role: string) => (await load(one(role))).playbook!.steps[0]!.reuseAgentOnReentry;
    expect(await reuse("{ name: implementer, agent: { tier: gpu }, reentry: { reuse_agent: true } }")).toBe(true);
    expect(await reuse("{ name: implementer, agent: { tier: gpu } }")).toBe(false);
    expect(await errorsOf(one("{ name: implementer, agent: { tier: gpu }, pacing: { on_hold: fallback } }"))).toMatch(/role\.pacing\.on_hold/);
    expect(await hostOf(one("{ name: implementer, agent: { tier: gpu }, reentry: { reuse_agent: false } }"))).toEqual(HOST);
  });

  it("the manager and the Project Playbooks Manager; a gate's decider only without worktrees and singletons", async () => {
    expect(await errorsOf(one("{ name: implementer }"), `${TIERS}manager: { tier: gpu }\n`)).toMatch(/manager: a Playbook Manager runs on the plugin's own daemon and its tier "gpu" has a `host`/);
    const gate = (head = "") => `title: P\n${head}steps:\n  - id: ok\n    gate: { question: "Ship?", decider: { by: role, role: reviewer, agent: { tier: gpu } } }\n`;
    expect((await load(gate())).playbook!.steps[0]!.decider!.agent!.host).toEqual(HOST);
    expect(await errorsOf(gate("isolation: { mode: worktree }\n"))).toMatch(/step "ok": its decider's `host` \(srv_gpu\) does not work with `isolation: \{ mode: worktree \}`/);
    expect(await errorsOf(gate("singleton: {}\n"))).toMatch(/decider's `host` \(srv_gpu\) does not work in a singleton/);
    const dir = await dirWith({ "project_manager/project_manager.yaml": "project_playbooks_manager: { tier: gpu, subagents: { tier: gpu } }\n" }, TIERS);
    const errors = (await loadProjectPlaybooksManager(dir)).errors.join("\n");
    expect(errors).toMatch(/a Project Playbooks Manager runs on the plugin's own daemon/);
    expect(errors).toMatch(/a Project Playbooks Manager's subagent runs/);
  });

  it("a singleton", async () => {
    expect(await errorsOf(one("{ name: investigator, agent: { tier: gpu } }", "singleton: {}\n"))).toMatch(/does not work in a singleton/);
  });
});

describe("editing steps that may overlap", () => {
  const OVERLAP = /steps "a" and "b" can run at the same time and both may edit files/;
  const tiers = `${TIERS}  gpu2: { provider: claude, model: m, host: { serverId: srv_gpu, cwd: /home/me/other } }
  mac: { provider: claude, model: m, host: { serverId: srv_mac, cwd: /home/me/repo } }
`;
  const two = (a: string, b: string, needs = "") => `title: P\nsteps:\n  - id: a\n    role: { name: implementer, agent: { tier: ${a} } }\n  - id: b\n${needs}    role: { name: implementer, agent: { tier: ${b} } }\n`;

  it.each([["gpu", "mac"], ["gpu", "here"], ["here", "gpu"]])("are accepted on different hosts (%s and %s)", async (a, b) => {
    expect(await errorsOf(two(a, b), tiers)).toBe("");
  });

  it.each([["here", "here"], ["gpu", "gpu"], ["gpu", "gpu2"]])("are refused on the same one, whatever the cwd (%s and %s)", async (a, b) => {
    expect(await errorsOf(two(a, b), tiers)).toMatch(OVERLAP);
    expect(await errorsOf(two(a, b, "    needs: [a]\n"), tiers)).toBe("");
  });
});

describe("permissions.remote", () => {
  const RULE = "{ provider: copilot, tool: execute, command: git status }";
  const OTHER = "{ provider: copilot, tool: execute, command: git diff }";
  const rule = (command: string) => ({ provider: "copilot", tool: "execute", command });
  const permissions = async (own: string, defaults = "") => {
    const entry = await load(one("{ name: implementer }", own ? `permissions: ${own}\n` : ""), defaults ? `permissions: ${defaults}\n` : "");
    expect(entry.errors).toEqual([]);
    return entry.playbook!.permissions;
  };

  it("is accepted in a playbook and in the defaults, beside the local policy", async () => {
    const block = `{ on_request: authorize, remote: { on_request: escalate, allow: [${RULE}] } }`;
    const loaded = { onRequest: "authorize", remote: { onRequest: "escalate", allow: [rule("git status")] } };
    expect(await permissions(block)).toEqual(loaded);
    expect(await permissions("", block)).toEqual(loaded);
  });

  it("is left out when it is not written, so the default is worked out for each request", async () => {
    expect(await permissions("")).toStrictEqual({ onRequest: "authorize", allow: undefined });
    expect(await permissions("{ on_request: deny }")).not.toHaveProperty("remote");
  });

  it.each([
    ["allow without on_request", `{ remote: { allow: [${RULE}] } }`, /permissions\.remote\.allow: permissions\.remote\.allow requires explicit on_request: escalate in the same block/],
    ["allow with authorize", `{ remote: { on_request: authorize, allow: [${RULE}] } }`, /requires explicit on_request: escalate/],
    ["allow with escalate only in the outer block", `{ on_request: escalate, remote: { allow: [${RULE}] } }`, /permissions\.remote\.allow requires/],
    ["an unknown value", "{ remote: { on_request: always } }", /permissions\.remote\.on_request/],
    ["an unknown key", "{ remote: { on_requests: deny } }", /permissions\.remote.*on_requests/],
    ["a nested remote", "{ remote: { remote: { on_request: deny } } }", /permissions\.remote.*remote/],
  ])("refuses %s, in a playbook and in the defaults", async (_name, block, message) => {
    expect(await errorsOf(one("{ name: implementer }", `permissions: ${block}\n`), "")).toMatch(message);
    expect(await errorsOf(one("{ name: implementer }"), `permissions: ${block}\n`)).toMatch(message);
  });

  it("resolves field by field over the defaults; a playbook's own remote block replaces the inherited exceptions", async () => {
    const defaults = `{ on_request: deny, remote: { on_request: escalate, allow: [${RULE}] } }`;
    const inherited = { onRequest: "escalate", allow: [rule("git status")] };
    expect(await permissions("{ on_request: authorize }", defaults)).toEqual({ onRequest: "authorize", remote: inherited });
    expect(await permissions("{ remote: { on_request: authorize } }", defaults)).toEqual({ onRequest: "deny", remote: { onRequest: "authorize" } });
    expect(await permissions(`{ remote: { on_request: escalate, allow: [${OTHER}] } }`, defaults)).toEqual({ onRequest: "deny", remote: { onRequest: "escalate", allow: [rule("git diff")] } });
    expect(await permissions("{ remote: {} }", defaults)).toEqual({ onRequest: "deny", remote: { onRequest: "escalate" } });
  });
});
