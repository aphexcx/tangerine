#!/usr/bin/env node
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  openSync,
  realpathSync,
  writeSync,
} from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";
import { createModelProvider } from "./agent/providers.js";
import { readCredentialFile } from "./cli/credential-file.js";
import {
  coerceFlags,
  EXIT,
  exitCodeFor,
  exitForResult,
  lastFlag,
  matchOperation,
  UsageError as OperationUsageError,
  type ParsedCli,
  parseCliArgs,
  render,
  runLocal,
  runRemote,
} from "./cli/operations.js";
import {
  abandonServiceReceipt,
  cleanupServiceReceipt,
  installGeneration,
  issueServiceKey,
  revokeServiceKey,
} from "./cli/service-issuance.js";
import {
  ConfigError,
  loadCliConfig,
  loadConfig,
  loadDatabasePath,
  loadPmsCredentialKeys,
} from "./config.js";
import { createDb, type Db } from "./db/client.js";
import { isMissingTable } from "./db/errors.js";
import { runMigrations } from "./db/migrate.js";
import { apiKeys, organizations } from "./db/schema.js";
import { CursorFileError } from "./events/follow.js";
import { generateApiKey } from "./http/auth.js";
import { ApiError, safeError } from "./http/errors.js";
import {
  ConnectionError,
  type ConnectionView,
  connect,
  disconnect,
  getConnection,
  liveConnectionId,
  refresh,
  resealCredentials,
  rotateCredential,
} from "./integrations/pms/connections.js";
import { createConnectorRegistry } from "./integrations/pms/registry.js";
import type { ConnectorRegistry } from "./integrations/pms/sync.js";
import type { createLogger } from "./logger.js";
import { createMetrics } from "./metrics.js";
import { RestoreValidationError, resolveRestoreTarget } from "./operations/handlers/backup.js";
import { OPERATIONS } from "./operations/registry.js";
import { describeSchema } from "./operations/schema.js";
import type { OperationServices } from "./operations/types.js";
import { createProperty as insertProperty, setPropertyPhone } from "./storage/properties.js";
import { ClaudeTriageRunner } from "./triage/runner.js";
import { buildInfo } from "./version.js";

export const USAGE = `Tangerine: open-source voice AI for property management.

usage:
  tangerine bootstrap --name <name> [--org <orgId>] --output-file <path>
  tangerine org create --name <name>
  tangerine apikey create --org <orgId> --name <name> [--scopes read,write,admin] [--expires-at <iso>] [--property-ids <id,id>]
  tangerine apikey list --org <orgId>
  tangerine apikey revoke --org <orgId> --id <id>
  tangerine property create --org <orgId> --name <name> --address <address> [--phone <e164>] [--emergency-phone <e164>] [--timezone <tz>]
  tangerine property set-phone --org <orgId> --property <propertyId> --phone <e164|none>
  tangerine org set-caller-recognition --org <orgId> --mode <off|greet_first_name>
  tangerine pms connect --org <orgId> --kind <kind> --account <accountRef>   (credential JSON on stdin)
    Buildium and AppFolio require experimental: true in credentials and account validation before production identity decisions.
  tangerine pms rotate --org <orgId>                                         (credential JSON on stdin)
  tangerine pms sync --org <orgId> [--full <true|false>]
  tangerine pms status --org <orgId>
  tangerine pms disconnect --org <orgId> --yes
  tangerine pms reseal
  tangerine migrate
  tangerine mcp [--transport stdio|http] [--port <n>] [--path <path>] [--host <host>]`;

export class UsageError extends Error {}

export type ParsedArgs = { positional: string[]; flags: Record<string, string> };

export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) break;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const value = argv[i + 1];
    if (!name) throw new UsageError("empty flag name");
    if (name === "yes") {
      flags.yes = "true";
      continue;
    }
    if (value === undefined || value.startsWith("--"))
      throw new UsageError(`--${name} needs a value`);
    if (name in flags) throw new UsageError(`--${name} given twice`);
    flags[name] = value;
    i++;
  }
  return { positional, flags };
}

const e164 = z.string().regex(/^\+[1-9]\d{6,14}$/, "must be E.164, e.g. +15551234567");
const timezone = z.string().refine(
  (tz) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  },
  { message: "unknown IANA timezone" },
);

const BootstrapFlags = z.strictObject({
  name: z.string().trim().min(1),
  org: z.uuid().optional(),
  "output-file": z.string().trim().min(1),
});
const ServiceGenerationFlags = z.strictObject({
  org: z.uuid(),
  generation: z.coerce.number().int().positive().safe(),
});
const ServiceReceiptFlags = ServiceGenerationFlags.extend({
  "operation-id": z.uuid(),
  "receipt-dir": z.string().min(1),
});
const ServiceCleanupFlags = ServiceReceiptFlags.extend({
  "confirmed-hash": z.string().regex(/^[0-9a-f]{64}$/),
});
const ServiceRevokeFlags = ServiceGenerationFlags.extend({ id: z.uuid() });

function requireServiceIssuanceGate(): void {
  if (process.env.TANGERINE_EXPERIMENTAL_SERVICE_ISSUANCE !== "1")
    throw new UsageError("experimental service issuance is disabled");
}
const PropertyCreateFlags = z.strictObject({
  org: z.uuid(),
  name: z.string().trim().min(1),
  address: z.string().trim().min(1),
  phone: e164.optional(),
  "emergency-phone": e164.optional(),
  timezone: timezone.optional(),
});

const PmsConnectFlags = z.strictObject({
  org: z.uuid(),
  kind: z.string().trim().min(1),
  account: z.string().trim().min(1),
});
const PmsOrgFlags = z.strictObject({ org: z.uuid() });
const PmsSyncFlags = z.strictObject({
  org: z.uuid(),
  full: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
});

function parseFlags<T>(schema: z.ZodType<T>, flags: Record<string, string>): T {
  const parsed = schema.safeParse(flags);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues
    .map((i) => `--${i.path.join(".") || "(flags)"}: ${i.message}`)
    .join("; ");
  throw new UsageError(issues);
}

const BOOTSTRAP_KEY_NAME = "bootstrap";

function writeBootstrapFile(file: string, payload: { orgId: string; apiKey: string }): void {
  let fd: number | undefined;
  try {
    // O_NOFOLLOW: a symlink at the output path must not redirect the key somewhere else.
    fd = openSync(
      file,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
      0o600,
    );
    // `mode` applies only when the file is created; an existing file is narrowed explicitly.
    fchmodSync(fd, 0o600);
    writeSync(fd, `${JSON.stringify(payload)}\n`);
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "code" in err ? String(err.code) : "error";
    throw new UsageError(`cannot write --output-file ${file} (${code})`);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

async function bootstrap(db: Db, flags: Record<string, string>): Promise<Record<string, unknown>> {
  const input = parseFlags(BootstrapFlags, flags);
  const minted = await db.transaction(async (tx) => {
    let orgId = input.org;
    if (orgId !== undefined) {
      await refuseUnknownOrganization(tx, orgId);
    } else {
      const [counted] = await tx.select({ count: sql<number>`count(*)` }).from(organizations);
      const existing = counted?.count ?? 0;
      if (existing > 1)
        throw new UsageError("more than one organization exists; pass --org <orgId>");
      const single = existing === 1 ? await tx.query.organizations.findFirst() : undefined;
      if (single) {
        orgId = single.id;
      } else {
        const [created] = await tx
          .insert(organizations)
          .values({ name: input.name })
          .returning({ id: organizations.id });
        if (!created) throw new Error("insert returned no row");
        orgId = created.id;
      }
    }

    const key = generateApiKey();
    await tx
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(apiKeys.orgId, orgId),
          eq(apiKeys.name, BOOTSTRAP_KEY_NAME),
          isNull(apiKeys.revokedAt),
        ),
      );
    await tx.insert(apiKeys).values({
      orgId,
      name: BOOTSTRAP_KEY_NAME,
      prefix: key.prefix,
      keyHash: key.keyHash,
      scopes: ["read", "write", "admin"],
    });
    return { orgId, apiKey: key.key };
  });
  writeBootstrapFile(input["output-file"], minted);
  return { orgId: minted.orgId };
}

async function createProperty(
  db: Db,
  flags: Record<string, string>,
): Promise<Record<string, unknown>> {
  const input = await parseOrgFlags(db, PropertyCreateFlags, flags);
  const row = await db.transaction(async (tx) => {
    const created = await insertProperty(tx, input.org, {
      name: input.name,
      address: input.address,
      emergencyContactPhone: input["emergency-phone"] ?? null,
      ...(input.timezone === undefined ? {} : { timezone: input.timezone }),
    });
    if (input.phone === undefined) return created;
    const bound = await setPropertyPhone(tx, input.org, created.id, input.phone);
    if (!bound) throw new Error("created property vanished before its number was bound");
    return bound;
  });
  return {
    propertyId: row.id,
    orgId: row.orgId,
    name: row.name,
    phoneNumber: row.phoneNumber,
    emergencyContactPhone: row.emergencyContactPhone,
    timezone: row.timezone,
  };
}

function connectionSummary(row: ConnectionView): Record<string, unknown> {
  return {
    connectionId: row.id,
    orgId: row.orgId,
    kind: row.kind,
    accountRef: row.accountRef,
    status: row.status,
    credentialHint: row.credentialHint,
    syncNextAt: row.syncNextAt.toISOString(),
    syncFullRequested: row.syncFullRequested,
    lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
    lastFullSyncAt: row.lastFullSyncAt?.toISOString() ?? null,
    lastError: row.lastError,
  };
}

async function readCredential(io: CliIo): Promise<unknown> {
  const raw = (await (io.readStdin ?? readProcessStdin)()).trim();
  if (!raw) throw new UsageError("pipe the credential JSON on standard input");
  try {
    return JSON.parse(raw);
  } catch {
    throw new UsageError("standard input is not valid JSON");
  }
}

const MAX_STDIN_BYTES = 64 * 1024;

async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > MAX_STDIN_BYTES) throw new UsageError("standard input is larger than 64 KiB");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function connectionDeps(db: Db, io: CliIo) {
  return {
    db,
    log: pino({ level: "silent" }),
    registry: io.registry ?? createConnectorRegistry(),
    keyring: loadPmsCredentialKeys(),
    ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}),
  };
}

async function pmsCommand(
  work: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof ConnectionError && ["invalid", "conflict", "not_found"].includes(err.code)) {
      throw new UsageError(err.message);
    }
    throw err;
  }
}

function withoutYes(flags: Record<string, string>): Record<string, string> {
  const { yes: _yes, ...rest } = flags;
  return rest;
}

function unknownOrganization(orgId: string): ApiError {
  return new ApiError(404, "not_found", `organization ${orgId} not found`);
}

async function refuseUnknownOrganization(db: Pick<Db, "select">, orgId: string): Promise<void> {
  const known = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .catch((err: unknown) => {
      if (isMissingTable(err)) return [];
      throw err;
    });
  if (known.length === 0) throw unknownOrganization(orgId);
}

async function parseOrgFlags<T extends { org: string }>(
  db: Db,
  schema: z.ZodType<T>,
  flags: Record<string, string>,
): Promise<T> {
  const input = parseFlags(schema, flags);
  await refuseUnknownOrganization(db, input.org);
  return input;
}

export type CliIo = {
  readStdin?: () => Promise<string>;
  registry?: ConnectorRegistry;
  fetchImpl?: typeof fetch;
};

export async function main(argv: string[], io: CliIo = {}): Promise<number> {
  let legacy: ParsedArgs | null = null;
  try {
    legacy = parseArgs(argv);
  } catch {
    legacy = null;
  }
  if (legacy) {
    const legacyCommand = legacy.positional.join(" ");
    const handler = legacyHandler(legacyCommand, legacy);
    if (handler) {
      let databasePath: string;
      try {
        databasePath = loadDatabasePath();
      } catch (err) {
        return fail(err);
      }
      const { db, sqlite } = createDb(databasePath);
      try {
        const result = await handler(db, legacy, io, sqlite);
        if (result) process.stdout.write(`${JSON.stringify(result)}\n`);
        return 0;
      } catch (err) {
        return fail(err);
      } finally {
        sqlite.close();
      }
    }
  }
  return runOperationCommand(argv, io);
}

const REGISTRY_CREDENTIAL_COMMANDS = new Set(["pms connect", "pms rotate"]);

function legacyHandler(command: string, parsed: ParsedArgs): LegacyHandler | undefined {
  if (parsed.flags["credential-file"] !== undefined && REGISTRY_CREDENTIAL_COMMANDS.has(command)) {
    return undefined;
  }
  return LEGACY_COMMANDS[command];
}

const MCP_VALUE_FLAGS = new Set(["transport", "port", "host", "path", "org", "data-dir"]);
const MCP_BARE_FLAGS = new Set(["verbose"]);

async function runMcpCommand(parsed: ParsedCli): Promise<number> {
  const unknownValues = Object.keys(parsed.flags).filter((name) => !MCP_VALUE_FLAGS.has(name));
  const unknownBare = [...parsed.bare].filter((name) => !MCP_BARE_FLAGS.has(name));
  if (unknownValues.length > 0 || unknownBare.length > 0) {
    const names = [...unknownValues, ...unknownBare].map((name) => `--${name}`).join(", ");
    return fail(new OperationUsageError(`unknown flag ${names}`));
  }
  for (const name of MCP_VALUE_FLAGS) {
    if (parsed.bare.has(name)) {
      return fail(new OperationUsageError(`--${name} needs a value`));
    }
  }

  const transport = lastFlag(parsed, "transport") ?? "stdio";
  if (transport !== "stdio" && transport !== "http") {
    return fail(new OperationUsageError('--transport must be "stdio" or "http"'));
  }
  const portText = lastFlag(parsed, "port");
  const port = portText === undefined ? 8787 : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return fail(new OperationUsageError("--port must be an integer between 1 and 65535"));
  }
  const host = lastFlag(parsed, "host") ?? "127.0.0.1";
  if (host.length === 0) return fail(new OperationUsageError("--host must not be empty"));
  const path = lastFlag(parsed, "path") ?? "/mcp";
  if (!path.startsWith("/")) {
    return fail(new OperationUsageError('--path must start with "/"'));
  }

  if (transport === "stdio" || lastFlag(parsed, "org") !== undefined) {
    try {
      await refuseUnusableOrganization(parsed);
    } catch (err) {
      return fail(err);
    }
  }
  const databasePath = localDatabasePath(parsed);
  const config = { ...loadCliConfig(), TANGERINE_DB_PATH: databasePath };
  const log = parsed.bare.has("verbose")
    ? pino({ level: "debug" }, pino.destination(2))
    : pino({ level: "silent" });
  const { db, sqlite } = createDb(databasePath);
  const services = localServices(config, log, db);
  const orgId = lastFlag(parsed, "org") ?? (await singleOrgId(db));
  try {
    const { runMcpServer } = await import("./mcp/index.js");
    await runMcpServer({ db, config, log, services, transport, port, host, path, orgId });
    return 0;
  } catch (err) {
    return fail(err);
  } finally {
    sqlite.close();
  }
}

async function runOperationCommand(argv: string[], io: CliIo): Promise<number> {
  let parsed: ParsedCli;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    return fail(err);
  }
  if (parsed.bare.has("help")) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const words = parsed.words;
  if (words.length === 0) {
    process.stderr.write(`${USAGE}\n`);
    return EXIT.usage;
  }
  if (words[0] === "mcp") {
    if (words.length > 1) {
      return fail(new OperationUsageError(`unexpected argument "${words.slice(1).join(" ")}"`));
    }
    return runMcpCommand(parsed).catch(fail);
  }
  if ((words[0] === "version" || words[0] === "schema") && lastFlag(parsed, "org") !== undefined) {
    return fail(new OperationUsageError(`${words[0]} does not take --org`));
  }
  if (words[0] === "version") {
    try {
      process.stdout.write(`${JSON.stringify(buildInfo(loadCliConfig()))}\n`);
    } catch (err) {
      return fail(err);
    }
    return 0;
  }
  if (words[0] === "schema") {
    const schema = describeSchema(OPERATIONS);
    if (words.length === 1) {
      process.stdout.write(`${JSON.stringify(schema)}\n`);
      return 0;
    }
    const wanted = words.slice(1).join(".");
    const found = schema.operations.find((op) => op.id === wanted);
    if (!found) return fail(new OperationUsageError(`unknown operation "${wanted}"`));
    process.stdout.write(`${JSON.stringify(found)}\n`);
    return 0;
  }

  const format = lastFlag(parsed, "format") ?? "json";
  if (!["json", "jsonl", "table"].includes(format)) {
    return fail(new OperationUsageError("--format must be json, jsonl or table"));
  }

  const matched = matchOperation(words);
  if (!matched) {
    return fail(new OperationUsageError(`unknown command "${words.join(" ")}"`));
  }
  const { op, consumed } = matched;
  if (consumed !== words.length) {
    return fail(
      new OperationUsageError(`unexpected argument "${words.slice(consumed).join(" ")}"`),
    );
  }

  const declaredMode = lastFlag(parsed, "mode");
  const hasModeField = Boolean(
    (op.input as unknown as { shape?: Record<string, unknown> }).shape?.mode,
  );
  if (declaredMode !== undefined && !hasModeField && !["local", "remote"].includes(declaredMode)) {
    return fail(new OperationUsageError('--mode must be "local" or "remote"'));
  }

  const local = !runsRemotely(parsed);
  const explicitOrg = local && lastFlag(parsed, "org") !== undefined;
  if (local && !op.instanceWide && !explicitOrg) {
    try {
      await refuseUnusableOrganization(parsed);
    } catch (err) {
      return fail(err);
    }
  }

  const credentialFile = lastFlag(parsed, "credential-file");
  let input: Record<string, unknown>;
  try {
    input = coerceFlags(op, parsed);
    if (credentialFile !== undefined) {
      const fields = (op.input as unknown as { shape?: Record<string, unknown> }).shape;
      if (!fields?.credentials) {
        throw new OperationUsageError(`${op.id} does not take --credential-file`);
      }
      if (explicitOrg) await refuseUnusableOrganization(parsed);
      input = { ...input, credentials: readCredentialFile(credentialFile) };
    }
    const checked = op.input.safeParse(input);
    if (!checked.success) {
      const issues = checked.error.issues
        .map((issue) => `--${issue.path.join(".") || "(flags)"}: ${issue.message}`)
        .join("; ");
      throw new OperationUsageError(issues);
    }
    input = checked.data as Record<string, unknown>;
  } catch (err) {
    return fail(err);
  }
  if (parsed.bare.has("dry-run") && !op.plan && op.risk !== "read") {
    return fail(new OperationUsageError(`${op.id} does not describe a dry run`));
  }
  if (needsConfirmation(op.risk) && !parsed.bare.has("yes") && !parsed.bare.has("dry-run")) {
    return fail(
      new OperationUsageError(`${op.id} is a ${op.risk} operation; pass --yes to run it`),
    );
  }
  const all = parsed.bare.has("all");
  if (all) {
    const fields = Object.keys((op.input as unknown as { shape?: object }).shape ?? {});
    if (!fields.includes("cursor") || !fields.includes("limit")) {
      return fail(
        new OperationUsageError(`${op.id} is not a paginated list; --all cannot page it`),
      );
    }
  }

  const idempotencyKey = lastFlag(parsed, "idempotency-key");
  const options = {
    parsed,
    input,
    idempotencyKey,
    dryRun: parsed.bare.has("dry-run"),
  };

  try {
    if (local && op.id === "backup.restore" && typeof input.output === "string") {
      resolveRestoreTarget(localDatabasePath(parsed), input.output);
    }
    if (explicitOrg && credentialFile === undefined && op.id !== "doctor") {
      await refuseUnusableOrganization(parsed);
    }
    let result = await execute(op.id, options, parsed, io).catch((err: unknown) => {
      if (!(err instanceof RestoreValidationError)) throw err;
      return { status: err.status, body: err.report, replay: false };
    });
    if (all) result = await collectAll(op.id, options, parsed, io, result);
    if (op.id !== "event.follow") {
      const output = render(result, {
        format: (lastFlag(parsed, "format") ?? "json") as "json" | "jsonl" | "table",
        envelope: parsed.bare.has("envelope"),
        quiet: parsed.bare.has("quiet"),
        operation: op.id,
        replay: result.replay,
      });
      if (output) process.stdout.write(`${output}\n`);
    }
    return exitForResult(op.id, result.body);
  } catch (err) {
    return fail(err);
  }
}

async function collectAll(
  operationId: string,
  options: {
    parsed: ParsedCli;
    input: Record<string, unknown>;
    idempotencyKey: string | undefined;
    dryRun: boolean;
  },
  parsed: ParsedCli,
  io: CliIo,
  first: { status: number; body: unknown; replay: boolean },
) {
  const items = [...((first.body as { items?: unknown[] } | null)?.items ?? [])];
  let cursor = (first.body as { nextCursor?: string | null } | null)?.nextCursor ?? null;
  for (let pages = 1; cursor && pages < MAX_PAGES; pages++) {
    const page = await execute(
      operationId,
      { ...options, input: { ...options.input, cursor } },
      parsed,
      io,
    );
    items.push(...((page.body as { items?: unknown[] } | null)?.items ?? []));
    cursor = (page.body as { nextCursor?: string | null } | null)?.nextCursor ?? null;
  }
  if (cursor) {
    throw new OperationUsageError(
      `--all stopped after ${MAX_PAGES} pages with more to read; resume from cursor ${cursor}`,
    );
  }
  return { ...first, body: { items, nextCursor: null } };
}

const MAX_PAGES = 1000;

function needsConfirmation(risk: string): boolean {
  return risk === "destructive";
}

async function execute(
  operationId: string,
  options: {
    parsed: ParsedCli;
    input: Record<string, unknown>;
    idempotencyKey: string | undefined;
    dryRun: boolean;
  },
  parsed: ParsedCli,
  io: CliIo,
) {
  const { operationById } = await import("./operations/registry.js");
  const op = operationById(operationId);
  if (!op) throw new OperationUsageError(`unknown operation "${operationId}"`);
  if (runsRemotely(parsed)) {
    const baseUrl = lastFlag(parsed, "api-url") ?? process.env.TANGERINE_API_URL;
    const apiKey = lastFlag(parsed, "api-key") ?? process.env.TANGERINE_API_KEY;
    if (!baseUrl) throw new OperationUsageError("remote mode needs --api-url or TANGERINE_API_URL");
    if (!apiKey) throw new OperationUsageError("remote mode needs --api-key or TANGERINE_API_KEY");
    return runRemote(op, { baseUrl, apiKey, orgId: "" }, options, io.fetchImpl ?? fetch);
  }
  const deployment = op.id === "doctor" ? loadConfig() : undefined;
  if (deployment && lastFlag(parsed, "org") !== undefined) {
    await refuseUnusableOrganization(parsed);
  }
  const databasePath = localDatabasePath(parsed, deployment?.TANGERINE_DB_PATH);
  const config = {
    ...(deployment ?? loadCliConfig()),
    TANGERINE_DB_PATH: databasePath,
  };
  const log = parsed.bare.has("verbose")
    ? pino({ level: "debug" }, pino.destination(2))
    : pino({ level: "silent" });
  const { db, sqlite } = createDb(databasePath);
  const services = localServices(config, log, db);
  const orgId = lastFlag(parsed, "org") ?? (await singleOrgId(db));
  try {
    return await runLocal(
      op,
      { config, log, services, connect: async () => ({ db, close: () => {} }), orgId },
      options,
    );
  } finally {
    sqlite.close();
  }
}

const AMBIGUOUS_ORGANIZATION = "more than one organization exists; pass --org <orgId>";

async function organizationIds(db: Db): Promise<string[]> {
  try {
    const rows = await db.select({ id: organizations.id }).from(organizations).limit(2);
    return rows.map((row) => row.id);
  } catch (err) {
    if (isMissingTable(err)) return [];
    throw err;
  }
}

async function singleOrgId(db: Db): Promise<string> {
  const ids = await organizationIds(db);
  return ids.length === 1 ? (ids[0] ?? "") : "";
}

function localDatabasePath(parsed: ParsedCli, configuredPath?: string): string {
  const dataDir = lastFlag(parsed, "data-dir") ?? process.env.TANGERINE_DATA_DIR;
  return dataDir
    ? `${dataDir.replace(/\/$/, "")}/tangerine.db`
    : (configuredPath ?? loadDatabasePath());
}

function runsRemotely(parsed: ParsedCli): boolean {
  const modeFlag = lastFlag(parsed, "mode");
  const mode =
    modeFlag === "local" || modeFlag === "remote"
      ? modeFlag
      : (process.env.TANGERINE_MODE ?? "local");
  return mode === "remote";
}

async function refuseUnusableOrganization(parsed: ParsedCli): Promise<void> {
  const orgId = lastFlag(parsed, "org");
  const databasePath = localDatabasePath(parsed);
  if (databasePath !== ":memory:" && !existsSync(databasePath)) {
    if (orgId !== undefined) throw unknownOrganization(orgId);
    return;
  }
  const { db, sqlite } = createDb(databasePath);
  try {
    if (orgId !== undefined) {
      await refuseUnknownOrganization(db, orgId);
    } else if ((await organizationIds(db)).length > 1) {
      throw new OperationUsageError(AMBIGUOUS_ORGANIZATION);
    }
  } finally {
    sqlite.close();
  }
}

function localServices(
  config: ReturnType<typeof loadCliConfig>,
  log: ReturnType<typeof createLogger>,
  db: Db,
): OperationServices {
  let metrics: ReturnType<typeof createMetrics> | undefined;
  let pmsRegistry: ConnectorRegistry | undefined;
  let triage: ClaudeTriageRunner | undefined;
  return {
    get metrics() {
      if (!metrics) metrics = createMetrics();
      return metrics;
    },
    get pmsRegistry() {
      if (!pmsRegistry) pmsRegistry = createConnectorRegistry();
      return pmsRegistry;
    },
    get triage() {
      if (!triage) {
        triage = new ClaudeTriageRunner({
          provider: createModelProvider(config),
          db,
          model: config.TRIAGE_MODEL,
          log,
        });
      }
      return triage;
    },
  };
}

type LegacyHandler = (
  db: Db,
  parsed: ParsedArgs,
  io: CliIo,
  sqlite: DatabaseSync,
) => Promise<Record<string, unknown> | null>;

const LEGACY_COMMANDS: Record<string, LegacyHandler> = {
  "service-key generation": async (db, parsed, _io, sqlite) => {
    requireServiceIssuanceGate();
    const input = await parseOrgFlags(db, ServiceGenerationFlags, parsed.flags);
    installGeneration(sqlite, input.org, input.generation);
    return { orgId: input.org, generation: input.generation };
  },
  "service-key issue": async (db, parsed, _io, sqlite) => {
    requireServiceIssuanceGate();
    const input = await parseOrgFlags(db, ServiceReceiptFlags, parsed.flags);
    const result = issueServiceKey(sqlite, {
      orgId: input.org,
      generation: input.generation,
      operationId: input["operation-id"],
      receiptDir: input["receipt-dir"],
    });
    return {
      orgId: input.org,
      generation: input.generation,
      operationId: input["operation-id"],
      ...result,
    };
  },
  "service-key cleanup": async (db, parsed, _io, sqlite) => {
    requireServiceIssuanceGate();
    const input = await parseOrgFlags(db, ServiceCleanupFlags, parsed.flags);
    cleanupServiceReceipt(
      sqlite,
      {
        orgId: input.org,
        generation: input.generation,
        operationId: input["operation-id"],
        receiptDir: input["receipt-dir"],
      },
      input["confirmed-hash"],
    );
    return { operationId: input["operation-id"], cleaned: true };
  },
  "service-key revoke": async (db, parsed, _io, sqlite) => {
    requireServiceIssuanceGate();
    const input = await parseOrgFlags(db, ServiceRevokeFlags, parsed.flags);
    revokeServiceKey(sqlite, input.org, input.generation, input.id);
    return { keyId: input.id, revoked: true };
  },
  "service-key abandon": async (db, parsed, _io, sqlite) => {
    requireServiceIssuanceGate();
    const input = await parseOrgFlags(db, ServiceReceiptFlags, parsed.flags);
    abandonServiceReceipt(sqlite, {
      orgId: input.org,
      generation: input.generation,
      operationId: input["operation-id"],
      receiptDir: input["receipt-dir"],
    });
    return { operationId: input["operation-id"], abandoned: true };
  },
  bootstrap: (db, parsed) => bootstrap(db, parsed.flags),
  "property create": (db, parsed) => createProperty(db, parsed.flags),
  "pms connect": (db, parsed, io) =>
    pmsCommand(async () => {
      const input = await parseOrgFlags(db, PmsConnectFlags, parsed.flags);
      const credential = await readCredential(io);
      const row = await connect(connectionDeps(db, io), input.org, {
        kind: input.kind,
        accountRef: input.account,
        credential,
      });
      return connectionSummary(row);
    }),
  "pms rotate": (db, parsed, io) =>
    pmsCommand(async () => {
      const { org } = await parseOrgFlags(db, PmsOrgFlags, parsed.flags);
      const id = await liveConnectionId(db, org);
      const credential = await readCredential(io);
      return connectionSummary(await rotateCredential(connectionDeps(db, io), org, id, credential));
    }),
  "pms sync": (db, parsed) =>
    pmsCommand(async () => {
      const { org, full } = await parseOrgFlags(db, PmsSyncFlags, parsed.flags);
      return connectionSummary(await refresh(db, org, await liveConnectionId(db, org), { full }));
    }),
  "pms status": (db, parsed) =>
    pmsCommand(async () => {
      const { org } = await parseOrgFlags(db, PmsOrgFlags, parsed.flags);
      return connectionSummary(await getConnection(db, org, await liveConnectionId(db, org)));
    }),
  "pms disconnect": (db, parsed) =>
    pmsCommand(async () => {
      if (parsed.flags.yes !== "true") {
        throw new UsageError("pms disconnect deletes the sealed credential; pass --yes");
      }
      const { org } = await parseOrgFlags(db, PmsOrgFlags, withoutYes(parsed.flags));
      const id = await liveConnectionId(db, org);
      await disconnect(db, org, id);
      return { connectionId: id, orgId: org, status: "disconnected" };
    }),
  "pms reseal": async (db, parsed) => {
    if (Object.keys(parsed.flags).length > 0) throw new UsageError("pms reseal takes no flags");
    return { resealed: await resealCredentials(db, loadPmsCredentialKeys()) };
  },
  migrate: async (db, parsed, _io, sqlite) => {
    if (Object.keys(parsed.flags).length > 0) throw new UsageError("migrate takes no flags");
    await runMigrations({ db, sqlite });
    return { migrated: true };
  },
};

function fail(err: unknown): number {
  if (err instanceof OperationUsageError || err instanceof UsageError) {
    process.stderr.write(`error: ${err.message}\n`);
    return EXIT.usage;
  }
  if (err instanceof ApiError) {
    process.stderr.write(`error: ${err.message}\n`);
    return exitCodeFor(err);
  }
  if (err instanceof ConfigError || err instanceof CursorFileError) {
    process.stderr.write(`error: ${err.message}\n`);
    return EXIT.failed;
  }
  const safe = safeError(err);
  process.stderr.write(`error: ${safe.message}${safe.code ? ` (${safe.code})` : ""}\n`);
  return exitCodeFor(err);
}

function runsAsEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (runsAsEntryPoint()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
