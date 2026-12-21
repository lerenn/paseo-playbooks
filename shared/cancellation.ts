import { isTerminal, type Run } from "./types";

/** Match the saved, expanded sub-playbook. A name, a role or a title alone is insufficient. */
export function canSkipAutomaticRetro(run: Run): boolean {
  const { after, blocks, steps } = run.playbook;
  const state = run.after.retro;
  if (isTerminal(run.status) || state?.status !== "pending" || state.startedAt !== null || state.endedAt !== null) return false;
  const candidates = after.filter((task) => task.id === "retro" ||
    (task.trigger === "auto" && task.onCanceled && blocks[task.id]?.playbook === "retro"));
  const [task] = candidates;
  if (candidates.length !== 1 || task?.id !== "retro" || blocks.retro?.playbook !== "retro" ||
      task.trigger !== "auto" || !task.onCanceled || !task.steps.length) return false;

  const members = new Set(task.steps);
  if (members.size !== task.steps.length || after.some((other) => other !== task && other.steps.some((id) => members.has(id)))) return false;
  const owned = steps.filter((step) => step.afterTask === "retro" || members.has(step.id));
  if (owned.length !== members.size || new Set(owned.map((step) => step.id)).size !== members.size) return false;
  return owned.every((step) => {
    const saved = run.steps[step.id];
    return step.afterTask === "retro" && members.has(step.id) && saved && saved.status !== "running";
  });
}
