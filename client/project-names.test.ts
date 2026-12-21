import { expect, test } from "vitest";
import { projectLabels } from "./project-names";

const lab = { projectId: "lab", projectKey: "remote:org/workspace", projectDisplayName: "workspace" };
const workstation = { projectKey: lab.projectKey, projectCustomName: "Anyshift" };

test("uses a consistent custom name for the same remote across daemons", () => {
  const unrelated = { projectKey: "remote:other/workspace", projectCustomName: "Other" };
  expect(projectLabels([lab], [workstation, workstation, unrelated]).get("lab")).toBe("Anyshift");
  expect(projectLabels([lab], [unrelated]).get("lab")).toBe("workspace");
  expect(projectLabels([lab], [workstation, { ...workstation, projectCustomName: "Other" }]).get("lab")).toBe("workspace");
});

test("keeps local names and never shares path-based names", () => {
  expect(projectLabels([{ ...lab, projectCustomName: "Lab" }], [workstation]).get("lab")).toBe("Lab");
  const projectKey = "path:/workspace";
  expect(projectLabels([{ ...lab, projectKey }], [{ ...workstation, projectKey }]).get("lab")).toBe("workspace");
});
