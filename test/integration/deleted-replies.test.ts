import type Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import pino from "pino";
import type { Twilio } from "twilio";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import { loadConfig } from "../../src/config.js";
import { idempotencyKeys } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { createMetrics } from "../../src/metrics.js";
import { pruneExpiredIdempotencyKeys } from "../../src/retention.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const deps: Deps = {
  config: loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: "http://localhost:3000",
    TANGERINE_DB_PATH: TEST_DATABASE_PATH,
    ANTHROPIC_API_KEY: "test-key",
    TWILIO_ACCOUNT_SID: "ACtest",
    TWILIO_AUTH_TOKEN: "test-token",
  }),
  log: pino({ level: "silent" }),
  db,
  metrics: createMetrics(),
  telemetry: null,
  anthropic: {} as unknown as Anthropic,
  twilio: {} as unknown as Twilio,
  callStore: new CallStore(db),
  voiceAgentFactory: {
    create: () => {
      throw new Error("voice agent is not used by these tests");
    },
  },
  triage: { run: vi.fn() },
  pmsRegistry: new Map(),
};
const app = createApp(deps);

async function call(apiKey: string, method: string, path: string, body?: unknown, key?: string) {
  const res = await app.request(`http://localhost:3000${path}`, {
    method,
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      ...(key ? { "idempotency-key": key } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

const stored = async (key: string) =>
  db
    .select({ response: idempotencyKeys.response, requestHash: idempotencyKeys.requestHash })
    .from(idempotencyKeys)
    .where(eq(idempotencyKeys.key, key));

describe("stored replies of deleted records", () => {
  it("redacts a deleted webhook endpoint's create and update replies, signing secret included", async () => {
    const { apiKey } = await seedOrg(db);
    const body = { url: "https://pm.example/hooks", events: ["call.completed"] };
    const created = await call(apiKey, "POST", "/v1/webhook-endpoints", body, "hook-create");
    expect(created.status).toBe(201);
    expect(typeof created.json?.secret).toBe("string");
    const id = String(created.json?.id);
    const patch = { active: false };
    expect(
      (await call(apiKey, "PATCH", `/v1/webhook-endpoints/${id}`, patch, "hook-update")).status,
    ).toBe(200);
    expect((await call(apiKey, "POST", "/v1/webhook-endpoints", body, "hook-create")).json).toEqual(
      created.json,
    );

    expect((await call(apiKey, "DELETE", `/v1/webhook-endpoints/${id}`)).status).toBe(204);

    for (const key of ["hook-create", "hook-update"]) {
      expect(await stored(key)).toEqual([{ response: "null", requestHash: "redacted" }]);
    }
    const retried = await call(apiKey, "POST", "/v1/webhook-endpoints", body, "hook-create");
    expect(retried.status).toBe(422);
    expect(retried.json).toMatchObject({ error: { code: "idempotency_key_reused" } });
    expect(JSON.stringify(retried.json)).not.toContain(String(created.json?.secret));
  });

  it("redacts only the deleted record's replies", async () => {
    const { apiKey } = await seedOrg(db);
    const doc = (title: string) => ({
      title,
      kind: "policy",
      content: "Heat is the landlord's job.",
    });
    const kept = await call(apiKey, "POST", "/v1/documents", doc("kept"), "doc-kept");
    const gone = await call(apiKey, "POST", "/v1/documents", doc("gone"), "doc-gone");
    expect((await call(apiKey, "DELETE", `/v1/documents/${String(gone.json?.id)}`)).status).toBe(
      204,
    );
    expect(await stored("doc-gone")).toEqual([{ response: "null", requestHash: "redacted" }]);
    const replayed = await call(apiKey, "POST", "/v1/documents", doc("kept"), "doc-kept");
    expect(replayed.status).toBe(201);
    expect(replayed.json).toEqual(kept.json);
  });

  it("leaves every stored reply in place when a delete lists none", async () => {
    const { apiKey, propertyId } = await seedOrg(db);
    const doc = { title: "kept", kind: "policy", content: "Heat is the landlord's job." };
    const kept = await call(apiKey, "POST", "/v1/documents", doc, "doc-kept");
    expect((await call(apiKey, "POST", `/v1/properties/${propertyId}/tour-feed`)).status).toBe(201);
    expect((await call(apiKey, "DELETE", `/v1/properties/${propertyId}/tour-feed`)).status).toBe(
      200,
    );
    expect((await stored("doc-kept"))[0]?.requestHash).not.toBe("redacted");
    const replayed = await call(apiKey, "POST", "/v1/documents", doc, "doc-kept");
    expect(replayed.status).toBe(201);
    expect(replayed.json).toEqual(kept.json);
  });

  it("prunes expired replies without another write from the organization", async () => {
    const { orgId } = await seedOrg(db);
    const now = new Date();
    await db.insert(idempotencyKeys).values([
      {
        orgId,
        key: "expired",
        operationId: "webhook.create",
        requestHash: "h",
        statusCode: 201,
        response: JSON.stringify({ secret: "whsec_x" }),
        expiresAt: new Date(now.getTime() - 1),
      },
      {
        orgId,
        key: "live",
        operationId: "webhook.create",
        requestHash: "h",
        statusCode: 201,
        response: "null",
        expiresAt: new Date(now.getTime() + 60_000),
      },
    ]);
    expect(await pruneExpiredIdempotencyKeys(db, now)).toBe(true);
    expect(await pruneExpiredIdempotencyKeys(db, now)).toBe(false);
    expect(
      (await db.select({ key: idempotencyKeys.key }).from(idempotencyKeys)).map((r) => r.key),
    ).toEqual(["live"]);
  });
});
