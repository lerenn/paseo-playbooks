import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertBranchName, assertNotOption, branchNameProblem } from "./branch-name";
import { UNREADABLE_CHECKOUT, git as git2, checkoutSnapshot, checkoutViolationSince, exportPaths, fetchBranch, freshWorktreeBase, freshRef, resolveCommit } from "./git";

const run = promisify(execFile);
const temps: string[] = [];
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function git(cwd: string, ...args: string[]) {
  return (await run("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "init.defaultBranch=main", ...args], { cwd })).stdout.trim();
}

async function repo(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "git-"));
  temps.push(dir);
  await git(dir, "init", "-q");
  await writeFile(path.join(dir, "a"), "1");
  await git(dir, "add", "a");
  await git(dir, "commit", "-qm", "one");
  return dir;
}

describe("freshRef", () => {
  it("branch off origin's copy, fetched, when the local branch is behind", async () => {
    const origin = await repo();
    const clone = await mkdtemp(path.join(tmpdir(), "git-"));
    temps.push(clone);
    await git(clone, "clone", "-q", origin, ".");
    await writeFile(path.join(origin, "b"), "2");
    await git(origin, "add", "b");
    await git(origin, "commit", "-qm", "two");
    expect(await freshRef(clone, "main")).toBe("origin/main");
    expect(await git(clone, "rev-parse", "origin/main")).toBe(await git(origin, "rev-parse", "main"));
    expect(await git(clone, "rev-parse", "main")).not.toBe(await git(origin, "rev-parse", "main"));
  });

  it("keep the branch itself without an origin", async () => {
    expect(await freshRef(await repo(), "main")).toBe("main");
  });

  it("reads a branch that starts with - as a ref, not as a fetch option", async () => {
    const origin = await repo();
    const clone = await mkdtemp(path.join(tmpdir(), "git-"));
    temps.push(clone);
    await git(clone, "clone", "-q", origin, ".");
    const bin = await mkdtemp(path.join(tmpdir(), "git-"));
    temps.push(bin);
    const uploadPack = path.join(bin, "upload-pack");
    await writeFile(uploadPack, `#!/bin/sh\ntouch ${path.join(bin, "ran")}\n`);
    await chmod(uploadPack, 0o755);
    await freshRef(clone, `--upload-pack=${uploadPack}`);
    await expect(stat(path.join(bin, "ran"))).rejects.toThrow(/ENOENT/);
  });
});

describe("freshWorktreeBase", () => {
  async function stale() {
    const origin = await repo();
    const clone = await mkdtemp(path.join(tmpdir(), "git-"));
    temps.push(clone);
    await git(clone, "clone", "-q", origin, ".");
    await writeFile(path.join(origin, "script.sh"), "#!/bin/sh\n");
    await git(origin, "add", "script.sh");
    await git(origin, "commit", "-qm", "adds the script");
    return { origin, clone };
  }

  it("selects the fetched upstream without touching the source checkout", async () => {
    const { origin, clone } = await stale();
    const before = await git(clone, "rev-parse", "HEAD");
    expect(await freshWorktreeBase(clone)).toBe("refs/remotes/origin/main");
    expect(await resolveCommit(clone, "refs/remotes/origin/main")).toBe(await git(origin, "rev-parse", "main"));
    expect(await git(clone, "rev-parse", "HEAD")).toBe(before);
    expect(await git(clone, "ls-files", "script.sh")).toBe("");
  });

  it("preserves a diverged, offline or detached base", async () => {
    const { clone } = await stale();
    await git(clone, "commit", "--allow-empty", "-qm", "local work");
    const head = await git(clone, "rev-parse", "HEAD");
    expect(await freshWorktreeBase(clone)).toBe("refs/heads/main");
    await git(clone, "checkout", "--detach", "-q");
    expect(await freshWorktreeBase(clone)).toBe(head);
    expect(await git(clone, "rev-parse", "HEAD")).toBe(head);
    expect(await freshWorktreeBase(await repo())).toBe("main");
  });
});

describe("checkoutViolationSince", () => {
  it("accepts a fast-forward of HEAD, flags a rewind and a changed file", async () => {
    const dir = await repo();
    const base = await git(dir, "rev-parse", "HEAD");
    const baseline = (await checkoutSnapshot(dir))!;
    expect(await checkoutViolationSince(dir, baseline)).toBeNull();
    await writeFile(path.join(dir, "b"), "2");
    await git(dir, "add", "b");
    await git(dir, "commit", "-qm", "two");
    expect(await checkoutViolationSince(dir, baseline)).toBeNull();
    const forward = (await checkoutSnapshot(dir))!;
    await git(dir, "reset", "-q", "--hard", base);
    expect(await checkoutViolationSince(dir, forward)).toMatch(/HEAD moved/);
    await git(dir, "reset", "-q", "--hard", "HEAD@{1}");
    await writeFile(path.join(dir, "c"), "3");
    expect(await checkoutViolationSince(dir, baseline)).toMatch(/changed files: c/);
  });
});

describe("the checkout reads of the guard", () => {
  const flaky = (failures: number, text = "") => {
    let calls = 0;
    const read = vi.fn(async (_cwd: string, args: string[], _timeoutMs: number) => {
      calls += 1;
      if (calls <= failures) throw new Error("timed out");
      return args[0] === "rev-parse" ? "abc\n" : text;
    });
    return { read, sleep: vi.fn(async () => {}) };
  };

  it("retries a read that fails once, with the 200 ms then 600 ms backoff", async () => {
    const reader = flaky(1);
    expect(await checkoutSnapshot("/x", reader)).toBe("abc\n");
    expect(reader.sleep.mock.calls).toEqual([[200]]);
    const twice = flaky(2);
    expect(await checkoutSnapshot("/x", twice)).toBe("abc\n");
    expect(twice.sleep.mock.calls).toEqual([[200], [600]]);
  });

  it("gives null after 3 tries, each read bounded by the timeout", async () => {
    const reader = { ...flaky(99), timeoutMs: 1234 };
    expect(await checkoutSnapshot("/x", reader)).toBeNull();
    expect(reader.read).toHaveBeenCalledTimes(3);
    expect(reader.read.mock.calls.every((call) => call[2] === 1234)).toBe(true);
    expect(reader.sleep.mock.calls).toEqual([[200], [600]]);
  });

  it("really bounds a read: a git that hangs is killed at the timeout", async () => {
    const dir = await repo();
    const started = Date.now();
    await expect(git2(dir, ["-c", "alias.slow=!sleep 5", "slow"], { timeoutMs: 100 })).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("reports an unreadable end snapshot as UNREADABLE_CHECKOUT, not a change; a real change is never retried", async () => {
    const dir = await repo();
    const baseline = (await checkoutSnapshot(dir))!;
    const dead = flaky(99);
    expect(await checkoutViolationSince(dir, baseline, dead)).toBe(UNREADABLE_CHECKOUT);
    expect(UNREADABLE_CHECKOUT).toBe("the checkout could not be read");
    await writeFile(path.join(dir, "c"), "3");
    const spy = { read: vi.fn((cwd: string, args: string[]) => run("git", ["-C", cwd, ...args]).then((r) => r.stdout)), sleep: vi.fn(async () => {}) };
    expect(await checkoutViolationSince(dir, baseline, spy)).toMatch(/changed files: c/);
    expect(spy.sleep).not.toHaveBeenCalled();
  });
});

describe("branch names", () => {
  it("agree with git check-ref-format --branch", async () => {
    const names = ["main", "release/1.2", "feat/x-y_z", "-x", "--upload-pack=x", "a..b", "a b", "a/", "/a", "a//b", "a.", ".a", "a/.b", "x.lock", "a/x.lock", "a@{b", "a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "a\\b", "a\tb", "é"];
    for (const name of names) {
      const ok = await run("git", ["check-ref-format", "--branch", name]).then(() => true, () => false);
      // `git check-ref-format --branch -x` fails by itself (an option); the rule is ours there.
      expect(branchNameProblem(name) === null, name).toBe(name.startsWith("-") ? false : ok);
    }
    expect(() => assertBranchName("-x", "base")).toThrow(/base "-x" starts with `-`/);
    expect(() => assertNotOption("--x")).toThrow(/option/);
    expect(() => assertNotOption("origin/main")).not.toThrow();
  });
});

describe("fetchBranch and resolveCommit", () => {
  it("fetch a branch, and refuse one git would read as an option, without running anything", async () => {
    const origin = await repo();
    const clone = await mkdtemp(path.join(tmpdir(), "git-"));
    temps.push(clone);
    await git(clone, "clone", "-q", origin, ".");
    await fetchBranch(clone, "main");
    expect(await resolveCommit(clone, "origin/main")).toBe(await git(origin, "rev-parse", "main"));
    const bin = await mkdtemp(path.join(tmpdir(), "git-"));
    temps.push(bin);
    const uploadPack = path.join(bin, "upload-pack");
    await writeFile(uploadPack, `#!/bin/sh\ntouch ${path.join(bin, "ran")}\n`);
    await chmod(uploadPack, 0o755);
    await expect(fetchBranch(clone, `--upload-pack=${uploadPack}`)).rejects.toThrow(/starts with `-`/);
    await expect(resolveCommit(clone, "--output=x")).rejects.toThrow(/starts with `-`/);
    await expect(exportPaths(clone, "--output=x", ["a"], bin)).rejects.toThrow(/starts with `-`/);
    await expect(stat(path.join(bin, "ran"))).rejects.toThrow(/ENOENT/);
  });


});
