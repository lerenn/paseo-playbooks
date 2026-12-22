import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import path from "node:path";
import type { ScriptWhere } from "../shared/types";

/**
 * Running a script in a workspace's execution environment (`where: workspace`, ADR 2026-12-01-script-where).
 *
 * Paseo's SDK has no primitive for it yet: a plugin cannot ask for a
 * workspace's launch wrap or run a command in it. So `runInWorkspace` is the one place that knows how; today it
 * falls back to a daemon spawn and says so. When the primitive lands, only this module changes.
 */

/** Whether this Paseo offers a way to run a process in a workspace's execution environment. False until the SDK has one. */
export const WORKSPACE_EXEC_AVAILABLE = false;

/** The line recorded once per attempt when `where: workspace` ran on the daemon. */
export const WORKSPACE_FALLBACK_NOTE = "where: workspace was requested, but this ran on the daemon: this Paseo offers no way to run a process in a workspace's execution environment (ADR 2026-12-01-script-where)";

export interface ScriptSpawn {
  child: ChildProcess;
  /** Set when `where: workspace` was requested and the process started on the daemon instead. */
  fallback: string | null;
}

/** Starts a script's process where `where` says; `workspace` falls back to the daemon while there is no primitive, and says so in `fallback`. */
export function runInWorkspace(where: ScriptWhere | undefined, command: string, args: string[], options: SpawnOptions): ScriptSpawn {
  const child = spawn(command, args, options);
  return { child, fallback: where === "workspace" && !WORKSPACE_EXEC_AVAILABLE ? WORKSPACE_FALLBACK_NOTE : null };
}

/**
 * The file of a `where: workspace` script: the run's worktree, else the workspace. Never the daemon's refreshed
 * run-scripts copy and never an absolute path: they may be unavailable in the Workspace.
 */
export function workspaceScriptFile(script: string, dirs: { worktree: string | null; workspace: string }, exists: (file: string) => boolean): { file: string } | { error: string } {
  if (path.isAbsolute(script)) return { error: `${script}: where: workspace runs only scripts of the run's worktree or workspace, not an absolute path on the daemon` };
  const inWorktree = dirs.worktree ? path.join(dirs.worktree, script) : null;
  if (inWorktree && exists(inWorktree)) return { file: inWorktree };
  const inWorkspace = path.join(dirs.workspace, script);
  if (exists(inWorkspace)) return { file: inWorkspace };
  return { error: `${script} not found in the run's worktree or workspace (where: workspace never uses the daemon's refreshed copy)` };
}
