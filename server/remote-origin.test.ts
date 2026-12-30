import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkOriginBranch } from "./git";

const dirs: string[] = [];
const pids: number[] = [];
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
afterEach(async () => {
  // Only processes this test started, by the id they wrote.
  for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL");
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function checkout(origin: string) {
  const dir = await mkdtemp(path.join(tmpdir(), "remote-origin-"));
  dirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["remote", "add", "origin", origin], { cwd: dir });
  return dir;
}

describe("the check of a branch on an origin that is slow or holds a secret", () => {
  it("leaves no process behind when it stops waiting", async () => {
    const dir = await checkout("ssh://git@example.invalid/o/r");
    const ssh = path.join(dir, "ssh.sh");
    // An ssh that waits for a host that never answers.
    await writeFile(ssh, `#!/bin/sh\necho $$ > ${dir}/pid\nexec sleep 60\n`);
    await chmod(ssh, 0o755);
    execFileSync("git", ["config", "core.sshCommand", ssh], { cwd: dir });
    const from = Date.now();
    expect(await checkOriginBranch(dir, "feat/x", { timeoutMs: 700 })).toMatchObject({ result: "unverified", detail: expect.stringMatching(/no answer/) });
    expect(Date.now() - from).toBeLessThan(5_000);
    const pid = Number(await readFile(path.join(dir, "pid"), "utf8"));
    pids.push(pid);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(alive(pid)).toBe(false);
  });

  it.each([
    ["x-access-token:SECRET@github.com:o/r"],
    ["http::https://user:SECRET@github.com/o/r"],
    ["https://github.com/o/r?access_token=SECRET"],
    ["https://user:SEC/RET@github.com/o/r"],
  ])("does not repeat a secret of the host's origin: %s", async (hostOrigin) => {
    const check = await checkOriginBranch(await checkout("https://github.com/a/b"), "feat/x", { hostOrigin });
    expect(JSON.stringify(check)).not.toMatch(/SEC\/?RET/i);
  });

  it.each([
    ["https://user:SECRET@127.0.0.1:1/o/r"],
    ["https://user:SEC'RET@127.0.0.1:1/o/r"],
    ["https://127.0.0.1:1/o/r?access_token=SECRET"],
  ])("does not repeat a secret of the run's own origin in a failure: %s", async (origin) => {
    const check = await checkOriginBranch(await checkout(origin), "feat/x", { timeoutMs: 5_000 });
    expect(check.result).toBe("unverified");
    expect(JSON.stringify(check)).not.toMatch(/SEC'?RET/i);
  });

  it("cuts a host origin of megabytes", async () => {
    const check = await checkOriginBranch(await checkout("https://github.com/a/b"), "feat/x", { hostOrigin: `https://github.com/${"a".repeat(3_000_000)}` });
    expect(check.detail!.length).toBeLessThan(2_000);
  });

  it("an ext:: origin runs nothing", async () => {
    const dir = await checkout("https://github.com/a/b");
    execFileSync("git", ["config", "remote.origin.url", `ext::sh -c touch% ${dir}/ran`], { cwd: dir });
    expect((await checkOriginBranch(dir, "feat/x", { timeoutMs: 3_000 })).result).toBe("unverified");
    await expect(readFile(path.join(dir, "ran"))).rejects.toThrow();
  });
});
