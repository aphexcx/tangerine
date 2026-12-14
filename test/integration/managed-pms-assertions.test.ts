import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import {
  apiKeys,
  auditLog,
  pmsConnections,
  pmsCredentials,
  serviceIssuances,
} from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { hashApiKey } from "../../src/http/auth.js";
import { openCredential, parseCredentialKeys } from "../../src/integrations/pms/credentials.js";
import type { PmsConnector } from "../../src/integrations/pms/types.js";
import { createMetrics } from "../../src/metrics.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const signingKey = randomBytes(32);
const sealingKeys = `a:${randomBytes(32).toString("base64")}`;
const secret = "synthetic-pms-secret-original";
const rotatedSecret = "synthetic-pms-secret-rotated";
const verify = vi.fn<(credential: { secret: string }) => Promise<void>>();
const connector: PmsConnector<{ secret: string }> = {
  kind: "fakepms",
  mappingVersion: 1,
  capabilities: { mirror: {}, write: {} },
  parseCredential(input) {
    const value = input as { secret?: unknown };
    if (typeof value?.secret !== "string") throw new Error("invalid credential");
    return { secret: value.secret };
  },
  credentialHint: () => "fake",
  parseAccountRef: (input) => input,
  verify: (ctx) => verify(ctx.credential),
  pull: async function* () {},
};
const app = createApp(
  {
    db,
    config: loadConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: "http://localhost:3000",
      ANTHROPIC_API_KEY: "test-key",
      TWILIO_ACCOUNT_SID: "ACtest",
      TWILIO_AUTH_TOKEN: "test-token",
      PMS_CREDENTIAL_KEYS: sealingKeys,
      MANAGED_WRITE_ASSERTION_SECRET: signingKey.toString("base64url"),
    }),
    log: pino({ level: "silent" }),
    metrics: createMetrics(),
    pmsRegistry: new Map([[connector.kind, connector]]),
  } as unknown as Deps,
  "managed-private",
);

let org: Awaited<ReturnType<typeof seedOrg>>;
const createBody = { kind: "fakepms", accountRef: "maple", credentials: { secret } };

function signed(method: string, path: string, body: string, orgId = org.orgId) {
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
      idempotencyKey: null,
    }),
  ).toString("base64url");
  return `v1.${payload}.${createHmac("sha256", signingKey).update(`v1.${payload}`).digest("base64url")}`;
}

async function request(
  method: string,
  path: string,
  body = "",
  token = signed(method, path, body),
) {
  const response = await app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${org.apiKey}`,
      "content-type": "application/json",
      "x-tangerine-write-assertion": token,
    },
    ...(body ? { body } : {}),
  });
  const text = await response.text();
  return { status: response.status, text, json: text ? JSON.parse(text) : null };
}

beforeEach(async () => {
  await truncateAll(db);
  org = await seedOrg(db);
  const [key] = await db
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.keyHash, hashApiKey(org.apiKey)));
  if (!key) throw new Error("missing key");
  await db
    .update(apiKeys)
    .set({ scopes: ["read", "write"] })
    .where(eq(apiKeys.id, key.id));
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
  verify.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => sqlite.close());

describe("managed PMS assertions", () => {
  it("creates, rotates and disconnects without exposing credentials in responses or audit", async () => {
    const created = await request("POST", "/v1/pms/connections", JSON.stringify(createBody));
    expect(created.status).toBe(201);
    expect(created.json.credentialHint).toBeNull();
    const id = created.json.id as string;
    const path = `/v1/pms/connections/${id}`;
    const rotated = await request(
      "POST",
      `${path}/credentials`,
      JSON.stringify({ credentials: { secret: rotatedSecret } }),
    );
    expect(rotated.status).toBe(200);
    expect(rotated.json.credentialHint).toBeNull();
    expect((await request("GET", path)).json.credentialHint).toBeNull();
    expect((await request("GET", "/v1/pms/connections")).json.items[0].credentialHint).toBeNull();
    const [credential] = await db.select().from(pmsCredentials);
    if (!credential) throw new Error("missing credential");
    expect(
      openCredential(
        parseCredentialKeys(sealingKeys),
        { orgId: org.orgId, connectionId: id },
        credential,
      ),
    ).toEqual({ secret: rotatedSecret });
    const current = await request("GET", "/v1/pms/current");
    expect(current.json.connection).toMatchObject({ id, kind: "fakepms", status: "active" });
    const disconnected = await request("DELETE", path);
    expect(disconnected.status).toBe(204);
    expect(await db.select().from(pmsCredentials)).toHaveLength(0);
    expect((await db.select().from(pmsConnections))[0]?.status).toBe("disconnected");
    expect((await request("GET", "/v1/pms/current")).json.connection).toBeNull();
    const exposed = JSON.stringify([
      created.text,
      rotated.text,
      current.text,
      disconnected.text,
      await db.select().from(auditLog),
    ]);
    expect(exposed).not.toContain(secret);
    expect(exposed).not.toContain(rotatedSecret);
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it("rejects wrong organization, tampering, replay and unrelated sync", async () => {
    const path = "/v1/pms/connections";
    const body = JSON.stringify(createBody);
    expect(
      (await request("POST", path, body, signed("POST", path, body, randomUUID()))).status,
    ).toBe(401);
    expect(
      (
        await request(
          "POST",
          path,
          JSON.stringify({ ...createBody, accountRef: "altered" }),
          signed("POST", path, body),
        )
      ).status,
    ).toBe(401);
    expect(verify).not.toHaveBeenCalled();
    const token = signed("POST", path, body);
    const created = await request("POST", path, body, token);
    expect(created.status).toBe(201);
    expect((await request("POST", path, body, token)).status).toBe(401);
    const syncPath = `${path}/${created.json.id}/sync`;
    const sync = await request("POST", syncPath, "{}");
    expect(sync.status).toBe(503);
    expect(sync.json.error.code).toBe("managed_write_unsupported");
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it("does not grant general admin or bypass read-only and property restrictions", async () => {
    const propertyPath = `/v1/properties/${org.propertyId}`;
    expect((await request("DELETE", propertyPath)).status).toBe(403);
    await db
      .update(apiKeys)
      .set({ scopes: ["read"] })
      .where(eq(apiKeys.keyHash, hashApiKey(org.apiKey)));
    expect((await request("POST", "/v1/pms/connections", JSON.stringify(createBody))).status).toBe(
      403,
    );
    await db
      .update(apiKeys)
      .set({ scopes: ["read", "write"], propertyIds: [org.propertyId] })
      .where(eq(apiKeys.keyHash, hashApiKey(org.apiKey)));
    expect((await request("POST", "/v1/pms/connections", JSON.stringify(createBody))).status).toBe(
      403,
    );
    expect(verify).not.toHaveBeenCalled();
  });

  it.each(["expiration", "key revocation"])(
    "rejects %s during vendor verification without persisting",
    async (failure) => {
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      verify.mockImplementation(async () => {
        entered();
        await gate;
      });
      const pending = request("POST", "/v1/pms/connections", JSON.stringify(createBody));
      await started;
      if (failure === "expiration") {
        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
      } else {
        await db
          .update(apiKeys)
          .set({ revokedAt: new Date() })
          .where(eq(apiKeys.keyHash, hashApiKey(org.apiKey)));
      }
      release();
      const result = await pending;
      expect(result.status).toBe(401);
      expect(result.json.error.code).toBe(
        failure === "expiration" ? "managed_assertion_expired" : "managed_key_invalid",
      );
      expect(await db.select().from(pmsConnections)).toHaveLength(0);
      expect(await db.select().from(pmsCredentials)).toHaveLength(0);
      expect(JSON.stringify([result.text, await db.select().from(auditLog)])).not.toContain(secret);
    },
  );

  it.each(["expiration", "key revocation"])(
    "preserves the existing credential when %s occurs during rotation",
    async (failure) => {
      const created = await request("POST", "/v1/pms/connections", JSON.stringify(createBody));
      expect(created.status).toBe(201);
      const id = created.json.id as string;
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      verify.mockImplementation(async () => {
        entered();
        await gate;
      });
      const pending = request(
        "POST",
        `/v1/pms/connections/${id}/credentials`,
        JSON.stringify({ credentials: { secret: rotatedSecret } }),
      );
      await started;
      if (failure === "expiration") {
        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
      } else {
        await db
          .update(apiKeys)
          .set({ revokedAt: new Date() })
          .where(eq(apiKeys.keyHash, hashApiKey(org.apiKey)));
      }
      release();
      const result = await pending;
      expect(result.status).toBe(401);
      expect(result.json.error.code).toBe(
        failure === "expiration" ? "managed_assertion_expired" : "managed_key_invalid",
      );
      const [credential] = await db.select().from(pmsCredentials);
      if (!credential) throw new Error("missing credential");
      expect(
        openCredential(
          parseCredentialKeys(sealingKeys),
          { orgId: org.orgId, connectionId: id },
          credential,
        ),
      ).toEqual({ secret });
      expect(JSON.stringify([result.text, await db.select().from(auditLog)])).not.toContain(
        rotatedSecret,
      );
    },
  );
});
