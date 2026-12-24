import { expect, it } from "vitest";
import type { RunSummary } from "../shared/types";
import { bucketOf } from "./dashboard";

function run(values: Record<string, unknown>) {
  return { status: "running", pausedAt: null, playbook: { steps: [] }, steps: {}, gates: [], after: {}, batch: null, ...values } as unknown as RunSummary;
}

it("lists a run once, prioritizing new decisions over deferred ones", () => {
  const parked = { status: "pending", deferral: { returnedAt: null } };
  expect(bucketOf(run({ gates: [parked] }))).toBe("waiting");
  expect(bucketOf(run({ gates: [parked, { status: "pending" }] }))).toBe("attention");
});
it("separates live trains, dependencies and completed history", () => {
  expect(bucketOf(run({ playbook: { singleton: {}, steps: [] } }))).toBe("trains");
  expect(bucketOf(run({ dependencyWait: {} }))).toBe("waiting");
  expect(bucketOf(run({ status: "completed", seenAt: "today" }))).toBe("done");
  expect(bucketOf(run({ status: "completed", after: { cleanup: { status: "running" } } }))).toBe("running");
});
