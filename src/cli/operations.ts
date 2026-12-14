import { z } from "@hono/zod-openapi";
import type { Config } from "../config.js";
import { isUniqueViolation } from "../db/errors.js";
import { ApiError } from "../http/errors.js";
import type { Logger } from "../logger.js";
import { operationByCli } from "../operations/registry.js";
import { refuseUnhonoredKey, runOperation } from "../operations/run.js";
import type {
  Operation,
  OperationContext,
  OperationServices,
  Surface,
} from "../operations/types.js";

export class UsageError extends Error {}

export const EXIT = {
  ok: 0,
  failed: 1,
  usage: 2,
  notFound: 3,
  conflict: 4,
  notPermitted: 5,
  rateLimited: 6,
  pendingApproval: 7,
  interrupted: 130,
} as const;

export type ParsedCli = {
  words: string[];
  flags: Record<string, string[]>;
  bare: Set<string>;
};

export const GLOBAL_VALUE_FLAGS = new Set([
  "mode",
  "data-dir",
  "api-url",
  "api-key",
  "org",
  "format",
  "limit",
  "cursor",
  "idempotency-key",
  "credential-file",
  "transport",
  "port",
  "host",
  "path",
]);

const GLOBAL_BARE_FLAGS = new Set([
  "yes",
  "dry-run",
  "all",
  "envelope",
  "quiet",
  "verbose",
  "help",
]);

export function parseCliArgs(argv: string[]): ParsedCli {
  const words: string[] = [];
  const flags: Record<string, string[]> = {};
  const bare = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) break;
    if (!arg.startsWith("--")) {
      words.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (!name) throw new UsageError("empty flag name");
    const next = argv[i + 1];
    if (GLOBAL_BARE_FLAGS.has(name)) {
      bare.add(name);
      continue;
    }
    if (next === undefined || next.startsWith("--")) {
      if (GLOBAL_VALUE_FLAGS.has(name)) throw new UsageError(`--${name} needs a value`);
      bare.add(name);
      continue;
    }
    const values = flags[name];
    if (values) values.push(next);
    else flags[name] = [next];
    i++;
  }
  return { words, flags, bare };
}

export function lastFlag(parsed: ParsedCli, name: string): string | undefined {
  const values = parsed.flags[name];
  return values?.at(-1);
}

export function matchOperation(words: readonly string[]): {
  op: Operation;
  consumed: number;
} | null {
  for (let take = words.length; take > 0; take--) {
    const op = operationByCli(words.slice(0, take));
    if (op) return { op, consumed: take };
  }
  return null;
}

type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  anyOf?: JsonSchema[];
  enum?: unknown[];
  default?: unknown;
};

export function inputJsonSchema(op: Operation): JsonSchema {
  return z.toJSONSchema(op.input, { io: "input", unrepresentable: "any" }) as JsonSchema;
}

export function coerceFlags(
  op: Operation,
  parsed: ParsedCli,
  schema: JsonSchema = inputJsonSchema(op),
): Record<string, unknown> {
  const properties = schema.properties ?? {};
  const input: Record<string, unknown> = {};
  const unknown = Object.keys(parsed.flags).filter(
    (name) => !(name in properties) && !GLOBAL_VALUE_FLAGS.has(name),
  );
  const unknownBare = [...parsed.bare].filter(
    (name) => !GLOBAL_BARE_FLAGS.has(name) && properties[name]?.type !== "boolean",
  );
  if (unknown.length) throw new UsageError(`unknown flag --${unknown.join(", --")}`);
  if (unknownBare.length) throw new UsageError(`unknown flag --${unknownBare.join(", --")}`);

  for (const [name, property] of Object.entries(properties)) {
    const values = parsed.flags[name];
    if (values === undefined) {
      if (property.type === "boolean" && parsed.bare.has(name)) input[name] = true;
      continue;
    }
    input[name] = coerceProperty(name, property, values);
  }
  return input;
}

function coerceProperty(name: string, property: JsonSchema, values: string[]): unknown {
  const type = property.type ?? property.anyOf?.find((part) => part.type)?.type;
  if (type === "array") {
    const items = property.items ?? {};
    return values.flatMap((value) =>
      value.startsWith("[")
        ? (JSON.parse(value) as unknown[])
        : [coerceScalar(name, items.type, value)],
    );
  }
  if (type === "object") {
    try {
      return JSON.parse(values[values.length - 1] ?? "{}");
    } catch {
      throw new UsageError(`--${name} must be JSON`);
    }
  }
  if (values.length > 1) throw new UsageError(`--${name} given twice`);
  const value = values[0] ?? "";
  if (type === "boolean") {
    if (value === "true") return true;
    if (value === "false") return false;
    throw new UsageError(`--${name} must be true or false`);
  }
  if (type === "number" || type === "integer") {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) throw new UsageError(`--${name} must be a number`);
    return parsed;
  }
  return value === "null" ? null : value;
}

function coerceScalar(flag: string, type: string | undefined, value: string): unknown {
  if (type === "number" || type === "integer") {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) throw new UsageError(`--${flag} must be a number`);
    return parsed;
  }
  return value;
}

export type LocalRun = {
  config: Config;
  log: Logger;
  services: OperationServices;
  connect: () => Promise<{ db: OperationContext["root"]; close: () => void }>;
  orgId: string;
};

export type RemoteRun = {
  baseUrl: string;
  apiKey: string;
  orgId: string;
};

export type RunOptions = {
  parsed: ParsedCli;
  input: Record<string, unknown>;
  idempotencyKey?: string | undefined;
  dryRun: boolean;
  requestId?: undefined;
};

export async function runLocal(op: Operation, local: LocalRun, options: RunOptions) {
  const { db, close } = await local.connect();
  try {
    const surface: Surface = "cli-local";
    return await runOperation(op, options.input, {
      db,
      config: local.config,
      log: local.log,
      services: local.services,
      actor: {
        surface,
        orgId: local.orgId,
        keyId: null,
        scopes: ["read", "write", "admin"],
        propertyIds: null,
      },
      idempotencyKey: options.idempotencyKey,
      dryRun: options.dryRun,
    });
  } finally {
    close();
  }
}

export async function runRemote(
  op: Operation,
  remote: RemoteRun,
  options: RunOptions,
  fetchImpl: typeof fetch = fetch,
) {
  const http = op.http;
  if (!http) throw new UsageError(`${op.id} runs only against the local store`);
  refuseUnhonoredKey(op, options.idempotencyKey);
  let path = http.path;
  const query = new URLSearchParams();
  const body: Record<string, unknown> = {};
  const paramNames = shapeKeys(http.params);
  const queryNames = shapeKeys(http.query);
  const bodyNames = shapeKeys(http.body);
  for (const [name, value] of Object.entries(options.input)) {
    if (paramNames.has(name)) {
      path = path.replace(`{${name}}`, encodeURIComponent(String(value)));
    } else if (queryNames.has(name)) {
      if (value !== undefined && value !== null) query.set(name, String(value));
    } else if (bodyNames.has(name)) {
      body[name] = value;
    }
  }
  if (options.dryRun) query.set("dry_run", "true");
  const url = `${remote.baseUrl.replace(/\/$/, "")}/v1${path}${query.size ? `?${query}` : ""}`;
  const response = await fetchImpl(url, {
    method: http.method.toUpperCase(),
    headers: {
      authorization: `Bearer ${remote.apiKey}`,
      ...(http.body ? { "content-type": "application/json" } : {}),
      ...(options.idempotencyKey ? { "idempotency-key": options.idempotencyKey } : {}),
    },
    ...(http.body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  const parsed = text ? (JSON.parse(text) as unknown) : null;
  if (!response.ok) {
    const error = (parsed as { error?: { code?: string; message?: string; details?: unknown } })
      ?.error;
    throw new ApiError(
      httpStatus(response.status),
      error?.code ?? "request_failed",
      error?.message ?? `request failed with ${response.status}`,
      error?.details,
    );
  }
  return { status: response.status, body: parsed, replay: false };
}

function shapeKeys(schema: unknown): Set<string> {
  const shape = (schema as { shape?: Record<string, unknown> } | undefined)?.shape;
  return new Set(Object.keys(shape ?? {}));
}

function httpStatus(status: number): 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 501 | 503 {
  const known = [400, 401, 403, 404, 409, 422, 429, 500, 501, 503];
  return (known.includes(status) ? status : 500) as 400;
}

export function exitForResult(operationId: string, body: unknown): number {
  if (operationId === "event.follow") {
    return (body as { interrupted?: unknown } | null)?.interrupted === true
      ? EXIT.interrupted
      : EXIT.ok;
  }
  if (operationId !== "backup.verify" && operationId !== "backup.restore") return EXIT.ok;
  const ok = (body as { ok?: unknown } | null)?.ok;
  return ok === false ? EXIT.failed : EXIT.ok;
}

export function exitCodeFor(err: unknown): number {
  if (err instanceof UsageError) return EXIT.usage;
  if (err instanceof ApiError) {
    const status = err.status;
    if (err.code === "pending_approval") return EXIT.pendingApproval;
    if (err.code === "rate_limit" || err.code === "rate_limited") return EXIT.rateLimited;
    if (err.code === "scope_denied" || err.code === "operation_local_only") {
      return EXIT.notPermitted;
    }
    if (status === 404) return EXIT.notFound;
    if (status === 409 || err.code === "conflict") return EXIT.conflict;
    if (status === 401 || status === 403) return EXIT.notPermitted;
    if (status === 429) return EXIT.rateLimited;
    if (status >= 500) return EXIT.failed;
    return EXIT.usage;
  }
  if (isUniqueViolation(err)) return EXIT.conflict;
  return EXIT.failed;
}

export type OutputOptions = {
  format: "json" | "jsonl" | "table";
  envelope: boolean;
  quiet: boolean;
  operation: string;
  replay: boolean;
};

export function render(
  result: { body: unknown; replay: boolean; status: number },
  options: OutputOptions,
): string {
  if (options.quiet) return "";
  const payload = options.envelope
    ? {
        data: result.body,
        meta: {
          operation: options.operation,
          schemaVersion: 1,
          replay: result.replay,
          status: result.status,
        },
      }
    : result.body;
  if (options.format === "jsonl") {
    const items = (result.body as { items?: unknown[] } | null)?.items;
    if (Array.isArray(items)) return items.map((item) => JSON.stringify(item)).join("\n");
  }
  if (options.format === "table") return asTable(result.body);
  return JSON.stringify(payload);
}

function asTable(body: unknown): string {
  const items = (body as { items?: unknown[] } | null)?.items;
  const rows = Array.isArray(items) ? items : [body];
  const records = rows.filter(
    (row): row is Record<string, unknown> => typeof row === "object" && row !== null,
  );
  if (records.length === 0) return String(body);
  const columns = [...new Set(records.flatMap((row) => Object.keys(row)))];
  const cell = (value: unknown) =>
    value === null || value === undefined
      ? ""
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  const widths = columns.map((column) =>
    Math.max(column.length, ...records.map((row) => cell(row[column]).length)),
  );
  const line = (cells: string[]) =>
    cells.map((value, index) => value.padEnd(widths[index] ?? 0)).join("  ");
  return [
    line(columns),
    line(widths.map((width) => "-".repeat(width))),
    ...records.map((row) => line(columns.map((column) => cell(row[column])))),
  ].join("\n");
}
