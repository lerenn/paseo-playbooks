import { describe, expect, it } from "vitest";
import { COPIED_MS, idToCopy, nextCopyState, shortAgentId } from "./copy-id";

const ID = "3d5e916c-3f15-4ef1-822c-f3ab8e9f5551";

describe("Sidekick copy ID", () => {
  it("copies the full id, shows the short one", () => {
    expect(idToCopy(ID)).toBe(ID);
    expect(shortAgentId(ID)).toBe("3d5e916");
  });
  it("copies nothing without an agent", () => {
    expect(idToCopy(null)).toBeNull();
    expect(idToCopy(undefined)).toBeNull();
    expect(idToCopy("  ")).toBeNull();
  });
  it("label goes copied then back to idle", () => {
    expect(nextCopyState("idle", "copied")).toBe("copied");
    expect(nextCopyState("copied", "reset")).toBe("idle");
    expect(nextCopyState("copied", "agent-changed")).toBe("idle");
    expect(COPIED_MS).toBe(1500);
  });
});
