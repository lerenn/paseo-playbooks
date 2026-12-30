import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { type BranchCheck } from "../shared/types";
import { assertBranchName, assertNotOption } from "./branch-name";
import { hostText } from "./host-text";

const run = promisify(execFile);

export async function git(cwd: string, args: string[], options: { timeoutMs?: number } = {}): Promise<string> {
  const { stdout } = await run("git", ["-C", cwd, ...args], { maxBuffer: 16 * 1024 * 1024, ...(options.timeoutMs ? { timeout: options.timeoutMs } : {}) });
  return stdout;
}

/**
 * Fetches `branch` from origin. The one place that does it: the name must be a valid branch name (so it cannot start
 * with `-`) and `--` ends the options, so a value from a playbook or a tool argument is never read as a git option.
 */
export async function fetchBranch(cwd: string, branch: string): Promise<void> {
  assertBranchName(branch);
  await git(cwd, ["fetch", "--quiet", "origin", "--", branch]);
}

/** Longest the check of a pushed branch may wait for `origin`. */
export const ORIGIN_BRANCH_TIMEOUT_MS = 30_000;

/** A repository address as `host/path`, without scheme, user information or `.git`, so its SSH and HTTPS forms compare equal; null for a local path. */
function repositoryName(url: string): string | null {
  const match = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(url.trim()) ?? /^(?:[^/:@]+@)?([^/:]{2,}):(?!\/\/)(.+)$/.exec(url.trim());
  return match ? `${match[1]}/${match[2]!.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "")}`.toLowerCase() : null;
}

/** Whether two remote addresses name the same repository. An SSH host alias is not resolved, so it does not match the real host. */
export function sameRepository(a: string, b: string): boolean {
  return a.trim() === b.trim() || (repositoryName(a) !== null && repositoryName(a) === repositoryName(b));
}

/** The repository name to show, or null when anything in it could be more than a name: an address can hold a password in many places. */
function shownRepository(url: string): string | null {
  const name = url.length <= 500 ? repositoryName(url) : null;
  return name && name.length <= 200 && /^[\w.-]+(?:\/[\w.~-]+)+$/.test(name) ? name : null;
}

/** The line of a failed git command that says why. Of an address only its host stays: a user name, a path or a query can be a secret. */
function gitFailure(text: string, origin: string): string {
  const line = text.split("\n").find((candidate) => candidate.trim() && !candidate.startsWith("Command failed"))?.trim() ?? "git failed";
  const shown = line.replace(/'?\b[a-z][\w+.-]*:\/\/\S+/gi, (url) => {
    const [, scheme, host] = /^'?([a-z][a-z0-9+.-]*):\/\/(?:[^/]*@)?([\w.-]+)/i.exec(url) ?? [];
    return host ? `${scheme}://${host}` : "origin";
  });
  return hostText(shown.replaceAll(origin, "origin").replace(/\S+@\S+/g, "origin"), 300);
}

/**
 * Runs git with a deadline that also ends what it started: `ls-remote` waits for an ssh of its own, which outlives a git that is killed.
 * It gets a process group of its own for that, and the whole group is killed.
 */
function gitWithDeadline(cwd: string, args: string[], { timeoutMs, env }: { timeoutMs: number; env: NodeJS.ProcessEnv }): Promise<{ stdout: string; stderr: string; code: number | null; expired: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", cwd, ...args], { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let expired = false;
    const kill = () => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // It ended by itself meanwhile.
      }
    };
    const timer = setTimeout(() => {
      expired = true;
      kill();
    }, timeoutMs);
    const read = (chunk: Buffer, into: string) => {
      // One ref was asked for: an answer of megabytes is none.
      if (into.length + chunk.length > 1024 * 1024) kill();
      return into.length > 1024 * 1024 ? into : into + chunk.toString("utf8");
    };
    child.stdout.on("data", (chunk: Buffer) => (stdout = read(chunk, stdout)));
    child.stderr.on("data", (chunk: Buffer) => (stderr = read(chunk, stderr)));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code, expired });
    });
  });
}

/**
 * Whether `branch` is on the `origin` of `cwd` right now (ADR 2026-12-28-remote-branch-check). Only that configured remote is contacted.
 * The name must be a valid branch name and is given as a full ref, so git reads neither an option nor a pattern. Nothing prompts:
 * missing credentials are an answer (`unverified`), not a wait. `hostOrigin` is the `origin` of the checkout the branch was pushed from.
 */
export async function checkOriginBranch(cwd: string, branch: string, options: { hostOrigin?: string | null; timeoutMs?: number } = {}): Promise<Omit<BranchCheck, "at">> {
  assertBranchName(branch);
  const timeoutMs = options.timeoutMs ?? ORIGIN_BRANCH_TIMEOUT_MS;
  let origin: string;
  try {
    origin = (await git(cwd, ["remote", "get-url", "origin"], { timeoutMs })).trim();
  } catch {
    return { result: "unverified", detail: "the run's checkout has no `origin` to look at" };
  }
  if (options.hostOrigin && !sameRepository(origin, options.hostOrigin)) {
    return { result: "unverified", detail: `the host's checkout is another repository${shownRepository(options.hostOrigin) ? ` (${shownRepository(options.hostOrigin)})` : ""}` };
  }
  // An ssh command the user chose is kept. Otherwise ssh must not ask for a passphrase or a host key.
  const ownSsh = process.env.GIT_SSH_COMMAND || process.env.GIT_SSH || (await git(cwd, ["config", "--get", "core.sshCommand"], { timeoutMs }).catch(() => "")).trim();
  const env = {
    ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", SSH_ASKPASS_REQUIRE: "never", GCM_INTERACTIVE: "never",
    ...(ownSsh ? {} : { GIT_SSH_COMMAND: "ssh -oBatchMode=yes" }),
  };
  const ref = `refs/heads/${branch}`;
  try {
    const listed = await gitWithDeadline(cwd, ["-c", "core.askPass=", "ls-remote", "--heads", "--", "origin", ref], { timeoutMs, env });
    if (listed.expired) return { result: "unverified", detail: `no answer within ${Math.round(timeoutMs / 1000)} s` };
    if (listed.code !== 0) return { result: "unverified", detail: gitFailure(listed.stderr, origin) };
    // ls-remote also lists refs that only end with this one: the whole name must match.
    const commit = listed.stdout.split("\n").map((line) => line.split("\t")).find(([, name]) => name === ref)?.[0];
    return commit ? { result: "found", commit } : { result: "missing" };
  } catch (error) {
    return { result: "unverified", detail: gitFailure(error instanceof Error ? error.message : String(error), origin) };
  }
}

/** The commit `ref` (a branch, `origin/<branch>`, a sha) resolves to in `cwd`; throws when it does not, or starts with `-`. */
export async function resolveCommit(cwd: string, ref: string): Promise<string> {
  assertNotOption(ref);
  return (await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).trim();
}

/**
 * Submodule entries (mode 160000) that the index of `cwd` deletes relative to `baseSha`: committed on the
 * branch or staged. Empty when `baseSha` cannot be read.
 */
export async function removedGitlinks(cwd: string, baseSha: string): Promise<string[]> {
  try {
    const out = await git(cwd, ["-c", "core.quotepath=off", "diff", "--cached", "--raw", "--no-renames", baseSha]);
    return out
      .split("\n")
      .map((line) => /^:160000 000000 \S+ \S+ D\t(.+)$/.exec(line)?.[1])
      .filter((path): path is string => Boolean(path));
  } catch {
    return [];
  }
}

/** Longest a single git read of the checkout guard may take (a slow disk or NFS can be far over a second). */
export const CHECKOUT_READ_TIMEOUT_MS = 30_000;
/** Pauses between the reads of one snapshot: it is read at most `1 + CHECKOUT_READ_BACKOFF_MS.length` times. */
export const CHECKOUT_READ_BACKOFF_MS = [200, 600];
/** The detail of a snapshot that still could not be read after the retries: an infrastructure error, not a change. */
export const UNREADABLE_CHECKOUT = "the checkout could not be read";

/** How the guard reads git; tests inject a flaky one. */
export interface CheckoutReader {
  read?: (cwd: string, args: string[], timeoutMs: number) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  backoffMs?: number[];
}

/**
 * HEAD plus `git status --porcelain` (ignored files excluded). Null when the checkout could not be read: not a git
 * checkout, or the reads failed or timed out on every try (each read is bounded by `CHECKOUT_READ_TIMEOUT_MS` and the
 * pair is retried after 200 ms then 600 ms, so a loaded host or a slow NFS is not mistaken for a change).
 */
export async function checkoutSnapshot(cwd: string, reader: CheckoutReader = {}): Promise<string | null> {
  const read = reader.read ?? ((dir: string, args: string[], timeoutMs: number) => git(dir, args, { timeoutMs }));
  const sleep = reader.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = reader.timeoutMs ?? CHECKOUT_READ_TIMEOUT_MS;
  const backoff = reader.backoffMs ?? CHECKOUT_READ_BACKOFF_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const head = (await read(cwd, ["rev-parse", "HEAD"], timeoutMs)).trim();
      const status = await read(cwd, ["status", "--porcelain=v1", "--untracked-files=all"], timeoutMs);
      return `${head}\n${status}`;
    } catch {
      if (attempt >= backoff.length) return null;
      await sleep(backoff[attempt]!);
    }
  }
}

/** Describes what changed between two snapshots, or null when identical. */
export function snapshotDiff(before: string, after: string | null): string | null {
  if (after === null) return UNREADABLE_CHECKOUT;
  if (before === after) return null;
  const [headBefore, ...statusBefore] = before.split("\n");
  const [headAfter, ...statusAfter] = after.split("\n");
  const parts: string[] = [];
  if (headBefore !== headAfter) parts.push(`HEAD moved from ${headBefore?.slice(0, 8)} to ${headAfter?.slice(0, 8)}`);
  const added = statusAfter.filter((line) => line && !statusBefore.includes(line));
  if (added.length > 0) parts.push(`changed files: ${added.slice(0, 10).map((line) => line.slice(3)).join(", ")}${added.length > 10 ? ", …" : ""}`);
  return parts.length > 0 ? parts.join("; ") : null;
}

/**
 * Like `snapshotDiff`, for the original workspace checkout of an isolated run: a HEAD that only
 * fast-forwarded (the baseline commit is an ancestor of the current one) is not a violation, as the
 * checkout is synced to origin outside the run. A rewind, a switch to another line of history or any
 * change to the working tree still is. Returns `UNREADABLE_CHECKOUT` when the checkout could not be read (not a change:
 * callers treat it as an infrastructure error).
 */
export async function checkoutViolationSince(cwd: string, baseline: string, reader: CheckoutReader = {}): Promise<string | null> {
  const after = await checkoutSnapshot(cwd, reader);
  const detail = snapshotDiff(baseline, after);
  if (detail === null || after === null) return detail;
  const headBefore = baseline.split("\n")[0] ?? "";
  const headAfter = after.split("\n")[0] ?? "";
  if (headBefore !== headAfter && (await isAncestor(cwd, headBefore, headAfter))) {
    // Same working tree state, HEAD only moved forward.
    const statusBefore = baseline.split("\n").slice(1).join("\n");
    const statusAfter = after.split("\n").slice(1).join("\n");
    return snapshotDiff(`x\n${statusBefore}`, `x\n${statusAfter}`);
  }
  return detail;
}

async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

/** Current branch name, or the commit when detached. */
export async function currentRef(cwd: string): Promise<string | null> {
  try {
    const branch = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    if (branch && branch !== "HEAD") return branch;
    return (await git(cwd, ["rev-parse", "HEAD"])).trim();
  } catch {
    return null;
  }
}

/** The project's default branch: origin's HEAD, else `main` or `master` if present, else the current branch. */
export async function defaultBranch(cwd: string): Promise<string | null> {
  try {
    const head = (await git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])).trim();
    if (head) return head.replace(/^origin\//, "");
  } catch {
    // No origin HEAD: look for the usual names.
  }
  for (const name of ["main", "master"]) {
    try {
      await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]);
      return name;
    } catch {
      // Not this one.
    }
  }
  return currentRef(cwd);
}

/**
 * The ref to branch a new worktree off for `branch`: `origin/<branch>`, fetched first, when
 * origin has it (a local branch of the same name may be far behind); else `branch` itself.
 */
export async function freshRef(cwd: string, branch: string): Promise<string> {
  return (await freshRefInfo(cwd, branch)).ref;
}

/** Like `freshRef`, and says whether the fetch failed (offline, no origin): `fetchError` is its message. */
export async function freshRefInfo(cwd: string, branch: string): Promise<{ ref: string; fetchError: string | null }> {
  let fetchError: string | null = null;
  try {
    await fetchBranch(cwd, branch);
  } catch (error) {
    // Offline or no origin: whatever the remote-tracking ref already holds, if any.
    fetchError = (error instanceof Error ? error.message : String(error)).split("\n").find((line) => line.trim() && !line.startsWith("Command failed"))?.trim() ?? "git fetch failed";
  }
  try {
    await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]);
    return { ref: `origin/${branch}`, fetchError };
  } catch {
    return { ref: branch, fetchError };
  }
}

/**
 * Copies `paths` of `ref` (a commit-ish of `cwd`'s repository) into `dest`, without a checkout.
 * Paths the ref does not have are skipped.
 */
export async function exportPaths(cwd: string, ref: string, paths: readonly string[], dest: string): Promise<void> {
  assertNotOption(ref);
  const present: string[] = [];
  for (const rel of paths) {
    if ((await git(cwd, ["ls-tree", "--name-only", ref, "--", rel]).catch(() => "")).trim()) present.push(rel);
  }
  if (present.length === 0) return;
  await new Promise<void>((resolve, reject) => {
    const archive = spawn("git", ["-C", cwd, "archive", "--format=tar", ref, "--", ...present], { stdio: ["ignore", "pipe", "pipe"] });
    const untar = spawn("tar", ["-x", "-C", dest], { stdio: ["pipe", "ignore", "pipe"] });
    archive.stdout.pipe(untar.stdin);
    let failure = "";
    archive.stderr.on("data", (chunk) => (failure += String(chunk)));
    untar.stderr.on("data", (chunk) => (failure += String(chunk)));
    archive.on("error", reject);
    untar.on("error", reject);
    untar.on("close", (code) => (code === 0 ? resolve() : reject(new Error(failure.trim() || `tar exited with ${code}`))));
  });
}

/** Best effort: fetches `branch` from origin and fast-forwards the checkout to it. Never fails. */
export async function fastForward(cwd: string, branch: string): Promise<void> {
  try {
    await fetchBranch(cwd, branch);
    await git(cwd, ["merge", "--ff-only", "--quiet", `origin/${branch}`]);
  } catch {
    // Offline, no origin, or not a fast-forward: keep the checkout as it is.
  }
}

/**
 * Selects the base before creating a worktree so Paseo can start setup immediately on that base.
 * Use the fetched upstream only if it can fast-forward the current branch. Preserve local-only,
 * diverged, ahead, offline and detached bases. The launch check verifies the requested revision.
 */
export async function freshWorktreeBase(cwd: string): Promise<string | undefined> {
  const branch = await currentRef(cwd);
  if (!branch) return undefined;
  const local = `refs/heads/${branch}`;
  const upstream = `refs/remotes/origin/${branch}`;
  try {
    const localCommit = await resolveCommit(cwd, local);
    await fetchBranch(cwd, branch);
    const upstreamCommit = await resolveCommit(cwd, upstream);
    // Keep an explicit branch ref when possible so the worktree manager can reuse its warm pool.
    return await isAncestor(cwd, localCommit, upstreamCommit) ? upstream : local;
  } catch {
    // Includes detached HEAD (currentRef returns its exact commit).
    return branch;
  }
}

/**
 * Work in `cwd` to protect during cleanup. Cancellation also checks for commits absent from the remotes.
 * Returns null when there is no such work, or when `cwd` is not a git checkout.
 */
export async function unsavedWork(cwd: string, includeUnpushed = false): Promise<string | null> {
  try {
    await git(cwd, ["rev-parse", "--git-dir"]);
  } catch {
    return null;
  }
  if ((await git(cwd, ["status", "--porcelain"])).trim()) return "it has uncommitted changes";
  if (includeUnpushed && (await git(cwd, ["rev-list", "--max-count=1", "HEAD", "--not", "--remotes"])).trim()) return "it has unpushed commits";
  return null;
}
