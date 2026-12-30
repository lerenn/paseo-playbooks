import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { checkOriginBranch, sameRepository } from "./git";

const run = promisify(execFile);
const temps: string[] = [];
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const temp = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "remote-branch-"));
  temps.push(dir);
  return dir;
};
const git = async (cwd: string, ...args: string[]) => (await run("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "init.defaultBranch=main", ...args], { cwd })).stdout.trim();

async function clone() {
  const origin = await temp();
  const dir = await temp();
  await git(origin, "init", "-q", "--bare");
  await git(dir, "init", "-q");
  await git(dir, "commit", "-q", "--allow-empty", "-m", "one");
  await git(dir, "remote", "add", "origin", origin);
  await git(dir, "push", "-q", "origin", "HEAD:refs/heads/feat/x", "HEAD:refs/tags/only-a-tag", "HEAD:refs/heads/nested/refs/heads/deep");
  return { dir, origin, commit: await git(dir, "rev-parse", "HEAD") };
}

describe("checkOriginBranch", () => {
  it("finds a pushed branch, with its commit", async () => {
    const { dir, commit } = await clone();
    expect(await checkOriginBranch(dir, "feat/x")).toEqual({ result: "found", commit });
  });

  it("says missing for a branch that is not there, a tag, a local branch, or the end of another name", async () => {
    const { dir } = await clone();
    await git(dir, "branch", "local-only");
    for (const name of ["feat/y", "only-a-tag", "local-only", "x", "deep"]) expect(await checkOriginBranch(dir, name), name).toEqual({ result: "missing" });
  });

  it("is unverified without a checkout, an origin, or a reachable one", async () => {
    const empty = await temp();
    expect(await checkOriginBranch(empty, "feat/x")).toEqual({ result: "unverified", detail: expect.stringMatching(/no `origin`/) });
    const { dir } = await clone();
    await git(dir, "remote", "set-url", "origin", path.join(empty, "gone"));
    expect(await checkOriginBranch(dir, "feat/x")).toEqual({ result: "unverified", detail: expect.stringMatching(/does not appear to be a git repository|not found|does not exist/) });
  });

  it("never gives git a name it could read as an option or a pattern", async () => {
    const { dir } = await clone();
    for (const name of ["--upload-pack=touch /tmp/x", "-h", "feat/*", "a b", ""]) await expect(checkOriginBranch(dir, name), name).rejects.toThrow(/branch name/);
  });

  it("does not read the host's origin when it is another repository", async () => {
    const { dir, origin } = await clone();
    expect(await checkOriginBranch(dir, "feat/x", { hostOrigin: origin })).toMatchObject({ result: "found" });
    expect(await checkOriginBranch(dir, "feat/x", { hostOrigin: "https://me:secret@example.com/other/repo.git" })).toEqual({ result: "unverified", detail: expect.stringMatching(/another repository \(example\.com\/other\/repo\)/) });
  });

  it("stops after its timeout, disables prompts, and stores no credentials", async () => {
    const { dir } = await clone();
    const bin = await temp();
    const seen = path.join(bin, "env");
    // The user's own ssh command stands in for a connection: it records what git runs with, then hangs or fails.
    const ssh = path.join(bin, "ssh.sh");
    await writeFile(ssh, `#!/bin/sh\necho "$GIT_TERMINAL_PROMPT|$GIT_ASKPASS|$SSH_ASKPASS_REQUIRE" > ${seen}\nexec sleep 5\n`);
    await chmod(ssh, 0o755);
    await git(dir, "config", "core.sshCommand", ssh);
    await git(dir, "remote", "set-url", "origin", "ssh://git@example.invalid/o/r.git");
    const started = Date.now();
    expect(await checkOriginBranch(dir, "feat/x", { timeoutMs: 300 })).toEqual({ result: "unverified", detail: expect.stringMatching(/no answer within/) });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect((await readFile(seen, "utf8")).trim()).toBe("0||never");
    await writeFile(ssh, "#!/bin/sh\necho 'fatal: unable to access https://me:secret@example.com/o/r.git' >&2\nexit 1\n");
    const failed = await checkOriginBranch(dir, "feat/x");
    expect(failed).toMatchObject({ result: "unverified", detail: expect.stringMatching(/https:\/\/example\.com/) });
    expect(JSON.stringify(failed)).not.toMatch(/secret/);
  });
});

describe("sameRepository", () => {
  it.each([
    ["git@github.com:Owner/Repo.git", "https://github.com/owner/repo", true],
    ["ssh://git@github.com/o/r.git", "https://user:token@github.com/o/r/", true],
    ["https://github.com/o/r", "https://github.com/o/other", false],
    ["git@github.com:o/r.git", "git@gitlab.com:o/r.git", false],
    ["/srv/git/r.git", "/srv/git/r.git", true],
  ])("%s and %s: %s", (a, b, same) => expect(sameRepository(a, b)).toBe(same));
});
