import { randomBytes } from "node:crypto";
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import type { Db, StorageDb, Tx } from "../../db/client.js";
import {
  type Call,
  calls,
  type WidgetKey,
  type WidgetSession,
  widgetKeys,
  widgetSessions,
} from "../../db/schema.js";
import { generateWidgetKey, hashWidgetSecret, type WidgetBranding } from "./keys.js";

export type CreatedWidgetKey = { key: string; row: WidgetKey };

export async function createWidgetKey(
  db: StorageDb,
  input: {
    orgId: string;
    propertyId: string;
    allowedOrigins: string[];
    branding: WidgetBranding;
  },
): Promise<CreatedWidgetKey> {
  const generated = generateWidgetKey();
  const [row] = await db
    .insert(widgetKeys)
    .values({
      orgId: input.orgId,
      propertyId: input.propertyId,
      prefix: generated.prefix,
      keyHash: generated.keyHash,
      allowedOrigins: input.allowedOrigins,
      branding: input.branding as Record<string, unknown>,
    })
    .returning();
  if (!row) throw new Error("widget key insert returned no row");
  return { key: generated.key, row };
}

export function findWidgetKey(db: Db, plaintext: string): Promise<WidgetKey | null> {
  return db.query.widgetKeys
    .findFirst({ where: eq(widgetKeys.keyHash, hashWidgetSecret(plaintext)) })
    .then((row) => row ?? null);
}

export function listWidgetKeys(db: Db, orgId: string): Promise<WidgetKey[]> {
  return db.query.widgetKeys.findMany({
    where: eq(widgetKeys.orgId, orgId),
    orderBy: desc(widgetKeys.createdAt),
  });
}

export async function updateWidgetKey(
  db: StorageDb,
  input: {
    orgId: string;
    id: string;
    allowedOrigins?: string[];
    branding?: WidgetBranding;
    active?: boolean;
  },
): Promise<WidgetKey | null> {
  const [row] = await db
    .update(widgetKeys)
    .set({
      ...(input.allowedOrigins !== undefined ? { allowedOrigins: input.allowedOrigins } : {}),
      ...(input.branding !== undefined
        ? { branding: input.branding as Record<string, unknown> }
        : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
    })
    .where(and(eq(widgetKeys.id, input.id), eq(widgetKeys.orgId, input.orgId)))
    .returning();
  return row ?? null;
}

export async function revokeWidgetKey(
  tx: Tx,
  orgId: string,
  id: string,
): Promise<WidgetKey | null> {
  const now = new Date();
  const [row] = await tx
    .update(widgetKeys)
    .set({ active: false, revokedAt: now })
    .where(and(eq(widgetKeys.id, id), eq(widgetKeys.orgId, orgId)))
    .returning();
  if (!row) return null;
  await tx
    .update(widgetSessions)
    .set({ revokedAt: now })
    .where(and(eq(widgetSessions.keyId, id), isNull(widgetSessions.revokedAt)));
  return row;
}

export async function createWidgetSession(
  db: Db,
  input: { callId: string; keyId: string; origin: string; ttlMs: number },
): Promise<{ token: string; row: WidgetSession }> {
  const token = randomBytes(32).toString("base64url");
  const [row] = await db
    .insert(widgetSessions)
    .values({
      callId: input.callId,
      keyId: input.keyId,
      tokenHash: hashWidgetSecret(token),
      origin: input.origin,
      expiresAt: new Date(Date.now() + input.ttlMs),
    })
    .returning();
  if (!row) throw new Error("widget session insert returned no row");
  return { token, row };
}

export type WidgetSessionContext = WidgetSession & { call: Call; key: WidgetKey };

export async function findWidgetSession(
  db: Db,
  token: string,
): Promise<WidgetSessionContext | null> {
  const row = await db.query.widgetSessions.findFirst({
    where: eq(widgetSessions.tokenHash, hashWidgetSecret(token)),
    with: { call: true, key: true },
  });
  return (row as WidgetSessionContext | undefined) ?? null;
}

export async function widgetSessionAuthorization(
  db: Db,
  id: string,
): Promise<"active" | "completed" | "unauthorized"> {
  const rows = await db
    .select({ expiresAt: widgetSessions.expiresAt, status: calls.status })
    .from(widgetSessions)
    .innerJoin(widgetKeys, eq(widgetSessions.keyId, widgetKeys.id))
    .innerJoin(calls, eq(widgetSessions.callId, calls.id))
    .where(
      and(
        eq(widgetSessions.id, id),
        isNull(widgetSessions.revokedAt),
        gt(widgetSessions.expiresAt, new Date()),
        eq(widgetKeys.active, true),
        isNull(widgetKeys.revokedAt),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row || row.expiresAt.getTime() <= Date.now()) return "unauthorized";
  if (row.status === "in_progress") return "active";
  return row.status === "completed" ? "completed" : "unauthorized";
}

export async function touchWidgetSession(db: Db, id: string): Promise<void> {
  await db.update(widgetSessions).set({ lastSeenAt: new Date() }).where(eq(widgetSessions.id, id));
}
