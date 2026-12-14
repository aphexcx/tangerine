import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import type { Db } from "../db/client.js";
import { type ApiScope, apiKeys, serviceIssuances } from "../db/schema.js";
import { unauthorized } from "./errors.js";

export const API_KEY_PREFIX = "tg_live_";

export const LEGACY_API_KEY_PREFIXES = ["ml_live_"] as const;

const ACCEPTED_API_KEY_PREFIXES = [API_KEY_PREFIX, ...LEGACY_API_KEY_PREFIXES];

export type AuthEnv = {
  Variables: {
    orgId: string;
    apiKeyId: string;
    scopes: ApiScope[];
    propertyIds: string[] | null;
    keyMonotonicExpiresAt: number | undefined;
    requestId: string;
  };
};

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function generateApiKey(): { key: string; prefix: string; keyHash: string } {
  const key = `${API_KEY_PREFIX}${randomBytes(24).toString("base64url")}`;
  return { key, prefix: key.slice(0, 12), keyHash: hashApiKey(key) };
}

function parseBearer(header: string | undefined): string | null {
  if (!header) return null;
  const [scheme, token, ...rest] = header.trim().split(/\s+/);
  if (!scheme || !token || rest.length > 0 || scheme.toLowerCase() !== "bearer") return null;
  return token;
}

export function apiKeyAuth(
  db: Db,
  listener: "public" | "managed-private" = "public",
): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const token = parseBearer(c.req.header("authorization"));
    if (!token || !ACCEPTED_API_KEY_PREFIXES.some((prefix) => token.startsWith(prefix))) {
      throw unauthorized();
    }
    const keyHash = hashApiKey(token);
    const row = await db.query.apiKeys.findFirst({
      where: and(eq(apiKeys.keyHash, keyHash), isNull(apiKeys.revokedAt)),
      columns: {
        id: true,
        orgId: true,
        keyHash: true,
        scopes: true,
        propertyIds: true,
        expiresAt: true,
      },
    });
    if (!row || !timingSafeEqual(Buffer.from(row.keyHash), Buffer.from(keyHash))) {
      throw unauthorized();
    }
    if (row.expiresAt && row.expiresAt.getTime() <= Date.now())
      throw unauthorized("API key expired");
    const keyMonotonicExpiresAt = row.expiresAt
      ? performance.now() + Math.max(0, row.expiresAt.getTime() - Date.now())
      : undefined;
    const managed = await db
      .select({ keyId: serviceIssuances.keyId })
      .from(serviceIssuances)
      .where(eq(serviceIssuances.keyId, row.id))
      .limit(1);
    if (managed.length > 0 !== (listener === "managed-private")) throw unauthorized();
    c.set("orgId", row.orgId);
    c.set("apiKeyId", row.id);
    c.set("scopes", row.scopes);
    c.set("propertyIds", row.propertyIds ?? null);
    c.set("keyMonotonicExpiresAt", keyMonotonicExpiresAt);
    await next();
  };
}
