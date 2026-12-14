import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { apiKeys, serviceIssuances } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { hashApiKey } from "../../src/http/auth.js";
import { createMetrics } from "../../src/metrics.js";
import { seedOrg, testDb } from "./db.js";

const target = vi.hoisted(() => ({ port: 0 }));
vi.mock("node:dns/promises", async (original) => ({
  ...(await original<typeof import("node:dns/promises")>()),
  lookup: vi.fn().mockResolvedValue([{ address: "fdaa::1", family: 6 }]),
}));
vi.mock("node:http", async (original) => {
  const http = await original<typeof import("node:http")>();
  return {
    ...http,
    request: (
      options: Parameters<typeof http.request>[0],
      callback: (response: import("node:http").IncomingMessage) => void,
    ) =>
      http.request(
        {
          ...(options as import("node:http").RequestOptions),
          hostname: "127.0.0.1",
          port: target.port,
          lookup: undefined,
        },
        callback,
      ),
  };
});

const cloudRoot = process.env.TANGERINE_CLOUD_CHECKOUT;
describe.skipIf(!cloudRoot)("Cloud BFF to Core assertion wire", () => {
  const { db, sqlite } = testDb();
  const secret = randomBytes(32).toString("base64url");
  let server: ReturnType<typeof serve>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  beforeAll(async () => {
    org = await seedOrg(db);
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
    const deps = {
      db,
      config: loadConfig({
        NODE_ENV: "test",
        PUBLIC_BASE_URL: "http://localhost:3000",
        ANTHROPIC_API_KEY: "test",
        TWILIO_ACCOUNT_SID: "ACtest",
        TWILIO_AUTH_TOKEN: "test-token",
        MANAGED_WRITE_ASSERTION_SECRET: secret,
      }),
      log: pino({ level: "silent" }),
      metrics: createMetrics(),
      pmsRegistry: new Map(),
    } as unknown as Deps;
    server = serve({
      fetch: createApp(deps, "managed-private").fetch,
      hostname: "127.0.0.1",
      port: 0,
    });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    target.port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    sqlite.close();
  });
  it("creates a property using Cloud's real signer and Core's verifier", async () => {
    const modulePath = `${cloudRoot}/apps/console/src/lib/tenant-bff-transport.ts`;
    const { proxyTenantRead } = await import(modulePath);
    const tenantId = "tenant-wire";
    const appName = `tg-${createHash("sha256").update(tenantId).digest("hex").slice(0, 12)}`;
    const result = await proxyTenantRead(
      {
        tenantId,
        appName,
        credential: org.apiKey,
        orgId: org.orgId,
        userId: "user-wire",
        authorizationStartedAt: Math.floor(Date.now() / 1000),
        assertionSecret: secret,
        path: "/v1/properties",
        method: "POST",
        body: JSON.stringify({ name: "Wire test", address: "1 Main St" }),
      },
      "production",
    );
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({ name: "Wire test", address: "1 Main St" });
  });
  it("accepts a normal managed BFF create through Core", async () => {
    const transportPath = `${cloudRoot}/apps/console/src/lib/tenant-bff-transport.ts`;
    const bffPath = `${cloudRoot}/apps/console/src/lib/tenant-bff.ts`;
    const { proxyTenantRead } = await import(transportPath);
    const { tenantBff } = await import(bffPath);
    const tenantId = "tenant-wire";
    const appName = `tg-${createHash("sha256").update(tenantId).digest("hex").slice(0, 12)}`;
    const request = new Request("https://console.example/api/managed/properties", {
      method: "POST",
      headers: {
        origin: "https://console.example",
        "content-type": "application/json",
        "x-managed-expected-org": "clerk-org",
        "idempotency-key": "a".repeat(64),
      },
      body: JSON.stringify({ name: "BFF wire", address: "2 Main St" }),
    });
    const result = await tenantBff(request, ["properties"], {
      enabled: true,
      origin: "https://console.example",
      actor: async () => ({
        userId: "user-wire",
        orgId: "clerk-org",
        tenant: { id: tenantId, state: "active", graceEndsAt: null, flyAppName: appName },
      }),
      membership: async () => "org:admin",
      tenantEnabled: async () => true,
      portfolioEnabled: async () => true,
      quota: async () => true,
      credential: async () => ({ key: org.apiKey, orgId: org.orgId }),
      assertionSecret: async () => secret,
      audit: async () => undefined,
      writeGuard: async (
        _tenant: string,
        _org: string,
        operation: (guard: (fn: () => Promise<unknown>) => Promise<unknown>) => Promise<unknown>,
      ) => operation((fn) => fn()),
      proxy: (input: unknown, dispatch: unknown) => proxyTenantRead(input, "production", dispatch),
    });
    expect(result.status).toBe(201);
    expect(await result.json()).toMatchObject({ name: "BFF wire", address: "2 Main St" });
  });
});
