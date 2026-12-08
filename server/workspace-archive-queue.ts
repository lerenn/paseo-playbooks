import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

/** How long one `archive_workspace` call is awaited before the archive counts as submitted and the loop moves on. */
export const DEFAULT_ARCHIVE_TIMEOUT_MS = 30_000;
/** The longest wait before a submitted archive that did not take effect is submitted again. */
export const MAX_ARCHIVE_RETRY_MS = 30 * 60_000;

/** `archive_workspace` was sent and did not answer in time: the daemon may well have written the archive record and be cleaning up. */
export class ArchiveTimeout extends Error {
  constructor(workspaceId: string, ms: number) {
    super(`archive_workspace ${workspaceId} did not answer within ${ms} ms`);
  }
}

const OriginSchema = z.object({
  runId: z.string(),
  policy: z.enum(["on_end", "unarchived", "active"]),
});
export type ArchiveOrigin = z.infer<typeof OriginSchema>;

const EntrySchema = z.object({
  workspaceId: z.string(),
  origin: OriginSchema,
  submittedAt: z.string(),
  /** Calls that timed out so far. */
  attempts: z.number(),
  /** The workspace is looked at again no sooner than this. */
  checkAt: z.number(),
});
export type SubmittedArchive = z.infer<typeof EntrySchema>;

/** Wait before looking again after `attempts` timeouts: the timeout, doubling, capped. */
export function archiveRetryDelayMs(timeoutMs: number, attempts: number): number {
  return Math.min(timeoutMs * 2 ** Math.max(0, attempts - 1), MAX_ARCHIVE_RETRY_MS);
}

/** Rejects with ArchiveTimeout when `call` is still pending after `ms`; `call` itself is left running. */
export function withArchiveTimeout<T>(workspaceId: string, call: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ArchiveTimeout(workspaceId, ms)), ms);
  });
  return Promise.race([call, timeout]).finally(() => clearTimeout(timer));
}

/** Archives submitted to the daemon and not yet seen to take effect, kept on disk so a plugin reload picks them up again. */
export class SubmittedArchiveStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string) {}

  async all(): Promise<SubmittedArchive[]> {
    try {
      const parsed = z.array(EntrySchema).safeParse(JSON.parse(await readFile(this.file, "utf8")));
      return parsed.success ? parsed.data : [];
    } catch {
      return [];
    }
  }

  /** Records one more timed-out call of the workspace (the first keeps its submittedAt). Serialized and atomic. */
  noteTimeout(workspaceId: string, origin: ArchiveOrigin, timeoutMs: number, now = Date.now()): Promise<void> {
    return this.change((all) => {
      const before = all.find((entry) => entry.workspaceId === workspaceId);
      const attempts = (before?.attempts ?? 0) + 1;
      const entry = { workspaceId, origin, submittedAt: before?.submittedAt ?? new Date(now).toISOString(), attempts, checkAt: now + archiveRetryDelayMs(timeoutMs, attempts) };
      return [...all.filter((other) => other.workspaceId !== workspaceId), entry];
    });
  }

  remove(workspaceId: string): Promise<void> {
    return this.change((all) => (all.some((entry) => entry.workspaceId === workspaceId) ? all.filter((entry) => entry.workspaceId !== workspaceId) : all));
  }

  private change(fn: (all: SubmittedArchive[]) => SubmittedArchive[]): Promise<void> {
    const next = this.queue.then(async () => {
      const before = await this.all();
      const after = fn(before);
      if (after === before) return;
      await mkdir(path.dirname(this.file), { recursive: true });
      const temp = `${this.file}.tmp`;
      await writeFile(temp, JSON.stringify(after, null, 2));
      await rename(temp, this.file);
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}
