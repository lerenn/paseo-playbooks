import { needsReview, isWaiting } from "../shared/gates";
import { isActive, isPipeline, type RunSummary } from "../shared/types";
import { runTone } from "./run-line";

export const buckets = ["attention", "failed", "running", "waiting", "paused", "done", "canceled", "trains"] as const;
export type Bucket = typeof buckets[number];

export function bucketOf(run: RunSummary): Bucket {
  if (run.gates.some(needsReview)) return "attention";
  if (run.gates.some(isWaiting)) return "waiting";
  const tone = runTone(run, isActive(run));
  if (tone === "seen") return "done";
  if (tone === "dependency") return "waiting";
  if (tone === "running" && isPipeline(run)) return "trains";
  return tone;
}
