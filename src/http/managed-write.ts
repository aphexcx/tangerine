import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, timingSafeEqual } from "node:crypto";
import { performance } from "node:perf_hooks";
import { sql } from "drizzle-orm";
import type { Context } from "hono";
import { z } from "zod";
import type { Deps } from "../deps.js";
import type { Operation } from "../operations/types.js";
import type { Env } from "./app.js";
import { ApiError, unauthorized } from "./errors.js";

const claimsSchema = z
  .object({
    iat: z.number().int().nonnegative(),
    exp: z.number().int().nonnegative(),
    jti: z.string().regex(/^[A-Za-z0-9_-]{22,128}$/),
    tenantId: z.string().min(1).max(256),
    orgId: z.string().min(1).max(256),
    userId: z.string().min(1).max(256),
    method: z.string(),
    path: z.string(),
    bodySha256: z.string().regex(/^[a-f0-9]{64}$/),
    idempotencyKey: z.string().nullable(),
  })
  .strict();

type Deadline = {
  expiresAt: number;
  monotonicExpiresAt: number;
  keyId?: string;
  orgId?: string;
  keyMonotonicExpiresAt?: number | undefined;
};
const deadlineContext = new AsyncLocalStorage<Deadline>();

export const managedPmsWrites: ReadonlySet<string> = new Set([
  "pms.connect",
  "pms.rotate",
  "pms.disconnect",
]);
export const managedConsoleDeletes: ReadonlySet<string> = new Set([
  "resident.delete",
  "document.delete",
  "lead.delete",
]);
export const managedPmsNontransactionalWrites: ReadonlySet<string> = new Set([
  "pms.connect",
  "pms.rotate",
]);

export function withManagedWriteDeadline<T>(deadline: Deadline | undefined, fn: () => T): T {
  return deadline ? deadlineContext.run(deadline, fn) : fn();
}

export function checkManagedWriteDeadline(): void {
  const deadline = deadlineContext.getStore();
  if (
    deadline &&
    (Date.now() >= deadline.expiresAt || performance.now() >= deadline.monotonicExpiresAt)
  ) {
    throw new ApiError(401, "managed_assertion_expired", "managed write assertion expired");
  }
}

export function managedWriteIdentity(): Deadline | undefined {
  return deadlineContext.getStore();
}

export async function managedWrite(c: Context<Env>, deps: Deps, op: Operation): Promise<Deadline> {
  if (!op.transactional && !managedPmsNontransactionalWrites.has(op.id)) {
    throw new ApiError(
      503,
      "managed_write_unsupported",
      "this managed write cannot be safely bounded",
    );
  }
  const secret = deps.config.MANAGED_WRITE_ASSERTION_SECRET;
  if (!/^[A-Za-z0-9_-]{43,}$/.test(secret)) throw unauthorized("invalid managed write assertion");
  const key = Buffer.from(secret, "base64url");
  if (key.length < 32 || key.toString("base64url") !== secret)
    throw unauthorized("invalid managed write assertion");
  const token = c.req.header("x-tangerine-write-assertion") ?? "";
  const parts = token.split(".");
  if (
    parts.length !== 3 ||
    parts[0] !== "v1" ||
    !/^[A-Za-z0-9_-]+$/.test(parts[1] ?? "") ||
    !/^[A-Za-z0-9_-]+$/.test(parts[2] ?? "")
  ) {
    throw unauthorized("invalid managed write assertion");
  }
  const payload = parts[1] ?? "";
  const signature = parts[2] ?? "";
  const mac = Buffer.from(signature, "base64url");
  const expected = createHmac("sha256", key).update(`v1.${payload}`).digest();
  if (
    mac.length !== expected.length ||
    mac.toString("base64url") !== signature ||
    !timingSafeEqual(mac, expected)
  )
    throw unauthorized("invalid managed write assertion");
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    throw unauthorized("invalid managed write assertion");
  }
  const result = claimsSchema.safeParse(raw);
  if (!result.success) throw unauthorized("invalid managed write assertion");
  const claims = result.data;
  const now = Date.now();
  const url = new URL(c.req.url);
  const bodyHash = c.get("managedBodyHash");
  if (
    claims.iat > Math.floor(now / 1000) + 5 ||
    claims.exp <= Math.floor(now / 1000) ||
    claims.exp <= claims.iat ||
    claims.exp - claims.iat > 55 ||
    claims.orgId !== c.get("orgId") ||
    claims.method !== c.req.method ||
    claims.path !== `${url.pathname}${url.search}` ||
    claims.bodySha256 !== bodyHash ||
    claims.idempotencyKey !== (c.req.header("idempotency-key") ?? null)
  )
    throw unauthorized("invalid managed write assertion");
  const deadline = {
    expiresAt: claims.exp * 1000,
    monotonicExpiresAt: performance.now() + Math.max(0, claims.exp * 1000 - Date.now()),
    keyId: c.get("apiKeyId"),
    orgId: c.get("orgId"),
    keyMonotonicExpiresAt: c.get("keyMonotonicExpiresAt"),
  };
  await deps.db.transaction(async (tx) => {
    await tx.run(sql`delete from managed_write_nonces where expires_at <= ${now}`);
    const inserted = await tx.values(
      sql`insert into managed_write_nonces (jti, expires_at) values (${claims.jti}, ${claims.exp * 1000}) on conflict do nothing returning jti`,
    );
    if (inserted.length !== 1) throw unauthorized("invalid managed write assertion");
  });
  if (Date.now() >= deadline.expiresAt || performance.now() >= deadline.monotonicExpiresAt)
    throw unauthorized("invalid managed write assertion");
  return deadline;
}
