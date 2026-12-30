import { afterEach, describe, expect, it } from "vitest";
import playbooks from "../index.server";

/** A client that Paseo closes when the handler that received it returns. */
function callerScoped(projects: Array<{ projectId: string; projectRootPath: string }>) {
  let closed = false;
  const list = async () => {
    if (closed) throw new Error("Caller-scoped context.paseo cannot be used after its handler returned");
    return { projects };
  };
  const empty = async () => ({ entries: [] });
  return { api: { projects: { list }, workspaces: { list: empty }, agents: { list: empty } }, close: () => (closed = true) };
}

function load(daemonApi: unknown) {
  const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
  const cleanup = playbooks({
    handle: (contract: { name: string }, handler: never) => void handlers.set(contract.name, handler),
    addHook: () => () => undefined,
    registerSettings: () => ({}),
    paseo: daemonApi,
  } as never) as unknown;
  return { handlers, cleanup };
}

describe("the daemon client the runtime keeps", () => {
  let stop: unknown;
  afterEach(async () => {
    if (typeof stop === "function") await stop();
  });

  it("still works after the handler that first attached it has returned", async () => {
    const project = { id: "p1", root: "/nowhere" };
    const known = [{ projectId: "p1", projectRootPath: "/nowhere" }];
    const { handlers, cleanup } = load(callerScoped(known).api);
    stop = cleanup;
    const list = handlers.get("playbooks.list")!;
    const call = async () => {
      const scope = callerScoped(known);
      try {
        return await list({ workspaceId: "", project }, { paseo: scope.api });
      } finally {
        scope.close();
      }
    };
    await call();
    await expect(call()).resolves.toMatchObject({ projectId: "p1" });
  });
});
