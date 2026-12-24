// Ordered, single-flight JSON frames. The sequence number is local to one pipe.
// Identity, scope, authority and durable uniqueness are always supplied by the host.
import { isDeepStrictEqual } from "node:util";
export const requestLimit = 16384, resultLimit = 65536, maxCalls = 16;

export function need(value: unknown): asserts value {
  if (!value)
    throw Error("Script tool unavailable");
}

export function named(name: unknown): name is string {
  return typeof name === "string" && /^[A-Za-z][A-Za-z0-9._-]{0,95}$/.test(name);
}

export function frame(row: unknown[], limit: number) {
  const line = JSON.stringify(row);
  need(Buffer.byteLength(line) + 1 <= limit && isDeepStrictEqual(row, JSON.parse(line)));
  return line + "\n";
}

export function decoder(limit: number) {
  let pending = Buffer.alloc(0);
  return (chunk: Buffer): unknown[] | undefined => {
    need(Buffer.isBuffer(chunk) && pending.length + chunk.length <= limit);
    pending = Buffer.concat([pending, chunk]);
    const end = pending.indexOf(10);
    if (end === -1)
      return;
    need(end === pending.length - 1);
    const line = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(pending.subarray(0, end));
    pending = Buffer.alloc(0);
    const row: unknown = JSON.parse(line);
    need(Array.isArray(row) && JSON.stringify(row) === line);
    return row;
  };
}
