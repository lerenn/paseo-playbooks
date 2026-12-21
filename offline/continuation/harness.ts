import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { activity, guarantees, type Host, type Subject } from "./eligibility";
import { Journal, type Authority } from "./journal";
import type { Receipt } from "./receipt";

export const cycle = "sleep";
const route = {
  ownerId: "owner", ownerGeneration: 5, routeId: "primary", routeGeneration: 8,
  providerTerm: 3, cycleId: cycle, barrierId: "fence", checkpointId: "retained", sessionId: "native",
};
export const reservation = {
  ...route, workspaceId: "sample", snapshotRevision: 12, requestId: "return-1", reservationId: "slot",
};
export const fixture: Receipt = {
  version: "sandbox.restore.v1", ...reservation, receiptId: "committed", writerId: "restored",
};
export const raw = JSON.stringify(fixture, null, 2);
export const tick = (n: number) => n * 600_000;

export function host(): Host {
  return {
    version: 1, admissionTerm: 1,
    retention: { checkpointId: route.checkpointId, essential: "retained", policy: "retain-all" },
    ...route, server: "server", workspaceGeneration: 7, consumerGeneration: 3,
    snapshotRevision: 10, tree: "tree", agentId: "worker",
    watches: "subscriptions-and-filters", eventSequence: 44, lastActivity: tick(4), validUntil: tick(30),
    activity: Object.fromEntries(activity.map(key => [key, "idle"])),
    guarantees: Object.fromEntries(guarantees.map(key => [key, true])),
    admission: { authorized: true, dependencies: true, quota: true, slots: true },
    approval: { reference: "approval", validUntil: tick(20) }, externalManager: true, retired: true,
  };
}

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

export function setup(subject: () => Subject) {
  const dir = mkdtempSync(join(tmpdir(), "shadow-"));
  const file = join(dir, "journal.db");
  const h = host();
  const authority: Authority = {
    current: () => ({ consumer: subject(), host: h }),
    lookup: () => JSON.stringify({ status: "unknown" }),
  };
  let n = 0;
  const open = () => new Journal(file, authority, () => "return-" + ++n);
  const peer = open();
  let db = open();
  cleanups.push(() => { db.close(); peer.close(); rmSync(dir, { recursive: true }); });
  return {
    h, authority, peer, get db() { return db; },
    restart() { db.close(); db = open(); },
    bind(receipt = fixture) {
      authority.lookup = () => JSON.stringify({ status: "bound", receipt });
      h.restoredAgentId = h.agentId;
      h.restoredSessionId = receipt.sessionId;
    },
    admit(grant = fixture) {
      const { actionKey, intent } = db.read(grant.cycleId);
      const admissionTerm = h.admissionTerm;
      authority.admission = ({ readId, now }) => ({
        readId, checkedAt: now, admissionTerm, committed: true, grant,
        ready: { requestId: grant.requestId, actionKey: actionKey!, intent: intent! },
      });
    },
  };
}
