import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { hasReviewGuard, validateReviewLedger } from "./review-authority";
import type { Run } from "../shared/types";

const digest = (body: string) => createHash("sha256").update(body).digest("hex");
const current = (file: string) => path.join(file, "snapshot.v1");
const capture = (file: string) => file + ".captured";
const staging = (file: string) => file + ".fencing";

function guarded(run: Run): boolean {
  return !!run.requiredCapability || "planningOnly" in run || "cancellationCleanup" in run ||
    run.history?.some(e => e.type.startsWith("planning_only_") || e.type === "after_skipped") || hasReviewGuard(run);
}

async function absent(file: string) {
  try {
    await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error("Unfinished guarded write. Preserve the store and verify the last committed snapshot before recovery.");
}

async function readGuarded(file: string) {
  const data = await readFile(current(file), "utf8");
  const body = data.slice(65);
  if (data[64] !== "\n" || digest(body) !== data.slice(0, 64)) throw new Error("Invalid guarded snapshot checksum");
  return body;
}

// Legacy stores read and replace <id>.json as a regular file. A nonempty
// directory at that same path rejects *both* reads and stale rename/unlink,
// even for a writer that cached an unrestricted run before the first guard.
// The final directory rename is the commit point. Never pick a winner after
// an interrupted transition, or overwrite a legacy writer that won the race.
export async function fence(file: string, previous: string | undefined, body: string) {
  if (previous === undefined) await absent(file);
  const stage = staging(file);
  await mkdir(stage);
  // Preserve the guarded bytes and a durable refusal before comparing with
  // disk. A legacy writer may have stripped the guard since read() captured it.
  await writeFile(current(stage), digest(body) + "\n" + body, { flag: "wx" });
  if (previous !== undefined) {
    const stat = await lstat(file);
    if (stat.isDirectory()) {
      // Only a previously committed fence may supersede this transition.
      await readGuarded(file);
      await rm(current(stage));
      await rmdir(stage);
      throw new Error("Run changed before guarded write");
    }
    if (!stat.isFile()) throw new Error("Unexpected snapshot type");
    const prior = path.join(stage, "previous");
    await rename(file, prior);
    if (digest(await readFile(prior, "utf8")) !== previous) throw new Error("Run changed during guarded write");
  }
  await rename(stage, file);
}

interface Version { hash: string; fenced: boolean }

/** A store instance can replace only the exact guarded generation it read. */
export class RunSnapshots {
  private readonly versions = new Map<string, Version>();

  async read(file: string): Promise<Run> {
    await absent(staging(file));
    await absent(capture(file));
    const stat = await lstat(file);
    if (!stat.isDirectory() && !stat.isFile()) throw new Error("Invalid run snapshot path");
    let fenced = stat.isDirectory();
    if (fenced) await absent(path.join(file, "writing"));
    // Pin the original inode *before* reading any bytes. Old stores publish
    // by rename. Even a crash before staging now leaves the exact original
    // and a durable reason to reject the replacement on the next boot.
    if (!fenced) await link(file, capture(file));
    const body = fenced ? await readGuarded(file) : await readFile(capture(file), "utf8");
    // Inspect the original record before schema normalization can discard fields.
    const raw: Run = JSON.parse(body);
    const hash = digest(body);
    if (!fenced) {
      if (guarded(raw)) {
        await fence(file, hash, body);
        fenced = true;
      } else if (digest(await readFile(file, "utf8")) !== hash) {
        throw new Error("Run changed during snapshot capture");
      }
      await rm(capture(file));
    }
    this.versions.set(file, { hash, fenced });
    return raw;
  }

  async write(file: string, run: Run, create: boolean) {
    await absent(capture(file));
    const body = JSON.stringify(run) + "\n";
    const version = this.versions.get(file);
    if (create && version) throw new Error("Run snapshot already exists");
    if (!create && !version) throw new Error("Unknown run snapshot");
    const fenced = version?.fenced || guarded(run);
    if (version?.fenced) {
      const lock = path.join(file, "writing");
      await mkdir(lock);
      const next = path.join(lock, "next");
      try {
        const prior = await readGuarded(file);
        if (digest(prior) !== version.hash) throw new Error("Stale guarded writer");
        validateReviewLedger(run, JSON.parse(prior));
        await writeFile(next, digest(body) + "\n" + body, { flag: "wx" });
        await rename(next, current(file));
      } finally {
        await rm(next, { force: true });
        await rmdir(lock);
      }
    } else if (fenced) {
      await fence(file, version?.hash, body);
    } else {
      const temp = file + "." + randomUUID() + ".tmp";
      await writeFile(temp, body, { flag: "wx" });
      try {
        await absent(staging(file));
        if (create) await link(temp, file);
        else {
          if (digest(await readFile(file, "utf8")) !== version!.hash) throw new Error("Stale run writer");
          await rename(temp, file);
        }
      } finally {
        await rm(temp, { force: true });
      }
    }
    this.versions.set(file, { hash: digest(body), fenced });
  }

  async unchangedOrdinary(file: string): Promise<boolean> {
    const version = this.versions.get(file);
    if (!version || version.fenced) return false;
    try {
      if (!(await lstat(file)).isFile() || digest(await readFile(file, "utf8")) !== version.hash) return false;
      await absent(staging(file));
      await absent(capture(file));
      return true;
    } catch {
      return false;
    }
  }

  async remove(file: string) {
    const version = this.versions.get(file);
    if (!version || version.fenced) throw new Error("Cannot remove guarded or unknown run snapshot");
    await absent(staging(file));
    await absent(capture(file));
    if (digest(await readFile(file, "utf8")) !== version.hash) throw new Error("Stale run deletion");
    await rm(file, { force: true });
    this.versions.delete(file);
  }
}
