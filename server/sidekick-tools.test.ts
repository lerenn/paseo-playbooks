import { describe, expect, it, vi } from "vitest";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { SIDEKICK_PLUGIN_TOOLS } from "./sidekick";
import { deferGateTool, getSidekickTool, managerTools, resumeGateTool, returnGateTool, runTools, sidekickStartTools, sidekickTool, validateTool } from "./tools";
import type { Runtime } from "./runtime";

const runtime = {} as Runtime;

describe("the Sidekick's tools", () => {
  const given = [...sidekickStartTools(runtime), ...runTools(runtime), getSidekickTool(), validateTool(runtime), sidekickTool(runtime), resumeGateTool(runtime), deferGateTool(runtime), returnGateTool(runtime)].map((tool) => tool.name);

  it("gets start_playbook and list_playbooks, and no other manager tool", () => {
    expect(sidekickStartTools(runtime).map((tool) => tool.name).sort()).toEqual(["list_playbooks", "start_playbook"]);
    expect(managerTools(runtime).map((tool) => tool.name)).toEqual(expect.arrayContaining(["start_playbook", "settle_job"]));
    expect(given).not.toContain("settle_job");
  });

  it("is given every plugin tool it is preapproved for", () => {
    for (const name of SIDEKICK_PLUGIN_TOOLS) expect(given, name).toContain(name);
  });

  it("is given the job and slow-step tools", () => {
    expect(given).toEqual(expect.arrayContaining(["record_followup", "requeue_job", "list_runs", "start_after_task"]));
  });
});

describe("get_sidekick", () => {
  function fixture() {
    const localList = vi.fn().mockResolvedValue({ entries: [], pageInfo: { hasMore: false } });
    const remoteList = vi.fn().mockResolvedValue({
      entries: [{ agent: { id: "5dd25ed7-126b-4efb-96f8-0079b775e379", status: "idle" } }],
      pageInfo: { hasMore: false },
    });
    const dispose = vi.fn().mockResolvedValue(undefined);
    const client = vi.fn().mockResolvedValue({ agents: { list: remoteList }, dispose });
    const context = {
      paseo: { hosts: { list: async () => ({ self: { serverId: "local" } }), client }, agents: { list: localList } },
    } as unknown as AgentToolContext;
    const tool = getSidekickTool();
    return { client, localList, remoteList, dispose, lookup: (input: unknown) => tool.execute(tool.input.parse(input), context) };
  }

  it("uses the registered destination and returns the full ID and status", async () => {
    const f = fixture();
    const result = await f.lookup({ projectId: "project", serverId: "lab" });
    expect(result.structuredContent).toEqual({
      projectId: "project", serverId: "lab", agentId: "5dd25ed7-126b-4efb-96f8-0079b775e379", status: "idle",
    });
    expect(f.client).toHaveBeenCalledWith("lab");
    expect(f.remoteList).toHaveBeenCalledWith({
      includeBackground: true,
      filter: { includeArchived: false, labels: { "playbooks/sidekick": "true", "playbooks/project": "project" } },
      page: { limit: 2 },
    });
    expect(f.localList).not.toHaveBeenCalled();
    expect(f.dispose).toHaveBeenCalledOnce();
  });

  it("looks up the current daemon by default and reports absence", async () => {
    const f = fixture();
    const result = await f.lookup({ projectId: "project" });
    expect(result.structuredContent).toEqual({ projectId: "project", serverId: "local", agentId: null, status: "not_found" });
    expect(f.localList).toHaveBeenCalledOnce();
    expect(f.client).not.toHaveBeenCalled();
  });

  it("reports an unreachable host without falling back locally", async () => {
    const f = fixture();
    f.client.mockRejectedValue(new Error("host offline"));
    expect(await f.lookup({ projectId: "project", serverId: "lab" })).toMatchObject({ isError: true, text: "host offline" });
    expect(f.localList).not.toHaveBeenCalled();
  });

  it("refuses ambiguous matches and releases the remote client", async () => {
    const f = fixture();
    f.remoteList.mockResolvedValue({ entries: [{}, {}], pageInfo: { hasMore: false } });
    expect(await f.lookup({ projectId: "project", serverId: "lab" })).toMatchObject({ isError: true, text: expect.stringContaining("Multiple Sidekicks") });
    expect(f.dispose).toHaveBeenCalledOnce();
  });
});
