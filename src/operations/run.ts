import { createHash } from "node:crypto";
import { SpanStatusCode } from "@opentelemetry/api";
import { and, eq, gt, isNull, lt, or } from "drizzle-orm";
import type { Config } from "../config.js";
import type { Db, StorageDb } from "../db/client.js";
import { apiKeys, auditLog, idempotencyKeys } from "../db/schema.js";
import { runAfterCommit } from "../db/sqlite.js";
import { ApiError, OperationNotAppliedError } from "../http/errors.js";
import {
  managedConsoleDeletes,
  managedPmsWrites,
  managedWriteIdentity,
} from "../http/managed-write.js";
import type { Logger } from "../logger.js";
import { DELETED_RECORD_REPLIES, redactStoredResponses } from "../storage/idempotency.js";
import { startSpan } from "../telemetry/trace.js";
import { recordUsage } from "../telemetry/usage.js";
import { enforcePropertyScope, enforceScopedReplay } from "./property-scope.js";
import {
  type Actor,
  isLocalOperator,
  type NotIdempotent,
  type Operation,
  type OperationContext,
  type OperationServices,
  type Risk,
  type Scope,
} from "./types.js";

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

const LAST_USED_RESOLUTION_MS = 60_000;

export type RunDeps = {
  db: Db;
  config: Config;
  log: Logger;
  services: OperationServices;
  actor: Actor;
  requestId?: string | undefined;
  idempotencyKey?: string | undefined;
  dryRun?: boolean | undefined;
};

export type RunResult = {
  status: number;
  body: unknown;
  replay: boolean;
};

export function requestHash(op: Operation, input: unknown): string {
  return createHash("sha256")
    .update(`${op.id}\n${stableJson(input)}`)
    .digest("hex");
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

function targetIds(op: OpMeta, input: unknown): string[] {
  if (input === null || typeof input !== "object") return [];
  const ids: string[] = [];
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (op.redact?.includes(key)) continue;
    if (typeof value !== "string") continue;
    if (key === "id" || key.endsWith("Id") || key === "property" || key === "connection") {
      ids.push(value);
    }
  }
  return ids.slice(0, 8);
}

type OpMeta = {
  id: string;
  risk: Risk;
  scope: Scope;
  anyKey?: boolean | undefined;
  localOnly?: boolean | undefined;
  redact?: readonly string[] | undefined;
};

function auditDetail(op: OpMeta, input: unknown): Record<string, unknown> | undefined {
  if (!op.redact?.length) return undefined;
  const detail: Record<string, unknown> = {};
  const record = input as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (op.redact.includes(key)) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      detail[key] = value;
    }
  }
  return detail;
}

export function assertAllowed(op: OpMeta, actor: Actor): void {
  if (op.localOnly && !isLocalOperator(actor)) {
    throw new ApiError(
      501,
      "operation_local_only",
      `${op.id} runs against the local store: use a local CLI invocation or the local stdio MCP transport`,
    );
  }
  const managedAdminWrite =
    managedWriteIdentity() !== undefined &&
    actor.scopes.includes("write") &&
    (managedPmsWrites.has(op.id) || managedConsoleDeletes.has(op.id));
  const permittedKey = op.anyKey && actor.keyId !== null;
  if (!actor.scopes.includes(op.scope) && !managedAdminWrite && !permittedKey) {
    throw new ApiError(
      403,
      "scope_denied",
      `${op.id} requires the ${op.scope} scope; this key has ${actor.scopes.join(", ") || "none"}`,
    );
  }
}

function auditMetadata(
  op: OpMeta,
  actor: Actor,
  input: unknown,
  requestId: string | undefined,
  idempotencyKey: string | undefined,
): Omit<typeof auditLog.$inferInsert, "outcome"> {
  return {
    orgId: actor.orgId || null,
    surface: actor.surface,
    principal: actor.keyId ?? "operator",
    keyId: actor.keyId,
    operationId: op.id,
    risk: op.risk,
    targetIds: targetIds(op, input),
    idempotencyKey: idempotencyKey ?? null,
    requestId: requestId ?? null,
    ip: actor.ip ?? null,
  };
}

async function writeAudit(
  db: Db,
  op: OpMeta,
  actor: Actor,
  input: unknown,
  outcome: { ok: true; status: number } | { ok: false; status: number; code: string },
  requestId: string | undefined,
  idempotencyKey: string | undefined,
): Promise<void> {
  try {
    await db.insert(auditLog).values({
      ...auditMetadata(op, actor, input, requestId, idempotencyKey),
      outcome: outcome.ok ? "ok" : "error",
      statusCode: outcome.status,
      errorCode: outcome.ok ? null : outcome.code,
      detail: auditDetail(op, input) ?? null,
    });
  } catch {}
}

async function finalizeAudit(
  deps: RunDeps,
  op: Operation,
  id: string,
  result:
    | { outcome: "ok"; statusCode: number }
    | {
        outcome: "error";
        statusCode: number;
        errorCode: string;
      },
): Promise<void> {
  try {
    const [updated] = await deps.db
      .update(auditLog)
      .set(result)
      .where(
        and(
          eq(auditLog.id, id),
          deps.actor.orgId ? eq(auditLog.orgId, deps.actor.orgId) : isNull(auditLog.orgId),
          eq(auditLog.outcome, "pending"),
        ),
      )
      .returning({ id: auditLog.id });
    if (updated) return;
  } catch {}
  deps.log.error(
    { auditId: id, operationId: op.id, orgId: deps.actor.orgId },
    "audit finalization failed",
  );
}

async function touchKey(db: Db, keyId: string | null): Promise<void> {
  if (!keyId) return;
  const cutoff = new Date(Date.now() - LAST_USED_RESOLUTION_MS);
  try {
    await db
      .update(apiKeys)
      .set({ lastUsedAt: new Date() })
      .where(
        and(eq(apiKeys.id, keyId), or(isNull(apiKeys.lastUsedAt), lt(apiKeys.lastUsedAt, cutoff))),
      );
  } catch {}
}

function validationSubject(op: Operation, input: unknown): unknown {
  const shape = (op.http?.body as { shape?: Record<string, unknown> } | undefined)?.shape;
  if (!shape || input === null || typeof input !== "object") return input;
  const record = input as Record<string, unknown>;
  return Object.fromEntries(Object.entries(record).filter(([key]) => key in shape));
}

const NOT_IDEMPOTENT_BECAUSE: Record<NotIdempotent, string> = {
  credential: "it handles a credential, which is never stored",
  "secret-response": "its response holds a secret that is kept nowhere else",
  "creates-nothing": "it creates nothing, so a retry needs no key",
  "row-keys": "it replays each row by its rowKey",
  "instance-wide": "it runs outside any organization",
};

export function unhonoredKeyRefusal(op: Operation): ApiError | undefined {
  if (op.notIdempotent === undefined) return undefined;
  return new ApiError(
    400,
    "idempotency_key_not_accepted",
    `${op.id} does not accept an Idempotency-Key: it is not idempotent (${op.notIdempotent}) because ${NOT_IDEMPOTENT_BECAUSE[op.notIdempotent]}`,
  );
}

export function refuseUnhonoredKey(op: Operation, idempotencyKey: string | undefined): void {
  const refusal = idempotencyKey === undefined ? undefined : unhonoredKeyRefusal(op);
  if (refusal) throw refusal;
}

export async function runOperation(
  op: Operation,
  rawInput: unknown,
  deps: RunDeps,
): Promise<RunResult> {
  refuseUnhonoredKey(op, deps.idempotencyKey);
  const parsed = op.input.safeParse(rawInput);
  if (!parsed.success) {
    throw new ApiError(422, "validation_error", `invalid input for ${op.id}`, parsed.error.issues);
  }
  const input = parsed.data;
  const extra = op.validate?.safeParse(validationSubject(op, input));
  if (extra && !extra.success) {
    throw new ApiError(422, "validation_error", `invalid input for ${op.id}`, extra.error.issues);
  }
  const startedAt = performance.now();
  const span = startSpan(`operation.${op.id}`, { surface: deps.actor.surface, risk: op.risk });
  const intent: { id?: string } = {};
  try {
    const result = await runAttempt(op, input, deps, intent);
    if (deps.dryRun && op.risk === "read" && op.bridge && op.output) {
      const parsed = op.output.safeParse(result.body);
      if (!parsed.success)
        throw new ApiError(503, "unavailable", op.bridge?.unavailable ?? "Service unavailable");
      result.body = parsed.data;
    }
    span.setAttributes({ outcome: "ok" });
    recordOperationInvoked(op, deps, startedAt, "ok");
    return result;
  } catch (err) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    span.setAttributes({ outcome: "error" });
    recordOperationInvoked(op, deps, startedAt, "error");
    if (intent.id) {
      if (err instanceof OperationNotAppliedError) {
        await finalizeAudit(deps, op, intent.id, {
          outcome: "error",
          statusCode: err.status,
          errorCode: err.code,
        });
      }
    } else {
      await writeAudit(
        deps.db,
        op,
        deps.actor,
        input,
        err instanceof ApiError
          ? { ok: false, status: err.status, code: err.code }
          : { ok: false, status: 500, code: "internal_error" },
        deps.requestId,
        deps.idempotencyKey,
      );
    }
    throw err;
  } finally {
    span.end();
  }
}

function recordOperationInvoked(
  op: OpMeta,
  deps: RunDeps,
  startedAt: number,
  outcome: "ok" | "error",
): void {
  recordUsage("tangerine.operation.invoked", {
    operation: op.id,
    surface: deps.actor.surface,
    risk: op.risk,
    outcome,
    duration_ms: Math.min(Math.round(performance.now() - startedAt), 600_000),
  });
}

async function runAttempt(
  op: Operation,
  input: unknown,
  deps: RunDeps,
  intent: { id?: string },
): Promise<RunResult> {
  assertAllowed(op, deps.actor);
  await touchKey(deps.db, deps.actor.keyId);

  const ctx: OperationContext<Db> = {
    workOrderTransitions: [],
    db: deps.db,
    root: deps.db,
    services: deps.services,
    config: deps.config,
    log: deps.log,
    actor: deps.actor,
    requestId: deps.requestId,
    idempotencyKey: deps.idempotencyKey,
    dryRun: deps.dryRun ?? false,
    callReviewTransition: {},
    residentImportTransitions: [],
  };
  await enforcePropertyScope(ctx, op, input);

  if (deps.dryRun) {
    if (deps.actor.propertyIds !== null && op.transactional) {
      return deps.db.transaction(async (tx) => {
        const scoped = { ...ctx, db: tx };
        await enforcePropertyScope(scoped, op, input);
        if (op.risk === "read")
          return { status: 200, body: await op.run(scoped, input), replay: false };
        if (!op.plan)
          throw new ApiError(400, "dry_run_unsupported", `${op.id} does not describe a dry run`);
        const plan = await op.plan(scoped, input);
        return { status: 200, body: { dryRun: true, operation: op.id, plan }, replay: false };
      });
    }
    if (op.risk === "read") {
      const body = await op.run(ctx, input);
      return { status: 200, body, replay: false };
    }
    if (!op.plan) {
      throw new ApiError(400, "dry_run_unsupported", `${op.id} does not describe a dry run`);
    }
    const plan = await op.plan(ctx, input);
    return { status: 200, body: { dryRun: true, operation: op.id, plan }, replay: false };
  }

  if (op.risk === "read") {
    const body =
      deps.actor.propertyIds === null || !op.transactional
        ? await op.run(ctx, input)
        : await deps.db.transaction(async (tx) => {
            const scoped = { ...ctx, db: tx };
            await enforcePropertyScope(scoped, op, input);
            return op.run(scoped, input);
          });
    const parsedBody = op.bridge && op.output ? op.output.safeParse(body) : null;
    if (parsedBody && !parsedBody.success)
      throw new ApiError(503, "unavailable", op.bridge?.unavailable ?? "Service unavailable");
    await writeAudit(
      deps.db,
      op,
      deps.actor,
      input,
      { ok: true, status: 200 },
      deps.requestId,
      deps.idempotencyKey,
    );
    return { status: 200, body: parsedBody?.success ? parsedBody.data : body, replay: false };
  }

  const successStatus = op.http?.status ?? 200;
  const hash = requestHash(op, input);
  const metadata = auditMetadata(op, deps.actor, input, deps.requestId, deps.idempotencyKey);

  if (!op.transactional) {
    if (!deps.actor.orgId && !op.instanceWide) {
      throw new ApiError(
        400,
        "organization_required",
        "Select an organization before running this operation",
      );
    }
    const key = op.idempotent && !op.externalIdempotency ? deps.idempotencyKey : undefined;
    if (key) {
      const existing = await deps.db.query.idempotencyKeys.findFirst({
        where: and(
          eq(idempotencyKeys.orgId, deps.actor.orgId),
          eq(idempotencyKeys.key, key),
          gt(idempotencyKeys.expiresAt, new Date()),
        ),
      });
      if (existing) {
        if (deps.actor.propertyIds !== null) {
          throw new ApiError(
            409,
            "idempotency_scope_unavailable",
            "Cannot replay a request with a property-scoped key",
          );
        }
        if (existing.requestHash !== hash || existing.operationId !== op.id) {
          throw new ApiError(
            422,
            "idempotency_key_reused",
            "this idempotency key was used for a different request",
          );
        }
        return { status: existing.statusCode, body: JSON.parse(existing.response), replay: true };
      }
    }
    try {
      const [row] = await deps.db
        .insert(auditLog)
        .values({ ...metadata, outcome: "pending" })
        .returning({ id: auditLog.id });
      if (!row) throw new Error("audit insert returned no row");
      intent.id = row.id;
    } catch {
      deps.log.error({ operationId: op.id, orgId: deps.actor.orgId }, "audit intent write failed");
      throw new ApiError(
        503,
        "audit_unavailable",
        "Could not record the operation before execution",
      );
    }
    const body = await op.run(ctx, input);
    const parsedBody = op.bridge && op.output ? op.output.safeParse(body) : null;
    if (parsedBody && !parsedBody.success)
      throw new ApiError(503, "unavailable", op.bridge?.unavailable ?? "Service unavailable");
    const output: unknown = parsedBody?.success ? parsedBody.data : body;
    await finalizeAudit(deps, op, intent.id, { outcome: "ok", statusCode: successStatus });
    if (key) {
      try {
        await pruneExpired(deps.db, deps.actor.orgId);
        await deps.db.insert(idempotencyKeys).values({
          orgId: deps.actor.orgId,
          key,
          operationId: op.id,
          keyId: deps.actor.keyId,
          requestHash: hash,
          statusCode: successStatus,
          response: JSON.stringify(output ?? null),
          expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
        });
      } catch {
        deps.log.error(
          { auditId: intent.id, operationId: op.id, orgId: deps.actor.orgId },
          "operation replay cache write failed",
        );
      }
    }
    return {
      status: successStatus,
      body: output,
      replay: false,
    };
  }

  const result = await deps.db.transaction(async (tx) => {
    const scoped = { ...ctx, db: tx };
    await enforcePropertyScope(scoped, op, input);
    if (op.idempotent && !op.externalIdempotency && deps.idempotencyKey) {
      const existing = await tx.query.idempotencyKeys.findFirst({
        where: and(
          eq(idempotencyKeys.orgId, deps.actor.orgId),
          eq(idempotencyKeys.key, deps.idempotencyKey),
          gt(idempotencyKeys.expiresAt, new Date()),
        ),
      });
      if (existing) {
        if (deps.actor.propertyIds !== null && existing.keyId !== deps.actor.keyId) {
          throw new ApiError(
            409,
            "idempotency_scope_unavailable",
            "Cannot replay a request with a property-scoped key",
          );
        }
        if (existing.requestHash !== hash || existing.operationId !== op.id) {
          throw new ApiError(
            422,
            "idempotency_key_reused",
            "this idempotency key was used for a different request",
          );
        }
        const body = JSON.parse(existing.response) as unknown;
        await enforceScopedReplay(scoped, op.id, input, body);
        return {
          status: existing.statusCode,
          body,
          replay: true,
        };
      }
    }

    const body = await op.run(scoped, input);

    const deleted = DELETED_RECORD_REPLIES[op.id];
    if (deleted) {
      const id = (input as Record<string, unknown>)[deleted.input];
      if (typeof id === "string")
        await redactStoredResponses(tx, deps.actor.orgId, [id], deleted.replies);
    }

    if (op.idempotent && deps.idempotencyKey) {
      await pruneExpired(tx, deps.actor.orgId);
      await tx.insert(idempotencyKeys).values({
        orgId: deps.actor.orgId,
        key: deps.idempotencyKey,
        operationId: op.id,
        keyId: deps.actor.keyId,
        requestHash: hash,
        statusCode: successStatus,
        response: JSON.stringify(body ?? null),
        expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
      });
    }

    await tx.insert(auditLog).values({
      ...metadata,
      outcome: "ok",
      statusCode: successStatus,
      detail: auditDetail(op, input) ?? null,
    });

    for (const item of ctx.residentImportTransitions) {
      runAfterCommit(() =>
        deps.log.info(
          {
            machine: "resident-import",
            ...item,
            actor: deps.actor.keyId ?? "operator",
            orgId: deps.actor.orgId,
          },
          "resident import transitioned",
        ),
      );
    }
    return { status: successStatus, body, replay: false };
  });
  for (const item of ctx.workOrderTransitions)
    deps.log.info(
      { machine: "work-order", orgId: deps.actor.orgId, ...item },
      "lifecycle transition",
    );
  if (ctx.callReviewTransition.current) {
    deps.log.info(
      {
        machine: "call-review",
        ...ctx.callReviewTransition.current,
        actor: deps.actor.keyId ?? "operator",
        orgId: deps.actor.orgId,
      },
      "call review transitioned",
    );
  }
  return op.afterCommit ? { ...result, body: await op.afterCommit(ctx, result.body) } : result;
}

async function pruneExpired(db: StorageDb, orgId: string): Promise<void> {
  await db
    .delete(idempotencyKeys)
    .where(and(eq(idempotencyKeys.orgId, orgId), lt(idempotencyKeys.expiresAt, new Date())));
}
