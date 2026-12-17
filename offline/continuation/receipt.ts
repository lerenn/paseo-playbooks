import { isDeepStrictEqual } from "node:util";
import { identifier } from "./eligibility";

export interface ReturnRequested {
  workspaceId: string;
  cycleId: string;
  ownerId: string;
  ownerGeneration: number;
  routeId: string;
  routeGeneration: number;
  providerTerm: number;
  barrierId: string;
  snapshotRevision: number;
  checkpointId: string;
  sessionId: string;
  requestId: string;
}

export type Reservation = ReturnRequested & { reservationId: string };
export type Receipt = Reservation & { version: "sandbox.restore.v1"; receiptId: string; writerId: string };
export type Lookup = { status: "unknown" } | { status: "absent" } | { status: "bound"; receipt: Receipt };

const numeric = ["ownerGeneration", "routeGeneration", "providerTerm", "snapshotRevision"] as const;
const ids = ["receiptId", "workspaceId", "cycleId", "ownerId", "routeId", "barrierId",
  "checkpointId", "sessionId", "requestId", "reservationId", "writerId"] as const;

// JSON.parse validates syntax but collapses duplicate keys and rounds numbers.
// Count the keys in these fixed shapes before trusting the result. Consume entire
// string tokens so digits and escaped quotes inside opaque IDs are immaterial.
function decode(raw: string, keys: number): unknown {
  const value = JSON.parse(raw);
  for (const [, colon, number] of raw.matchAll(/"(?:\\.|[^"\\])*"\s*(:)?|(-?[\d.eE+-]+)/g)) {
    if (colon) keys--;
    if (number && !/^[1-9]\d*$/.test(number)) return null;
  }
  return keys === 0 ? value : null;
}

function valid(value: unknown): value is Receipt {
  const r = value as Receipt;
  return r?.version === "sandbox.restore.v1" && Object.keys(r).length === ids.length + numeric.length + 1 &&
    ids.every(k => identifier(r[k])) && numeric.every(k => Number.isSafeInteger(r[k]) && r[k] > 0);
}

const fields = ids.length + numeric.length + 1;
export function matchesReceipt(raw: string, current: Receipt): boolean {
  try {
    const value = decode(raw, fields);
    return valid(value) && isDeepStrictEqual(value, current);
  } catch {
    return false;
  }
}

/** Only an authoritative, durably fenced negative can release a reservation. */
export function lookupResult(raw: string, expected: Reservation): Lookup {
  try {
    const envelope = JSON.parse(raw);
    if (envelope.status === "absent" && decode(raw, 1)) return { status: "absent" };
    const r = envelope.receipt;
    if (envelope.status === "bound" && decode(raw, fields + 2) && valid(r)) {
      const { version, receiptId, writerId, ...binding } = r;
      if (isDeepStrictEqual(binding, expected)) return { status: "bound", receipt: r };
    }
  } catch {
    // Includes unavailable, truncated and malformed authority replies.
  }
  return { status: "unknown" };
}
