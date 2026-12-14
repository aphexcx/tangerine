import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import {
  apiKeys,
  auditLog,
  documentChunks,
  documents,
  leads,
  residents,
  serviceIssuances,
} from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createDocument } from "../../src/documents/ingest.js";
import { createApp } from "../../src/http/app.js";
import { hashApiKey } from "../../src/http/auth.js";
import { createMetrics } from "../../src/metrics.js";
import { createResident } from "../../src/storage/residents.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const signingKey = randomBytes(32);
const deps = {
  db,
  config: loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: "http://localhost:3000",
    ANTHROPIC_API_KEY: "test-key",
    TWILIO_ACCOUNT_SID: "ACtest",
    TWILIO_AUTH_TOKEN: "test-token",
    MANAGED_WRITE_ASSERTION_SECRET: signingKey.toString("base64url"),
  }),
  log: pino({ level: "silent" }),
  metrics: createMetrics(),
  pmsRegistry: new Map(),
} as unknown as Deps;

const servers: ReturnType<typeof serve>[] = [];
let managedBase = "";
let publicBase = "";
let org: Awaited<ReturnType<typeof seedOrg>>;
let keyId = "";

async function listen(listener: "public" | "managed-private"): Promise<string> {
  const server = serve({ fetch: createApp(deps, listener).fetch, hostname: "127.0.0.1", port: 0 });
  servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function signed(
  method: string,
  path: string,
  options: { jti?: string; key?: Buffer; orgId?: string } = {},
) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iat: now,
      exp: now + 55,
      jti: options.jti ?? randomBytes(16).toString("base64url"),
      tenantId: "tenant",
      orgId: options.orgId ?? org.orgId,
      userId: "user",
      method,
      path,
      bodySha256: createHash("sha256").update("").digest("hex"),
      idempotencyKey: null,
    }),
  ).toString("base64url");
  const mac = createHmac("sha256", options.key ?? signingKey)
    .update(`v1.${payload}`)
    .digest("base64url");
  return `v1.${payload}.${mac}`;
}

async function send(base: string, path: string, assertion?: string, method = "DELETE") {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${org.apiKey}`,
      ...(assertion ? { "x-tangerine-write-assertion": assertion } : {}),
    },
  });
  const text = await response.text();
  return {
    status: response.status,
    requestId: response.headers.get("x-request-id"),
    json: text ? JSON.parse(text) : null,
  };
}

async function setScopes(scopes: ("read" | "write" | "admin")[]) {
  await db.update(apiKeys).set({ scopes }).where(eq(apiKeys.id, keyId));
}

async function seedTargets() {
  const resident = await createResident(db, org.orgId, { name: "Robin Vale" });
  const document = await createDocument(db, {
    orgId: org.orgId,
    propertyId: org.propertyId,
    title: "Boiler manual",
    kind: "other",
    content: "Reset the boiler by holding the red button for ten seconds.",
  });
  const [lead] = await db
    .insert(leads)
    .values({
      orgId: org.orgId,
      propertyId: org.propertyId,
      name: "Sam Lee",
      phone: "+15551230000",
    })
    .returning();
  if (!lead) throw new Error("missing lead");
  return {
    resident: `/v1/residents/${resident.id}`,
    document: `/v1/documents/${document.id}`,
    lead: `/v1/leads/${lead.id}`,
    ids: { resident: resident.id, document: document.id, lead: lead.id },
  };
}

beforeAll(async () => {
  managedBase = await listen("managed-private");
  publicBase = await listen("public");
});

beforeEach(async () => {
  await truncateAll(db);
  org = await seedOrg(db);
  const [key] = await db
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.keyHash, hashApiKey(org.apiKey)));
  if (!key) throw new Error("missing key");
  keyId = key.id;
  await setScopes(["read", "write"]);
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
});

afterAll(async () => {
  await Promise.all(
    servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  sqlite.close();
});

describe("managed console deletes", () => {
  it("deletes a resident, a document and a lead with a read and write key and a signed assertion", async () => {
    const targets = await seedTargets();
    expect(
      await db
        .select()
        .from(documentChunks)
        .where(eq(documentChunks.documentId, targets.ids.document)),
    ).not.toHaveLength(0);
    for (const [operationId, path] of [
      ["resident.delete", targets.resident],
      ["document.delete", targets.document],
      ["lead.delete", targets.lead],
    ] as const) {
      const deleted = await send(managedBase, path, signed("DELETE", path));
      expect(deleted.status, operationId).toBe(204);
      const again = await send(managedBase, path, signed("DELETE", path));
      expect(again.status, operationId).toBe(404);
      const [audit] = await db
        .select()
        .from(auditLog)
        .where(eq(auditLog.requestId, deleted.requestId ?? ""));
      expect(audit, operationId).toMatchObject({
        operationId,
        keyId,
        principal: keyId,
        outcome: "ok",
        orgId: org.orgId,
      });
    }
    expect(await db.select().from(residents).where(eq(residents.id, targets.ids.resident))).toEqual(
      [],
    );
    expect(await db.select().from(documents).where(eq(documents.id, targets.ids.document))).toEqual(
      [],
    );
    expect(
      await db
        .select()
        .from(documentChunks)
        .where(eq(documentChunks.documentId, targets.ids.document)),
    ).toEqual([]);
    expect(await db.select().from(leads).where(eq(leads.id, targets.ids.lead))).toEqual([]);
  });

  async function expectAllKept(targets: Awaited<ReturnType<typeof seedTargets>>) {
    expect(
      await db.select().from(residents).where(eq(residents.id, targets.ids.resident)),
    ).toHaveLength(1);
    expect(
      await db.select().from(documents).where(eq(documents.id, targets.ids.document)),
    ).toHaveLength(1);
    expect(await db.select().from(leads).where(eq(leads.id, targets.ids.lead))).toHaveLength(1);
  }

  it("refuses a delete without an assertion", async () => {
    const targets = await seedTargets();
    for (const path of [targets.resident, targets.document, targets.lead]) {
      const result = await send(managedBase, path);
      expect(result.status, path).toBe(401);
      expect(result.json.error.message).toBe("invalid managed write assertion");
    }
    await expectAllKept(targets);
  });

  it("refuses a delete with a bad signature", async () => {
    const targets = await seedTargets();
    for (const path of [targets.resident, targets.document, targets.lead]) {
      const result = await send(
        managedBase,
        path,
        signed("DELETE", path, { key: randomBytes(32) }),
      );
      expect(result.status, path).toBe(401);
    }
    await expectAllKept(targets);
  });

  it("refuses a delete whose assertion was signed for another path or method", async () => {
    const targets = await seedTargets();
    const other = (await createResident(db, org.orgId, { name: "Other Person" })).id;
    for (const path of [targets.resident, targets.document, targets.lead]) {
      expect(
        (await send(managedBase, path, signed("DELETE", `/v1/residents/${other}`))).status,
        path,
      ).toBe(401);
      expect((await send(managedBase, path, signed("PATCH", path))).status, path).toBe(401);
    }
    await expectAllKept(targets);
    expect(await db.select().from(residents).where(eq(residents.id, other))).toHaveLength(1);
  });

  it("refuses a delete from a read-only key even with a valid assertion", async () => {
    const targets = await seedTargets();
    await setScopes(["read"]);
    for (const path of [targets.resident, targets.document, targets.lead]) {
      const result = await send(managedBase, path, signed("DELETE", path));
      expect(result.status, path).toBe(403);
      expect(result.json.error.code).toBe("scope_denied");
    }
    await expectAllKept(targets);
  });

  it("refuses a replayed nonce", async () => {
    const targets = await seedTargets();
    for (const path of [targets.resident, targets.document, targets.lead]) {
      const token = signed("DELETE", path);
      expect((await send(managedBase, path, token)).status, path).toBe(204);
      const replayed = await send(managedBase, path, token);
      expect(replayed.status, path).toBe(401);
      expect(replayed.json.error.message).toBe("invalid managed write assertion");
    }
  });

  it("keeps the deletes at the admin scope for a write key without a managed assertion", async () => {
    const targets = await seedTargets();
    await db.delete(serviceIssuances).where(eq(serviceIssuances.keyId, keyId));
    for (const [operationId, path] of [
      ["resident.delete", targets.resident],
      ["document.delete", targets.document],
      ["lead.delete", targets.lead],
    ] as const) {
      const result = await send(publicBase, path);
      expect(result.status, operationId).toBe(403);
      expect(result.json.error.code).toBe("scope_denied");
      expect(result.json.error.message).toBe(
        `${operationId} requires the admin scope; this key has read, write`,
      );
    }
    await expectAllKept(targets);
  });
});
