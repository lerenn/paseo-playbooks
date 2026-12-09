import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { RunScriptProgress, ScriptProgressBar } from "./script-progress";
import { RunSummarySchema } from "../shared/types";
import type { Theme } from "./theme";

vi.mock("react-native", () => ({ Text: "Text", View: "View" }));
const theme = { colors: { border: "gray", foregroundMuted: "gray", surface1: "#ffffff" } } as Theme;

function render(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  return Children.toArray(node).flatMap(child => {
    if (!isValidElement<Record<string, unknown>>(child)) return [];
    if (typeof child.type === "function") return render((child.type as (props: unknown) => ReactNode)(child.props));
    return [child, ...render(child.props.children as ReactNode)];
  });
}
const run = () => RunSummarySchema.parse({
  id: "run", workspaceId: "ws", projectId: "project", managerAgentId: "m", name: null, title: null,
  status: "running", createdAt: "", updatedAt: "", seenAt: null, pausedAt: null,
  playbook: { id: "play", title: "Play", description: "", steps: [{ id: "deploy", title: "Deploy", kind: "script", needs: [], outcomes: ["success"], on: {} }] },
  steps: { deploy: { status: "running", progress: { done: 3, total: 8, label: "Deploying" } } },
  gates: [], after: {}, jobs: [], batch: null,
});

describe("script progress bars", () => {
  it("renders count and label with a proportional fill and accessible percentage", () => {
    const nodes = render(ScriptProgressBar({ theme, progress: { done: 3, total: 8, label: "Deploying" } }));
    expect(nodes.find(node => node.props.accessibilityRole === "progressbar")?.props.accessibilityValue).toEqual({ min: 0, max: 100, now: 38, text: "3/8 · Deploying · 38%" });
    expect(nodes.some(node => node.props.children === "3/8 · Deploying")).toBe(true);
    expect(nodes.some(node => {
      const style = node.props.style;
      return style && typeof style === "object" && "width" in style && style.width === "37.5%";
    })).toBe(true);
  });

  it("shows percentage for graph/details, including zero and completed progress", () => {
    for (const [done, percent] of [[0, 0], [8, 100]] as const) {
      const nodes = render(ScriptProgressBar({ theme, progress: { done, total: 8 }, showPercent: true }));
      expect(nodes.some(node => node.props.children === `${done}/8 · ${percent}%`)).toBe(true);
    }
  });

  it("renders no bar without progress", () => {
    expect(ScriptProgressBar({ theme, progress: null })).toBeNull();
    expect(ScriptProgressBar({ theme, progress: undefined })).toBeNull();
  });

  it("shows active script progress in overview, not stale or non-script progress", () => {
    const active = run();
    const bars = () => render(RunScriptProgress({ theme, run: active })).filter(node => node.props.accessibilityRole === "progressbar");
    expect(bars()).toHaveLength(1);
    expect(bars()[0]!.props.accessibilityLabel).toBe("Deploy");
    active.steps.deploy!.status = "completed";
    expect(bars()).toHaveLength(0);
    active.steps.deploy!.status = "running";
    active.playbook.steps[0]!.kind = "agent";
    expect(bars()).toHaveLength(0);
    active.playbook.steps[0]!.kind = "script";
    delete active.steps.deploy!.progress;
    expect(bars()).toHaveLength(0);
  });

  it("keeps parallel scripts separate, including steps inside a sub-playbook", () => {
    const active = run();
    active.playbook.steps.push({ ...active.playbook.steps[0]!, id: "sub:check", title: "Check" });
    active.steps["sub:check"] = { ...active.steps.deploy!, progress: { done: 1, total: 2 } };
    const bars = render(RunScriptProgress({ theme, run: active })).filter(node => node.props.accessibilityRole === "progressbar");
    expect(bars.map(node => node.props.accessibilityLabel)).toEqual(["Deploy", "Check"]);
    expect(bars.map(node => node.props.accessibilityValue)).toEqual([
      { min: 0, max: 100, now: 38, text: "3/8 · Deploying · 38%" },
      { min: 0, max: 100, now: 50, text: "1/2 · 50%" },
    ]);
  });
});
