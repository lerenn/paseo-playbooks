import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { StepHost } from "../shared/types";
import { hostText } from "./host-text";

type PaseoApi = PluginHandlerContext["paseo"];

/** How long opening a host's client may take before the host counts as unreachable. */
export const HOST_CONNECT_TIMEOUT_MS = 30_000;

/** How long a replaced client stays open: longer than any call begun on it (a wait of 60 s between two reads of 60 s at most). */
export const RETIRED_CLIENT_MS = 5 * 60_000;

const STOPPING = "the plugin is stopping";

/** A step's host could not be reached. Never answered by using the local daemon instead. */
export class HostUnreachableError extends Error {
  constructor(readonly serverId: string, cause: unknown) {
    super(`Paseo host "${serverId}" cannot be reached: ${hostText(cause instanceof Error ? cause.message : String(cause))}. Check that it is connected (list_hosts)`, { cause });
    this.name = "HostUnreachableError";
  }
}

/** Codes the SDK puts on an error when the connection is gone. A request without an answer has another one: its connection may be fine. */
const LOST_CODES = new Set(["DAEMON_CONNECTION_LOST", "host_offline"]);

/** The lost connection behind an error, itself or one of its causes; null when the host answered. Read by code: the SDK's class is not the plugin's. */
export function lostConnection(error: unknown): Error | null {
  for (let current = error, depth = 0; current instanceof Error && depth < 5; current = current.cause, depth++) {
    if (LOST_CODES.has((current as Error & { code?: string }).code ?? "")) return current;
  }
  return null;
}

/** Whether a message surely did not leave: the SDK marks a request it sent and got no answer to (`outcome: "unknown"`). */
export function neverSent(error: unknown): boolean {
  const lost = lostConnection(error);
  return lost !== null && (lost as Error & { outcome?: string }).outcome !== "unknown";
}

/** Whether the host itself said no to a request, so that it was not carried out. What may only mean that its answer is missing does not count. */
export function refusedByHost(error: unknown): boolean {
  return error instanceof Error && lostConnection(error) === null && !(error instanceof HostUnreachableError) && !/time(d )?out|closed|disposed|not connected/i.test(error.message);
}

/**
 * Waits for a call to a host for at most `ms`, then the host counts as unreachable: the SDK can wait for a lost connection to come
 * back, for as long as that takes. A value that arrives later goes to `late`.
 */
export function withinDeadline<T>(call: Promise<T>, ms: number, serverId: string, what: string, late?: (value: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      const limit = ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.ceil(ms / 1000)} s`;
      reject(new HostUnreachableError(serverId, new Error(`it did not ${what} within ${limit}`)));
    }, ms);
    call.then((value) => {
      clearTimeout(timer);
      if (expired) late?.(value);
      else resolve(value);
    }, (error: unknown) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/**
 * The daemon API of a step's host (ADR 2026-12-28-step-host): the plugin's own daemon for a step with no host, else a
 * client of that connected host, opened on first use and kept. The client reconnects by itself, but only after a delay that grows
 * with the outage: `repeatable` replaces one that is still cut off when a step needs it.
 */
export class StepHosts {
  /** The client of each host, or the connection that is opening it: one at a time. `api` is set once it is open. */
  private readonly clients = new Map<string, { opening: Promise<PaseoApi>; api?: PaseoApi }>();
  /** Clients not closed yet: each is closed once, some time after it was replaced or by `dispose`. */
  private readonly open = new Set<PaseoApi>();
  /** Closes each replaced client later. */
  private readonly retiring = new Set<ReturnType<typeof setTimeout>>();
  /** Gives up each connection still opening. */
  private readonly connecting = new Set<(reason: Error) => void>();
  private disposed = false;
  private ownId: string | null = null;

  constructor(private readonly local: () => PaseoApi, private readonly connectTimeoutMs = HOST_CONNECT_TIMEOUT_MS) {}

  async api(host: Pick<StepHost, "serverId"> | null | undefined): Promise<PaseoApi> {
    if (!host) return this.local();
    if (this.disposed) throw new HostUnreachableError(host.serverId, STOPPING);
    const known = this.clients.get(host.serverId);
    if (known) return known.opening;
    const entry: { opening: Promise<PaseoApi>; api?: PaseoApi } = { opening: this.connect(host.serverId) };
    this.clients.set(host.serverId, entry);
    entry.opening.then((api) => (entry.api = api), () => {
      // A failed connection is not kept: the next use tries again.
      if (this.clients.get(host.serverId) === entry) this.clients.delete(host.serverId);
    });
    return entry.opening;
  }

  /**
   * Makes a call that is harmless to repeat. When its connection turns out to be lost, it is made once more on a new one; lost
   * again, the host counts as unreachable. Never for a call that creates something: a lost one may have been carried out.
   */
  async repeatable<T>(host: Pick<StepHost, "serverId"> | null | undefined, call: (api: PaseoApi) => Promise<T>): Promise<T> {
    const api = await this.api(host);
    if (!host) return call(api);
    try {
      return await call(api);
    } catch (error) {
      if (!lostConnection(error)) throw error;
    }
    this.retire(host.serverId, api);
    const fresh = await this.api(host);
    try {
      return await call(fresh);
    } catch (error) {
      const lost = lostConnection(error);
      throw lost ? new HostUnreachableError(host.serverId, lost) : error;
    }
  }

  /** After several failed reads: the next call to this host opens a new connection when the present one is lost. */
  renew(host: Pick<StepHost, "serverId">): void {
    const api = this.clients.get(host.serverId)?.api;
    if (api) this.retire(host.serverId, api);
  }

  /** Forgets a client, unless another call replaced it already. It is closed later: it may have reconnected, with others' calls on it. */
  private retire(serverId: string, api: PaseoApi): void {
    if (this.clients.get(serverId)?.api !== api) return;
    this.clients.delete(serverId);
    const timer = setTimeout(() => {
      this.retiring.delete(timer);
      if (this.open.delete(api)) void api.dispose().catch(() => undefined);
    }, RETIRED_CLIENT_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.retiring.add(timer);
  }

  /** Whether this id is the plugin's own daemon's. Throws when that cannot be read. */
  async isOwnDaemon(serverId: string): Promise<boolean> {
    this.ownId ??= (await this.local().hosts.list()).self.serverId;
    return this.ownId === serverId;
  }

  private connect(serverId: string): Promise<PaseoApi> {
    return new Promise((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        return this.connecting.delete(giveUp);
      };
      const giveUp = (reason: unknown) => {
        if (settle()) reject(new HostUnreachableError(serverId, reason));
      };
      const timer = setTimeout(() => giveUp(new Error(`no answer within ${Math.round(this.connectTimeoutMs / 1000)} s`)), this.connectTimeoutMs);
      this.connecting.add(giveUp);
      Promise.resolve().then(() => this.local().hosts.client(serverId)).then((client) => {
        if (settle()) {
          this.open.add(client);
          resolve(client);
          return undefined;
        }
        // It came after the deadline, or after the plugin stopped: nobody uses it.
        return client.dispose().catch(() => undefined);
      }, giveUp);
    });
  }

  /** Closes every open client (a wait in flight on one of them then fails) and gives up those still connecting, without waiting for them. */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const giveUp of [...this.connecting]) giveUp(new Error(STOPPING));
    for (const timer of this.retiring) clearTimeout(timer);
    this.retiring.clear();
    const clients = [...this.open];
    this.open.clear();
    this.clients.clear();
    await Promise.allSettled(clients.map((client) => client.dispose()));
  }
}
