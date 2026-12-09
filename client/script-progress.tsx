import { Text, View } from "react-native";
import type { RunSummary, ScriptProgress } from "../shared/types";
import { semanticColor } from "./semantic-colors";
import { stepTitle, type Theme } from "./theme";

/** A script's reported work, not the run's count of completed steps. */
export function ScriptProgressBar(props: { theme: Theme; progress: ScriptProgress | null | undefined; showPercent?: boolean; title?: string; color?: string }) {
  const { theme, progress } = props;
  if (!progress) return null;
  const fraction = progress.done / progress.total;
  const percent = `${Math.round(fraction * 100)}%`;
  const counts = `${progress.done}/${progress.total}${progress.label ? ` · ${progress.label}` : ""}`;
  const text = `${counts} · ${percent}`;
  return (
    <View accessibilityRole="progressbar" accessibilityLabel={props.title} accessibilityValue={{ min: 0, max: 100, now: Math.round(fraction * 100), text }} style={{ gap: 3 }}>
      <View style={{ height: 4, borderRadius: 2, overflow: "hidden", backgroundColor: theme.colors.border }}>
        <View style={{ height: 4, width: `${fraction * 100}%`, backgroundColor: props.color ?? semanticColor(theme, "running") }} />
      </View>
      <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>{props.showPercent ? text : counts}</Text>
    </View>
  );
}

/** Parallel scripts each keep their own bar; inactive steps leave the overview unchanged. */
export function RunScriptProgress(props: { theme: Theme; run: RunSummary }) {
  const { theme, run } = props;
  return run.playbook.steps.map(step => {
    const state = run.steps[step.id];
    return step.kind === "script" && state?.status === "running" && state.progress
      ? <ScriptProgressBar key={step.id} theme={theme} progress={state.progress} title={stepTitle(step)} />
      : null;
  });
}
