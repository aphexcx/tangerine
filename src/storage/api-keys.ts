import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { type ApiKey, type ApiScope, apiKeys } from "../db/schema.js";
import { generateApiKey } from "../http/auth.js";
import { conflict } from "../http/errors.js";
import type { StorageDb } from "./types.js";

export async function listApiKeys(db: StorageDb, orgId: string): Promise<ApiKey[]> {
  return db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.orgId, orgId), isNull(apiKeys.revokedAt)))
    .orderBy(desc(apiKeys.createdAt));
}

export type NewApiKeyOptions = {
  scopes?: ApiScope[] | undefined;
  propertyIds?: string[] | null | undefined;
  expiresAt?: Date | null | undefined;
};

export async function createApiKey(
  db: StorageDb,
  orgId: string,
  name: string,
  options: NewApiKeyOptions = {},
): Promise<{ row: ApiKey; key: string }> {
  const key = generateApiKey();
  const [row] = await db
    .insert(apiKeys)
    .values({
      orgId,
      name,
      prefix: key.prefix,
      keyHash: key.keyHash,
      ...(options.scopes ? { scopes: options.scopes } : {}),
      ...(options.propertyIds === undefined ? {} : { propertyIds: options.propertyIds }),
      ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
    })
    .returning();
  if (!row) throw new Error("insert returned no row");
  return { row, key: key.key };
}

export async function revokeApiKey(db: StorageDb, orgId: string, id: string): Promise<ApiKey> {
  const [row] = await db
    .update(apiKeys)
    .set({ revokedAt: sql`coalesce(${apiKeys.revokedAt}, ${Date.now()})` })
    .where(and(eq(apiKeys.id, id), eq(apiKeys.orgId, orgId)))
    .returning();
  if (!row) throw conflict("api key not found in this organization");
  return row;
}
