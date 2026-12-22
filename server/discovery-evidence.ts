import { z } from "zod";

export const DISCOVERY_BYTES = 1 << 20;
export const DISCOVERY_MS = 20_000;
export const connectionId = z.string().regex(/^[0-9a-f]{32}$/);
const identifier = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).refine(name =>
  !["__proto__", "prototype", "constructor"].includes(name) && !/^[0-9a-f]{64}$/i.test(name));
const tool = z.strictObject({
  name: identifier,
  inputSchema: z.unknown(),
  readOnlyHint: z.boolean().nullable(),
  // v1 carries no independent provenance for a semantic classification.
  semantics: z.literal("unknown"),
});
const view = z.strictObject({
  complete: z.literal(true),
  total: z.int().min(0).max(512),
  tools: z.array(tool).max(512),
});
const evidence = z.strictObject({
  version: z.literal(1), connectionId,
  observedAt: z.iso.datetime().regex(/T\d\d:\d\d:\d\d(?:\.\d+)?Z$/), fresh: z.literal(true), sameConnection: z.literal(true), preGrant: z.literal(true),
  pagination: z.strictObject({ pages: z.int().min(1).max(50), terminal: z.literal(true) }),
  hosted: view, gateway: view,
});

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid discovery evidence");
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Validate data, never compile or evaluate a returned schema. Property names are identifiers,
// including names like "description". A description annotation is not an allowed keyword.
function structural(schema: unknown, depth = 1): void {
  check(depth <= 8 && object(schema));
  for (const [key, value] of Object.entries(schema)) {
    switch (key) {
      case "type":
        check(typeof value === "string" && ["array", "boolean", "integer", "null", "number", "object", "string"].includes(value));
        break;
      case "properties":
        check(object(value) && Object.keys(value).length <= 128);
        for (const [name, field] of Object.entries(value)) {
          check(identifier.safeParse(name).success);
          structural(field, depth + 1);
        }
        break;
      case "required":
        check(Array.isArray(value) && value.length <= 128 && new Set(value).size === value.length);
        for (const name of value) check(identifier.safeParse(name).success && object(schema.properties) && Object.hasOwn(schema.properties, name));
        break;
      case "additionalProperties":
        if (typeof value === "boolean") break;
        structural(value, depth + 1);
        break;
      case "items":
        structural(value, depth + 1);
        break;
      case "anyOf": case "oneOf": case "allOf":
        check(Array.isArray(value) && value.length > 0 && value.length <= 16);
        for (const item of value) structural(item, depth + 1);
        break;
      default:
        check(false);
    }
  }
}

// JSON.parse silently accepts duplicate keys. Scan the already syntactically valid JSON
// for ambiguous members (including escaped spellings) before trusting the last value.
function uniqueKeys(raw: string): void {
  const keys: Set<string>[] = [];
  for (const token of raw.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]/g)) {
    if (token[0] === "{") {
      check(keys.length < 32);
      keys.push(new Set());
    } else if (token[0] === "}") keys.pop();
    else if (token[1]) {
      const key = JSON.parse(token[0].slice(0, -token[1].length));
      const current = keys.at(-1)!;
      check(!current.has(key));
      current.add(key);
    }
  }
}

export function discoveryEvidence(raw: string, expected: string, started: number, now: number) {
  check(typeof raw === "string" && Buffer.byteLength(raw) <= DISCOVERY_BYTES);
  const parsed: unknown = JSON.parse(raw);
  uniqueKeys(raw);
  const data = evidence.parse(parsed);
  const time = Date.parse(data.observedAt);
  // A whole-second timestamp may round down to the beginning of the request second.
  check(data.connectionId === expected && now >= started && now - started <= DISCOVERY_MS &&
    time >= Math.floor(started / 1000) * 1000 && time <= now && now - time <= DISCOVERY_MS);
  for (const side of [data.hosted, data.gateway]) {
    check(side.total === side.tools.length && new Set(side.tools.map(t => t.name)).size === side.total);
    for (const item of side.tools) {
      check(object(item.inputSchema) && item.inputSchema.type === "object");
      structural(item.inputSchema);
    }
  }
  return data;
}
