import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { apiKeys, auditLog, serviceIssuances } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import type { Env } from "../../src/http/app.js";
import { hashApiKey } from "../../src/http/auth.js";
import { errorHandler } from "../../src/http/errors.js";
import { managedApiKeyRoutes } from "../../src/http/managed-api-keys.js";
import { createMetrics } from "../../src/metrics.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const secret = randomBytes(32);
const log = pino({ level: "silent" });
const deps = {
  db,
  log,
  metrics: createMetrics(),
  pmsRegistry: new Map(),
  config: loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: "http://localhost:3000",
    ANTHROPIC_API_KEY: "test",
    TWILIO_ACCOUNT_SID: "ACtest",
    TWILIO_AUTH_TOKEN: "test",
    MANAGED_WRITE_ASSERTION_SECRET: secret.toString("base64url"),
  }),
} as unknown as Deps;
const app = new Hono<Env>();
app.onError(errorHandler(log));
app.route("/v1", managedApiKeyRoutes(deps));

beforeEach(() => truncateAll(db));
afterAll(() => sqlite.close());

async function managedOrg() {
  const org = await seedOrg(db, { phoneNumber: null });
  const [key] = await db
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.keyHash, hashApiKey(org.apiKey)));
  if (!key) throw new Error("missing key");
  await db.insert(serviceIssuances).values({
    operationId: randomUUID(),
    orgId: org.orgId,
    generation: 1,
    scopes: '["read","write"]',
    keyId: key.id,
    keyHash: key.keyHash,
    receiptDir: "/data/receipts",
    cleaned: 1,
  });
  await db
    .update(apiKeys)
    .set({ scopes: ["read", "write"] })
    .where(eq(apiKeys.id, key.id));
  return org;
}

function assertion(
  orgId: string,
  method: string,
  path: string,
  body = "",
  idempotencyKey: string | null = null,
) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iat: now,
      exp: now + 55,
      jti: randomBytes(16).toString("base64url"),
      tenantId: "tenant",
      orgId,
      userId: "user",
      method,
      path,
      bodySha256: createHash("sha256").update(body).digest("hex"),
      idempotencyKey,
    }),
  ).toString("base64url");
  return `v1.${payload}.${createHmac("sha256", secret).update(`v1.${payload}`).digest("base64url")}`;
}

describe("managed API keys", () => {
  it("refuses an Idempotency-Key on key creation and revocation, which store nothing", async () => {
    const org = await managedOrg();
    const body = JSON.stringify({ name: "keyed", scopes: ["read"] });
    const revokePath = `/v1/api-keys/${randomUUID()}`;
    for (const [method, path, sent, operation] of [
      ["POST", "/v1/api-keys", body, "apikey.create"],
      ["POST", "/v1/api-keys", "{not json", "apikey.create"],
      ["DELETE", revokePath, "", "apikey.revoke"],
    ] as const) {
      const reply = await app.request(path, {
        method,
        headers: {
          authorization: `Bearer ${org.apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "retry",
          "x-tangerine-write-assertion": assertion(org.orgId, method, path, sent, "retry"),
        },
        ...(sent ? { body: sent } : {}),
      });
      expect(reply.status).toBe(400);
      expect(await reply.json()).toEqual({
        error: {
          code: "idempotency_key_not_accepted",
          message: expect.stringMatching(
            new RegExp(
              `^${operation.replace(".", "\\.")} does not accept an Idempotency-Key: it is not idempotent \\(credential\\)`,
            ),
          ),
        },
      });
    }
    expect(await db.query.apiKeys.findFirst({ where: eq(apiKeys.name, "keyed") })).toBeUndefined();
  });

  it("rolls back a managed key creation when its success audit fails", async () => {
    const org = await managedOrg();
    const path = "/v1/api-keys";
    const body = JSON.stringify({ name: "audit-rollback", scopes: ["read"] });
    sqlite.exec(
      "CREATE TRIGGER reject_managed_key_audit BEFORE INSERT ON audit_log WHEN new.operation_id = 'apikey.create' AND new.outcome = 'ok' BEGIN SELECT RAISE(ABORT, 'test audit failure'); END",
    );
    try {
      const reply = await app.request(path, {
        method: "POST",
        headers: {
          authorization: `Bearer ${org.apiKey}`,
          "content-type": "application/json",
          "x-tangerine-write-assertion": assertion(org.orgId, "POST", path, body),
        },
        body,
      });
      expect(reply.status).toBe(500);
      expect(
        await db.query.apiKeys.findFirst({ where: eq(apiKeys.name, "audit-rollback") }),
      ).toBeUndefined();
    } finally {
      sqlite.exec("DROP TRIGGER reject_managed_key_audit");
    }
  });

  it("creates, lists and revokes scoped keys without returning hashes or secrets in the list", async () => {
    const org = await managedOrg();
    const path = "/v1/api-keys";
    const body = JSON.stringify({
      name: "console",
      scopes: ["read", "admin"],
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    const headers = {
      authorization: `Bearer ${org.apiKey}`,
      "content-type": "application/json",
      "x-tangerine-write-assertion": assertion(org.orgId, "POST", path, body),
    };
    const created = await app.request(path, { method: "POST", headers, body });
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    const minted = (await created.json()) as { apiKey: string; apiKeyId: string; scopes: string[] };
    expect(minted.apiKey).toMatch(/^tg_live_/);
    expect(minted.scopes).toEqual(["read", "admin"]);
    expect((await app.request(path, { method: "POST", headers, body })).status).toBe(401);
    const listed = await app.request(path, { headers: { authorization: `Bearer ${org.apiKey}` } });
    const text = await listed.text();
    expect(text).not.toContain(minted.apiKey);
    expect(text).not.toContain("keyHash");
    expect(JSON.parse(text).items).toContainEqual(
      expect.objectContaining({ id: minted.apiKeyId, expiresAt: "2099-01-01T00:00:00.000Z" }),
    );
    const [serviceKey] = await db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.keyHash, hashApiKey(org.apiKey)));
    if (!serviceKey) throw new Error("missing service key");
    expect(JSON.parse(text).items).not.toContainEqual(
      expect.objectContaining({ id: serviceKey.id }),
    );
    const servicePath = `${path}/${serviceKey.id}`;
    expect(
      (
        await app.request(servicePath, {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${org.apiKey}`,
            "x-tangerine-write-assertion": assertion(org.orgId, "DELETE", servicePath),
          },
        })
      ).status,
    ).toBe(403);
    const revokePath = `${path}/${minted.apiKeyId}`;
    const revoked = await app.request(revokePath, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${org.apiKey}`,
        "x-tangerine-write-assertion": assertion(org.orgId, "DELETE", revokePath),
      },
    });
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ apiKeyId: minted.apiKeyId, revoked: true });
    const afterRevoke = (await (
      await app.request(path, { headers: { authorization: `Bearer ${org.apiKey}` } })
    ).json()) as { items: unknown[] };
    expect(afterRevoke.items).not.toContainEqual(expect.objectContaining({ id: minted.apiKeyId }));
  });

  it("rejects public keys, unsigned or tampered writes, and cross-organization revocation", async () => {
    const org = await managedOrg();
    const other = await seedOrg(db, { phoneNumber: null });
    const path = "/v1/api-keys";
    const body = JSON.stringify({ name: "key" });
    expect(
      (await app.request(path, { headers: { authorization: `Bearer ${other.apiKey}` } })).status,
    ).toBe(401);
    expect(
      (
        await app.request(path, {
          method: "POST",
          headers: { authorization: `Bearer ${org.apiKey}` },
          body,
        })
      ).status,
    ).toBe(401);
    const rejected = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.operationId, "apikey.create"));
    expect(rejected.some((row) => row.outcome === "error" && row.statusCode === 401)).toBe(true);
    const invalidPath = `${path}/not-a-uuid`;
    expect(
      (
        await app.request(invalidPath, {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${org.apiKey}`,
            "x-tangerine-write-assertion": assertion(org.orgId, "DELETE", invalidPath),
          },
        })
      ).status,
    ).toBe(422);
    const invalidRevoke = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.operationId, "apikey.revoke"));
    expect(invalidRevoke.some((row) => row.outcome === "error" && row.statusCode === 422)).toBe(
      true,
    );
    const invalidBody = JSON.stringify({ name: "invalid", scopes: ["superuser"] });
    const invalid = await app.request(path, {
      method: "POST",
      body: invalidBody,
      headers: {
        authorization: `Bearer ${org.apiKey}`,
        "x-tangerine-write-assertion": assertion(org.orgId, "POST", path, invalidBody),
      },
    });
    expect(invalid.status).toBe(422);
    expect(
      ((await invalid.json()) as { error: { code: string; message: string } }).error,
    ).toMatchObject({
      code: "validation_error",
      message: "invalid request body",
    });
    expect(
      (
        await app.request(path, {
          method: "POST",
          headers: {
            authorization: `Bearer ${org.apiKey}`,
            "x-tangerine-write-assertion": assertion(org.orgId, "POST", path, "different"),
          },
          body,
        })
      ).status,
    ).toBe(401);
    const [otherKey] = await db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.keyHash, hashApiKey(other.apiKey)));
    if (!otherKey) throw new Error("missing other key");
    const target = `${path}/${otherKey.id}`;
    expect(
      (
        await app.request(target, {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${org.apiKey}`,
            "x-tangerine-write-assertion": assertion(org.orgId, "DELETE", target),
          },
        })
      ).status,
    ).toBe(409);
  });
});
