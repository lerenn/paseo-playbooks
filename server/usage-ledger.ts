import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { type AgentUsage, AgentUsageSchema } from "../shared/analytics";
import { agentKey } from "./agent-key";
import { addUsage, type Usage, type UsageReading, usageDelta, UsageSchema } from "../shared/types";

const SAVE_DEBOUNCE_MS = 500;

export type AgentUsageInfo = Omit<AgentUsage, "usage" | "last" | "agentId" | "at">;

/**
 * What every agent that ended a turn spent, kept per agent id (`agent-usage.json`): the last cumulative
 * reading, to turn the next one into a delta, and the sum of the deltas. A manager keeps one agent across
 * runs and the daemon's usage is per session, so the delta must not depend on the run.
 */
export class UsageLedger {
  private readonly agents = new Map<string, AgentUsage>();
  private loaded: Promise<void> | null = null;
  private writing: Promise<void> = Promise.resolve();
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly file: string) {}

  private load(): Promise<void> {
    this.loaded ??= readFile(this.file, "utf8").then(
      (text) => {
        try {
          for (const raw of Object.values(JSON.parse(text) as Record<string, unknown>)) {
            const parsed = AgentUsageSchema.safeParse(raw);
            if (parsed.success) this.agents.set(agentKey(parsed.data.agentId, parsed.data.host), parsed.data);
          }
        } catch {
          /* unreadable: start empty */
        }
      },
      () => undefined,
    );
    return this.loaded;
  }

  /**
   * Records a turn's cumulative reading; returns what this turn added, with the cost it added (`costUsd`,
   * null when the daemon reports none or when the baseline is unknown: a ledger entry from before costs were kept).
   * A cost that went down (the session's counter restarted) starts over from its new value, as the tokens do.
   */
  async record(
    agentId: string,
    info: AgentUsageInfo,
    reading: UsageReading & { totalCostUsd?: number | null },
    at = new Date().toISOString(),
  ): Promise<UsageReading & { costUsd: number | null }> {
    await this.load();
    const key = agentKey(agentId, info.host);
    const before = this.agents.get(key);
    const delta = usageDelta(before?.last, reading);
    const usage: Usage = addUsage(before?.usage ?? UsageSchema.parse({}), delta);
    const cost = typeof reading.totalCostUsd === "number" ? reading.totalCostUsd : undefined;
    const previous = before?.last.totalCostUsd;
    const costUsd = cost === undefined ? null : !before ? cost : previous === undefined ? null : cost >= previous ? cost - previous : cost;
    const { totalCostUsd: _cost, ...tokens } = reading;
    // Keep the last known cost when a turn reports none, so a later reading still has its baseline.
    const kept = cost ?? previous;
    this.agents.set(key, { ...info, agentId, at, last: kept === undefined ? tokens : { ...tokens, totalCostUsd: kept }, usage });
    this.save();
    return { ...delta, costUsd };
  }

  /** The agent's turns counted so far (0 for an unknown agent). */
  async turnsOf(agentId: string, host?: string): Promise<number> {
    await this.load();
    return this.agents.get(agentKey(agentId, host))?.usage.turns ?? 0;
  }

  async list(): Promise<AgentUsage[]> {
    await this.load();
    return [...this.agents.values()];
  }

  /** Coalesced: every turn marks the ledger dirty, one write follows a short debounce (or `flush`). */
  private save(): void {
    this.dirty = true;
    this.timer ??= setTimeout(() => void this.flush(), SAVE_DEBOUNCE_MS);
  }

  private writeNow(): void {
    const body = `${JSON.stringify(Object.fromEntries(this.agents))}\n`;
    this.writing = this.writing
      .then(async () => {
        await mkdir(path.dirname(this.file), { recursive: true });
        const temp = `${this.file}.${process.pid}.tmp`;
        await writeFile(temp, body, "utf8");
        await rename(temp, this.file);
      })
      .catch(() => undefined);
  }

  /** Writes what is waiting (without the debounce) and waits for the write in flight. */
  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.dirty) {
      this.dirty = false;
      this.writeNow();
    }
    return this.writing;
  }
}
