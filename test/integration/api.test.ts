import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import { serve } from "@hono/node-server";
import { eq } from "drizzle-orm";
import pino from "pino";
import twilio from "twilio";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import { loadConfig } from "../../src/config.js";
import {
  apiKeys,
  auditLog,
  calls,
  callWorkflowSwitches,
  documents,
  idempotencyKeys,
  officeMessages,
  residentImportRows,
  residentPhones,
  serviceIssuances,
  triages,
  units,
  workOrders,
} from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { API_KEY_PREFIX, hashApiKey } from "../../src/http/auth.js";
import { withManagedWriteDeadline } from "../../src/http/managed-write.js";
import { WorkOrderApiSchema, WorkOrderCreatedData } from "../../src/http/schemas.js";
import { createMetrics } from "../../src/metrics.js";
import { OPERATIONS, operationById } from "../../src/operations/registry.js";
import { runOperation } from "../../src/operations/run.js";
import { clearOldCallTimings, OPERATIONAL_DETAIL_RETENTION_MS } from "../../src/retention.js";
import { loadTelemetryConfig, startTelemetry } from "../../src/telemetry/index.js";
import type { TriageResult, TriageRunner } from "../../src/triage/types.js";
import { enqueueWebhookEvent } from "../../src/webhooks/enqueue.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());

const triageRun = vi.fn<TriageRunner["run"]>();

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
  anthropic: new Anthropic({ apiKey: "test-key" }),
  twilio: twilio("ACtest", "test-token"),
  callStore: new CallStore(db),
  voiceAgentFactory: {
    create: () => {
      throw new Error("voice agent is not used by the HTTP API");
    },
  },
  triage: { run: triageRun },
  pmsRegistry: new Map(),
};

const app = createApp(deps);

type Json = Record<string, unknown>;
type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

async function call(
  key: string | null,
  method: Method,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Json; text: string; headers: Headers }> {
  const headers: Record<string, string> = {};
  if (key !== null) headers.authorization = `Bearer ${key}`;
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await app.request(path, init);
  const text = await res.text();
  let json: Json = {};
  if (text.length > 0 && res.headers.get("content-type")?.includes("application/json")) {
    json = JSON.parse(text) as Json;
  }
  return { status: res.status, json, text, headers: res.headers };
}

const errorOf = (json: Json) => json.error as { code: string; message: string; details?: unknown };
const idOf = (json: Json) => json.id as string;

describe("document visibility and selectable collections", () => {
  it("enforces authentication, property ownership, visibility and write scope", async () => {
    const other = await seedOrg(db, { phoneNumber: null });
    const property = await call(a.apiKey, "POST", "/v1/properties", {
      name: "Other property",
      address: "2 Main St",
    });
    const otherProperty = idOf(property.json);
    const create = async (key: string, propertyId: string | null) => {
      const result = await call(key, "POST", "/v1/documents", {
        title: "Policy",
        kind: "policy",
        content: "Sensitive content",
        propertyId,
      });
      expect(result.status).toBe(201);
      return idOf(result.json);
    };
    const own = await create(a.apiKey, a.propertyId);
    const privateDoc = await create(a.apiKey, a.propertyId);
    const elsewhere = await create(a.apiKey, otherProperty);
    const global = await create(a.apiKey, null);
    const foreign = await create(other.apiKey, other.propertyId);
    const key = `tg_live_${randomBytes(24).toString("base64url")}`;
    const readKey = `tg_live_${randomBytes(24).toString("base64url")}`;
    for (const [token, scopes] of [
      [key, ["read", "write"]],
      [readKey, ["read"]],
    ] as const) {
      await db.insert(apiKeys).values({
        orgId: a.orgId,
        name: "scoped",
        prefix: token.slice(0, 12),
        keyHash: hashApiKey(token),
        scopes: [...scopes],
        propertyIds: [a.propertyId],
      });
    }
    const visibility = (token: string | null, id: string, body: unknown) =>
      call(token, "PUT", `/v1/documents/${id}/visibility`, body);
    const list = (token: string | null, id = a.propertyId) =>
      call(token, "GET", `/v1/properties/${id}/document-collections`);
    expect((await list(null)).status).toBe(401);
    expect((await visibility(null, own, { isPublic: true })).status).toBe(401);
    expect((await list(key)).json.collectionIds).toEqual([]);
    expect((await visibility(readKey, own, { isPublic: true })).status).toBe(403);
    expect((await visibility(key, own, { isPublic: "true" })).status).toBe(422);
    expect((await visibility(key, own, { isPublic: true, propertyId: otherProperty })).status).toBe(
      422,
    );
    expect((await visibility(key, elsewhere, { isPublic: true })).status).toBe(403);
    expect((await visibility(key, global, { isPublic: true })).status).toBe(403);
    expect((await visibility(key, foreign, { isPublic: true })).status).toBe(404);
    expect((await list(key, otherProperty)).status).toBe(403);
    expect((await list(a.apiKey, other.propertyId)).status).toBe(404);
    expect((await visibility(key, own, { isPublic: true })).status).toBe(200);
    expect(
      (
        await call(key, "PUT", `/v1/documents/${own}`, {
          title: "Updated policy",
          kind: "policy",
          content: "Updated content",
          propertyId: a.propertyId,
        })
      ).status,
    ).toBe(200);
    expect((await list(key)).json.collectionIds).toEqual([]);
    expect((await visibility(key, own, { isPublic: true })).status).toBe(200);
    expect((await visibility(a.apiKey, global, { isPublic: true })).status).toBe(200);
    expect((await visibility(a.apiKey, elsewhere, { isPublic: true })).status).toBe(200);
    expect((await visibility(other.apiKey, foreign, { isPublic: true })).status).toBe(200);
    expect(new Set((await list(key)).json.collectionIds as string[])).toEqual(
      new Set([own, global]),
    );
    expect((await list(key)).json.alwaysIncludedCollectionIds).toEqual([global]);
    expect((await visibility(key, own, { isPublic: false })).status).toBe(200);
    expect((await list(key)).json.collectionIds).toEqual([global]);
    expect((await visibility(key, privateDoc, { isPublic: false })).status).toBe(200);
    await db
      .update(apiKeys)
      .set({ propertyIds: [] })
      .where(eq(apiKeys.keyHash, hashApiKey(key)));
    expect((await list(key)).status).toBe(403);
    expect((await visibility(key, own, { isPublic: true })).status).toBe(403);
  });
});

describe("resident imports", () => {
  it("limits action metadata by authorization and import-wide redaction without revealing hidden rows", async () => {
    const unit = await call(a.apiKey, "POST", `/v1/properties/${a.propertyId}/units`, {
      label: "A",
    });
    const importId = randomUUID();
    const row = {
      rowKey: "visible",
      propertyId: a.propertyId,
      unitId: idOf(unit.json),
      name: "Pat",
      phone: "+15551112222",
    };
    const created = await call(a.apiKey, "POST", `/v1/resident-imports/${importId}/rows`, {
      rows: [row],
    });
    expect(created.json.items).toMatchObject([{ allowedEvents: ["replay"], refusalReason: null }]);
    const scopedKey = `tg_live_${randomBytes(24).toString("base64url")}`;
    const readOnlyKey = `tg_live_${randomBytes(24).toString("base64url")}`;
    await db.insert(apiKeys).values({
      orgId: a.orgId,
      name: "scoped-actions",
      prefix: scopedKey.slice(0, 12),
      keyHash: hashApiKey(scopedKey),
      scopes: ["read", "write"],
      propertyIds: [a.propertyId],
    });
    await db.insert(apiKeys).values({
      orgId: a.orgId,
      name: "readonly-actions",
      prefix: readOnlyKey.slice(0, 12),
      keyHash: hashApiKey(readOnlyKey),
      scopes: ["read"],
    });
    expect(
      (await call(readOnlyKey, "GET", `/v1/resident-imports/${importId}`)).json.items,
    ).toMatchObject([{ allowedEvents: [], refusalReason: { code: "write_unavailable" } }]);
    const before = await call(scopedKey, "GET", `/v1/resident-imports/${importId}`);
    expect(before.json.items).toMatchObject([
      { allowedEvents: [], refusalReason: { code: "write_unavailable" } },
    ]);
    await db.insert(residentImportRows).values({
      orgId: a.orgId,
      importId,
      propertyId: randomUUID(),
      rowKey: "hidden",
      requestHash: "redacted",
      status: "failed",
    });
    const after = await call(scopedKey, "GET", `/v1/resident-imports/${importId}`);
    expect(after.json).toEqual(before.json);
    const org = await call(a.apiKey, "GET", `/v1/resident-imports/${importId}`);
    expect(org.json.redacted).toBe(true);
    expect(org.json.items).toMatchObject([
      { allowedEvents: [], refusalReason: { code: "import_redacted" } },
      { allowedEvents: [], refusalReason: { code: "import_redacted" } },
    ]);
    expect(
      (await call(a.apiKey, "POST", `/v1/resident-imports/${importId}/rows`, { rows: [row] }))
        .status,
    ).toBe(409);
  });

  it("atomically redacts thousands of failed rows across imports", async () => {
    const importIds = [randomUUID(), randomUUID(), randomUUID()];
    for (let batch = 0; batch < 30; batch++) {
      await db.insert(residentImportRows).values(
        Array.from({ length: 100 }, (_, i) => ({
          orgId: a.orgId,
          importId: importIds[batch % importIds.length] as string,
          rowKey: `sensitive-${batch}-${i}`,
          requestHash: "hash",
          status: "failed",
          error: "sensitive",
        })),
      );
    }
    const resident = await call(a.apiKey, "POST", "/v1/residents", { name: "Pat" });
    const path = `/v1/residents/${idOf(resident.json)}`;
    try {
      sqlite.exec(
        "create trigger fail_large_delete before insert on audit_log when new.operation_id = 'resident.delete' begin select raise(abort, 'test rollback'); end",
      );
      expect((await call(a.apiKey, "DELETE", path)).status).toBe(500);
      sqlite.exec("drop trigger fail_large_delete");
      expect(
        (await db.select().from(residentImportRows)).every((row) => row.requestHash === "hash"),
      ).toBe(true);
      expect((await call(a.apiKey, "DELETE", path)).status).toBe(204);
      const rows = await db.select().from(residentImportRows);
      expect(rows).toHaveLength(3000);
      expect(rows.every((row) => row.requestHash === "redacted" && row.error === null)).toBe(true);
    } finally {
      sqlite.exec("drop trigger if exists fail_large_delete");
    }
  });

  it("redacts linked legacy statuses and already-redacted rows once", async () => {
    const resident = await call(a.apiKey, "POST", "/v1/residents", { name: "Pat" });
    const residentId = idOf(resident.json);
    const importId = randomUUID();
    await db.insert(residentImportRows).values([
      {
        orgId: a.orgId,
        importId,
        rowKey: "legacy-sensitive",
        requestHash: "hash",
        status: "legacy",
        residentId,
      },
      {
        orgId: a.orgId,
        importId,
        rowKey: "redacted-sensitive",
        requestHash: "redacted",
        status: "failed",
        residentId,
      },
    ]);
    const info = vi.spyOn(deps.log, "info");
    try {
      expect((await call(a.apiKey, "DELETE", `/v1/residents/${residentId}`)).status).toBe(204);
      const logs = info.mock.calls.filter((args) => args[1] === "resident import transitioned");
      expect(logs).toHaveLength(2);
      expect(logs.map((entry) => (entry[0] as { from: string }).from).sort()).toEqual([
        "other",
        "redacted",
      ]);
      expect(JSON.stringify(logs)).not.toContain("sensitive");
      const rows = await db.select().from(residentImportRows);
      expect(rows.every((row) => row.requestHash === "redacted" && row.residentId === null)).toBe(
        true,
      );
    } finally {
      info.mockRestore();
    }
  });

  it("logs committed transitions and drops logs on inner or outer rollback", async () => {
    const unit = await call(a.apiKey, "POST", `/v1/properties/${a.propertyId}/units`, {
      label: "A",
    });
    const importId = randomUUID();
    const path = `/v1/resident-imports/${importId}/rows`;
    const row = {
      rowKey: "sensitive",
      propertyId: a.propertyId,
      unitId: idOf(unit.json),
      name: "Pat",
      phone: "+15551112222",
    };
    const info = vi.spyOn(deps.log, "info");
    const logs = () => info.mock.calls.filter((args) => args[1] === "resident import transitioned");
    try {
      sqlite.exec(
        "create trigger fail_import_audit before insert on audit_log when new.operation_id = 'resident-import.rows' begin select raise(abort, 'test rollback'); end",
      );
      expect((await call(a.apiKey, "POST", path, { rows: [row] })).status).toBe(500);
      sqlite.exec("drop trigger fail_import_audit");
      expect(logs()).toHaveLength(0);
      await expect(
        db.transaction(async () => {
          expect((await call(a.apiKey, "POST", path, { rows: [row] })).status).toBe(200);
          expect(logs()).toHaveLength(0);
          throw new Error("outer rollback");
        }),
      ).rejects.toThrow("outer rollback");
      expect(logs()).toHaveLength(0);
      const created = await call(a.apiKey, "POST", path, { rows: [row] });
      expect(created.status).toBe(200);
      expect(created.json.items).toMatchObject([
        { allowedEvents: ["replay"], refusalReason: null },
      ]);
      await call(a.apiKey, "POST", path, { rows: [row] });
      expect(logs()).toHaveLength(1);
      const residentId = (created.json.items as { residentId: string }[])[0]?.residentId;
      sqlite.exec(
        "create trigger fail_delete_audit before insert on audit_log when new.operation_id = 'resident.delete' begin select raise(abort, 'test rollback'); end",
      );
      expect((await call(a.apiKey, "DELETE", `/v1/residents/${residentId}`)).status).toBe(500);
      sqlite.exec("drop trigger fail_delete_audit");
      expect(logs()).toHaveLength(1);
      expect((await call(a.apiKey, "GET", `/v1/resident-imports/${importId}`)).json.redacted).toBe(
        false,
      );
      expect((await call(a.apiKey, "DELETE", `/v1/residents/${residentId}`)).status).toBe(204);
      expect(logs()).toHaveLength(2);
      expect(logs()[1]?.[0]).toMatchObject({
        id: importId,
        from: "created",
        event: "redact",
        to: "redacted",
      });
      expect(JSON.stringify(logs())).not.toContain("sensitive");
    } finally {
      sqlite.exec("drop trigger if exists fail_import_audit");
      sqlite.exec("drop trigger if exists fail_delete_audit");
      info.mockRestore();
    }
  });

  it("redacts failed rows from every import in the deleted resident's organization", async () => {
    const importIds = [randomUUID(), randomUUID()];
    await db.insert(residentImportRows).values(
      importIds.map((importId) => ({
        orgId: a.orgId,
        importId,
        rowKey: "sensitive",
        requestHash: "hash",
        status: "failed",
        error: "sensitive",
      })),
    );
    const resident = await call(a.apiKey, "POST", "/v1/residents", { name: "Pat" });
    expect((await call(a.apiKey, "DELETE", `/v1/residents/${idOf(resident.json)}`)).status).toBe(
      204,
    );
    const rows = await db.select().from(residentImportRows);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.requestHash === "redacted" && row.error === null)).toBe(true);
  });

  it("uses row-key replay rather than the HTTP idempotency cache", async () => {
    const unit = await call(a.apiKey, "POST", `/v1/properties/${a.propertyId}/units`, {
      label: "A",
    });
    const row = {
      rowKey: "one",
      propertyId: a.propertyId,
      unitId: idOf(unit.json),
      name: "Pat",
      phone: "+15551112222",
    };
    const path = `/v1/resident-imports/${randomUUID()}/rows`;
    const request = (name: string, key?: string) =>
      app.request(path, {
        method: "POST",
        headers: {
          authorization: `Bearer ${a.apiKey}`,
          "content-type": "application/json",
          ...(key ? { "idempotency-key": key } : {}),
        },
        body: JSON.stringify({ rows: [{ ...row, name }] }),
      });
    const keyed = await request("Pat", "import-key");
    expect(keyed.status).toBe(400);
    expect(await keyed.json()).toMatchObject({
      error: {
        code: "idempotency_key_not_accepted",
        message: expect.stringContaining("not idempotent (row-keys)"),
      },
    });
    const first = await request("Pat");
    const replay = await request("Pat");
    expect(first.status).toBe(200);
    expect(await replay.json()).toEqual(await first.json());
    expect((await request("Other")).status).toBe(409);
    expect(await db.select().from(idempotencyKeys)).toHaveLength(0);
  });

  it("retries a failed row only with identical data and retains successful outcomes", async () => {
    const importId = randomUUID();
    const unitId = randomUUID();
    const path = `/v1/resident-imports/${importId}/rows`;
    const row = {
      rowKey: "one",
      propertyId: a.propertyId,
      unitId,
      name: "Pat",
      phone: "+15551112222",
    };
    const first = await call(a.apiKey, "POST", path, { rows: [row] });
    expect(first.status).toBe(200);
    expect(first.json.items).toMatchObject([
      {
        rowKey: "one",
        status: "failed",
        residentId: null,
        error: "property or unit not found in organization",
      },
    ]);
    expect((await call(a.apiKey, "POST", path, { rows: [{ ...row, name: "Other" }] })).status).toBe(
      409,
    );
    await db.insert(units).values({ id: unitId, propertyId: a.propertyId, label: "A" });
    const retried = await call(a.apiKey, "POST", path, { rows: [row] });
    expect(retried.json.items).toMatchObject([{ rowKey: "one", status: "created", error: null }]);
    const replay = await call(a.apiKey, "POST", path, { rows: [row] });
    expect(replay.json).toEqual(retried.json);
    const matched = await call(a.apiKey, "POST", `/v1/resident-imports/${randomUUID()}/rows`, {
      rows: [row],
    });
    expect(matched.json.items).toMatchObject([{ status: "matched" }]);
  });
  it("conservatively redacts failed rows within the resident's organization", async () => {
    const importId = randomUUID();
    await db.insert(residentImportRows).values([
      {
        orgId: a.orgId,
        importId,
        rowKey: "legacy@example.com",
        requestHash: "old-hash",
        status: "failed",
        error: "legacy error",
      },
      {
        orgId: a.orgId,
        importId,
        propertyId: a.propertyId,
        rowKey: "owned",
        requestHash: "owned-hash",
        status: "failed",
        error: "owned error",
      },
      {
        orgId: b.orgId,
        importId,
        rowKey: "foreign@example.com",
        requestHash: "foreign-hash",
        status: "failed",
        error: "foreign error",
      },
    ]);
    const resident = await call(a.apiKey, "POST", "/v1/residents", { name: "Pat" });
    expect((await call(b.apiKey, "DELETE", `/v1/residents/${idOf(resident.json)}`)).status).toBe(
      404,
    );
    expect((await call(a.apiKey, "DELETE", `/v1/residents/${idOf(resident.json)}`)).status).toBe(
      204,
    );
    const rows = await db.select().from(residentImportRows);
    expect(rows).toHaveLength(3);
    expect(
      rows.filter((row) => row.orgId === a.orgId && row.requestHash === "redacted"),
    ).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          orgId: a.orgId,
          rowKey: expect.stringMatching(/^redacted:[0-9a-f]{32}$/),
          requestHash: "redacted",
          status: "failed",
          error: null,
        }),
        expect.objectContaining({
          orgId: b.orgId,
          rowKey: "foreign@example.com",
          requestHash: "foreign-hash",
          error: "foreign error",
        }),
      ]),
    );
    expect(
      (await call(a.apiKey, "GET", `/v1/resident-imports/${importId}`)).json.items,
    ).toHaveLength(2);
    expect((await call(a.apiKey, "GET", `/v1/resident-imports/${importId}`)).json.redacted).toBe(
      true,
    );
  });
  it("redacts cached resident responses when the resident is deleted", async () => {
    const headers = {
      authorization: `Bearer ${a.apiKey}`,
      "content-type": "application/json",
      "idempotency-key": "private-resident",
    };
    const request = () =>
      app.request("/v1/residents", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Private Person", phone: "+15551112222" }),
      });
    const response = await request();
    const resident = (await response.json()) as { id: string };
    expect(response.status).toBe(201);
    expect((await call(a.apiKey, "DELETE", `/v1/residents/${resident.id}`)).status).toBe(204);
    expect((await request()).status).toBe(422);
  });
  it("redacts linked import results while preserving outcomes when a resident is deleted", async () => {
    const unit = await call(a.apiKey, "POST", `/v1/properties/${a.propertyId}/units`, {
      label: "A",
    });
    const importId = randomUUID();
    const row = {
      rowKey: "pat@example.com",
      propertyId: a.propertyId,
      unitId: idOf(unit.json),
      name: "Pat",
      phone: "+15551112222",
      email: "pat@example.com",
    };
    const first = await call(a.apiKey, "POST", `/v1/resident-imports/${importId}/rows`, {
      rows: [row, { ...row, rowKey: "other", name: "Lee", phone: "+15551112223" }],
    });
    const residentId = (first.json.items as { residentId: string }[])[0]?.residentId;
    expect(residentId).toBeTruthy();
    const matchedImportId = randomUUID();
    await call(a.apiKey, "POST", `/v1/resident-imports/${matchedImportId}/rows`, { rows: [row] });
    await db.insert(residentImportRows).values({
      orgId: b.orgId,
      importId,
      rowKey: "foreign",
      requestHash: "foreign-hash",
      status: "matched",
      residentId: residentId as string,
    });

    expect((await call(b.apiKey, "DELETE", `/v1/residents/${residentId}`)).status).toBe(404);
    expect((await db.select().from(residentImportRows)).length).toBe(4);
    expect((await call(a.apiKey, "DELETE", `/v1/residents/${residentId}`)).status).toBe(204);
    const remaining = await db.select().from(residentImportRows);
    expect(remaining).toHaveLength(4);
    const redacted = remaining.filter(
      (item) => item.orgId === a.orgId && item.requestHash === "redacted",
    );
    expect(redacted).toHaveLength(2);
    expect(redacted.map((item) => item.status).sort()).toEqual(["created", "matched"]);
    expect(new Set(redacted.map((item) => item.rowKey)).size).toBe(2);
    for (const item of redacted) {
      expect(item.rowKey).toMatch(/^redacted:[0-9a-f]{32}$/);
      expect(item.residentId).toBeNull();
      expect(item.error).toBeNull();
    }
    expect(remaining.map((item) => item.rowKey)).toEqual(
      expect.arrayContaining(["foreign", "other"]),
    );
    expect(
      (await call(a.apiKey, "GET", `/v1/resident-imports/${matchedImportId}`)).json.items,
    ).toMatchObject([{ status: "matched", residentId: null, error: null }]);
    expect(
      (await call(a.apiKey, "GET", `/v1/resident-imports/${matchedImportId}`)).json.redacted,
    ).toBe(true);
    expect((await call(b.apiKey, "GET", `/v1/resident-imports/${matchedImportId}`)).json).toEqual({
      items: [],
      redacted: false,
    });
    expect((await call(a.apiKey, "GET", `/v1/resident-imports/${randomUUID()}`)).json).toEqual({
      items: [],
      redacted: false,
    });
    const key = `tg_live_${randomBytes(24).toString("base64url")}`;
    await db.insert(apiKeys).values({
      orgId: a.orgId,
      name: "scoped-redaction",
      prefix: key.slice(0, 12),
      keyHash: hashApiKey(key),
      scopes: ["read"],
      propertyIds: [a.propertyId],
    });
    expect((await call(key, "GET", `/v1/resident-imports/${matchedImportId}`)).json.redacted).toBe(
      true,
    );
    await db
      .update(apiKeys)
      .set({ propertyIds: [] })
      .where(eq(apiKeys.keyHash, hashApiKey(key)));
    expect((await call(key, "GET", `/v1/resident-imports/${matchedImportId}`)).json).toEqual({
      items: [],
      redacted: false,
    });
    expect(
      (await call(a.apiKey, "GET", `/v1/resident-imports/${importId}`)).json.items,
    ).toHaveLength(2);
    const retry = await call(a.apiKey, "POST", `/v1/resident-imports/${importId}/rows`, {
      rows: [row],
    });
    expect(retry.status).toBe(409);
    expect(retry.json).toEqual({
      error: { code: "import_redacted", message: "This import was redacted. Start a new import." },
    });
  });

  it("rejects duplicate row keys on local CLI and MCP before writing", async () => {
    const operation = operationById("resident-import.rows");
    if (!operation) throw new Error("resident import operation missing");
    const row = {
      rowKey: "same",
      propertyId: a.propertyId,
      unitId: randomUUID(),
      name: "Pat",
      phone: "+15551112222",
    };
    for (const surface of ["cli-local", "mcp"] as const) {
      await expect(
        runOperation(
          operation,
          { importId: randomUUID(), rows: [row, { ...row, phone: "+15551112223" }] },
          {
            db,
            config: deps.config,
            log: deps.log,
            services: { triage: deps.triage, metrics: deps.metrics, pmsRegistry: deps.pmsRegistry },
            actor: {
              surface,
              orgId: a.orgId,
              keyId: null,
              scopes: ["read", "write"],
              propertyIds: null,
            },
          },
        ),
      ).rejects.toMatchObject({ status: 422 });
    }
    expect((await call(a.apiKey, "GET", "/v1/residents")).json.items).toEqual([]);
  });
  it("replays concurrent retries, scopes results, and preserves matching residents", async () => {
    const unit = await call(a.apiKey, "POST", `/v1/properties/${a.propertyId}/units`, {
      label: "A",
    });
    const unitId = idOf(unit.json);
    const importId = randomUUID();
    const row = {
      rowKey: "line-1",
      propertyId: a.propertyId,
      unitId,
      name: "Pat",
      phone: "+15551112222",
      email: "pat@example.com",
    };
    const path = `/v1/resident-imports/${importId}/rows`;
    const [first, retry] = await Promise.all([
      call(a.apiKey, "POST", path, { rows: [row] }),
      call(a.apiKey, "POST", path, { rows: [row] }),
    ]);
    expect(first.status).toBe(200);
    expect(retry.json).toEqual(first.json);
    expect(first.json.items).toMatchObject([{ rowKey: "line-1", status: "created", error: null }]);
    expect((await call(a.apiKey, "GET", `/v1/resident-imports/${importId}`)).json).toEqual({
      ...first.json,
      redacted: false,
    });
    expect((await call(b.apiKey, "GET", `/v1/resident-imports/${importId}`)).json).toEqual({
      items: [],
      redacted: false,
    });
    expect(
      (await call(a.apiKey, "POST", path, { rows: [{ ...row, name: "Different" }] })).status,
    ).toBe(409);
    const match = await call(a.apiKey, "POST", `/v1/resident-imports/${randomUUID()}/rows`, {
      rows: [row],
    });
    expect(match.json.items).toMatchObject([
      {
        status: "matched",
        residentId: (first.json.items as { residentId: string }[])[0]?.residentId,
      },
    ]);
    const conflict = await call(a.apiKey, "POST", `/v1/resident-imports/${randomUUID()}/rows`, {
      rows: [{ ...row, name: "Different" }],
    });
    expect(conflict.json.items).toMatchObject([
      { status: "failed", error: "phone matches a resident with conflicting details" },
    ]);
  });

  it("updates unit labels within the owning property", async () => {
    const unit = await call(a.apiKey, "POST", `/v1/properties/${a.propertyId}/units`, {
      label: "A",
    });
    const path = `/v1/properties/${a.propertyId}/units/${idOf(unit.json)}`;
    expect((await call(b.apiKey, "PATCH", path, { label: "B" })).status).toBe(404);
    expect((await call(a.apiKey, "PATCH", path, { label: "B" })).json.label).toBe("B");
  });

  it("matches additional phones without changing authorization and rejects ambiguous phones", async () => {
    const unit = await call(a.apiKey, "POST", `/v1/properties/${a.propertyId}/units`, {
      label: "A",
    });
    const unitId = idOf(unit.json);
    const resident = await call(a.apiKey, "POST", "/v1/residents", {
      name: "Pat",
      unitId,
      phone: "+15551110001",
    });
    const residentId = idOf(resident.json);
    await db.insert(residentPhones).values({
      orgId: a.orgId,
      residentId,
      e164: "+15551110002",
      source: "additional",
      recognitionSuppressedAt: new Date(),
    });
    const row = {
      rowKey: "1",
      propertyId: a.propertyId,
      unitId,
      name: "Pat",
      phone: "+15551110002",
    };
    const result = await call(a.apiKey, "POST", `/v1/resident-imports/${randomUUID()}/rows`, {
      rows: [row],
    });
    expect(result.json.items).toMatchObject([{ status: "matched", residentId }]);
    expect((await call(a.apiKey, "GET", `/v1/residents/${residentId}`)).json.phone).toBe(
      "+15551110001",
    );
    const additional = await db
      .select()
      .from(residentPhones)
      .where(eq(residentPhones.e164, row.phone));
    expect(additional[0]?.recognitionSuppressedAt).not.toBeNull();
    const second = await call(a.apiKey, "POST", "/v1/residents", {
      name: "Pat",
      unitId,
      phone: row.phone,
    });
    expect(second.status).toBe(201);
    const ambiguous = await call(a.apiKey, "POST", `/v1/resident-imports/${randomUUID()}/rows`, {
      rows: [row],
    });
    expect(ambiguous.json.items).toMatchObject([
      { status: "failed", error: "phone matches multiple residents" },
    ]);
  });
});

type Seeded = Awaited<ReturnType<typeof seedOrg>>;
let a: Seeded;
let b: Seeded;

beforeEach(async () => {
  await truncateAll(db);
  triageRun.mockReset();
  a = await seedOrg(db, { phoneNumber: "+15550001000" });
  b = await seedOrg(db, { phoneNumber: "+15550002000", name: "Other PM" });
});

describe("office message reads", () => {
  it("scopes, paginates and audits messages without logging their content", async () => {
    {
      const other = await call(a.apiKey, "POST", "/v1/properties", {
        name: "Other",
        address: "2 Main",
      });
      const otherId = idOf(other.json);
      const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()].sort().reverse();
      if (!ids[0] || !ids[1] || !ids[2] || !ids[3]) throw new Error("missing fixture IDs");
      await db.insert(officeMessages).values(
        [
          [ids[0], a.orgId, a.propertyId],
          [ids[1], a.orgId, a.propertyId],
          [ids[2], a.orgId, otherId],
          [ids[3], b.orgId, b.propertyId],
        ].map(([id, orgId, propertyId]) => ({
          id,
          orgId: orgId ?? "",
          propertyId: propertyId ?? "",
          idempotencyKey: id ?? "",
          lineId: "line",
          lineRevision: 1,
          workflowId: "workflow",
          kind: "general",
          details: [],
          body: "private message",
          identityStatus: "unverified" as const,
          createdAt: new Date(1000),
        })),
      );
      const key = `tg_live_${randomBytes(24).toString("base64url")}`;
      await db.insert(apiKeys).values({
        orgId: a.orgId,
        name: "scoped",
        prefix: key.slice(0, 12),
        keyHash: hashApiKey(key),
        scopes: ["read"],
        propertyIds: [a.propertyId],
      });

      expect((await call(null, "GET", "/v1/office-messages")).status).toBe(401);
      const first = await call(key, "GET", "/v1/office-messages?limit=1");
      expect(first.status).toBe(200);
      expect((first.json.items as { id: string }[]).map((item) => item.id)).toEqual([ids[0]]);
      const second = await call(
        key,
        "GET",
        `/v1/office-messages?limit=1&cursor=${first.json.nextCursor}`,
      );
      expect((second.json.items as { id: string }[]).map((item) => item.id)).toEqual([ids[1]]);
      expect(second.json.nextCursor).toBeNull();
      expect((await call(key, "GET", "/v1/office-messages?cursor=bad")).status).toBe(400);
      expect((await call(key, "GET", `/v1/office-messages?propertyId=${otherId}`)).status).toBe(
        403,
      );
      const detail = await call(key, "GET", `/v1/office-messages/${ids[0]}`);
      expect(detail.json.body).toBe("private message");
      expect(detail.json).not.toHaveProperty("idempotencyKey");
      expect((await call(key, "GET", `/v1/office-messages/${ids[2]}`)).status).toBe(404);
      expect((await call(a.apiKey, "GET", `/v1/office-messages/${ids[3]}`)).status).toBe(404);
      const audit = sqlite
        .prepare("select * from audit_log where operation_id like 'office-message.%'")
        .all();
      expect(audit.length).toBeGreaterThan(0);
      expect(JSON.stringify(audit)).not.toContain("private message");
    }
  });
});

describe("property-scoped API keys", () => {
  it("restricts portfolio reads and writes, imports, related operations, and replays", async () => {
    const other = await call(a.apiKey, "POST", "/v1/properties", {
      name: "Other",
      address: "2 Main",
    });
    const otherId = idOf(other.json);
    const allowedUnit = idOf(
      (await call(a.apiKey, "POST", `/v1/properties/${a.propertyId}/units`, { label: "A" })).json,
    );
    const otherUnit = idOf(
      (await call(a.apiKey, "POST", `/v1/properties/${otherId}/units`, { label: "B" })).json,
    );
    const allowedResident = idOf(
      (await call(a.apiKey, "POST", "/v1/residents", { name: "Allowed", unitId: allowedUnit }))
        .json,
    );
    const otherResident = idOf(
      (await call(a.apiKey, "POST", "/v1/residents", { name: "Other", unitId: otherUnit })).json,
    );
    const key = `tg_live_${randomBytes(24).toString("base64url")}`;
    await db.insert(apiKeys).values({
      orgId: a.orgId,
      name: "scoped",
      prefix: key.slice(0, 12),
      keyHash: hashApiKey(key),
      scopes: ["read", "write", "admin"],
      propertyIds: [a.propertyId],
    });
    expect(
      ((await call(key, "GET", "/v1/properties")).json.items as { id: string }[]).map((r) => r.id),
    ).toEqual([a.propertyId]);
    expect(
      ((await call(key, "GET", "/v1/residents")).json.items as { id: string }[]).map((r) => r.id),
    ).toEqual([allowedResident]);
    for (const [method, path, body] of [
      ["GET", `/v1/properties/${otherId}`, undefined],
      ["DELETE", `/v1/properties/${a.propertyId}`, undefined],
      ["PATCH", `/v1/properties/${otherId}/units/${otherUnit}`, { label: "C" }],
      ["GET", `/v1/residents/${otherResident}`, undefined],
      ["DELETE", `/v1/residents/${allowedResident}`, undefined],
      ["PATCH", `/v1/residents/${allowedResident}`, { unitId: otherUnit }],
      ["PATCH", `/v1/residents/${allowedResident}`, { unitId: null }],
      ["POST", "/v1/residents", { name: "Unassigned" }],
      [
        "POST",
        `/v1/resident-imports/${randomUUID()}/rows`,
        {
          rows: [
            {
              rowKey: "1",
              propertyId: otherId,
              unitId: otherUnit,
              name: "Other",
              phone: "+15551110001",
            },
          ],
        },
      ],
    ] as const)
      expect((await call(key, method, path, body)).status).toBe(403);
    expect((await call(key, "GET", `/v1/properties/${a.propertyId}/units`)).status).toBe(200);
    const importId = randomUUID();
    const allowedRow = {
      rowKey: "allowed",
      propertyId: a.propertyId,
      unitId: allowedUnit,
      name: "Allowed",
      phone: "+15551110004",
    };
    const blockedCreate = await call(key, "POST", "/v1/residents", {
      name: "Pat",
      unitId: allowedUnit,
      phone: "+15551110004",
    });
    const blockedImport = await call(key, "POST", `/v1/resident-imports/${importId}/rows`, {
      rows: [allowedRow],
    });
    expect(blockedCreate.status).toBe(403);
    expect(blockedImport.status).toBe(403);
    expect(blockedCreate.json).toEqual(blockedImport.json);
    expect(errorOf(blockedImport.json).message).toContain(
      "organization-wide key or console session",
    );
    expect(
      (
        await call(a.apiKey, "POST", `/v1/resident-imports/${importId}/rows`, {
          rows: [allowedRow],
        })
      ).status,
    ).toBe(200);
    expect(
      ((await call(key, "GET", `/v1/resident-imports/${importId}`)).json.items as unknown[]).length,
    ).toBe(1);
    await db.insert(residentImportRows).values([
      {
        orgId: a.orgId,
        importId,
        propertyId: a.propertyId,
        rowKey: "failed-sensitive",
        requestHash: "failed",
        status: "failed",
        error: "failed",
      },
      {
        orgId: a.orgId,
        importId,
        propertyId: a.propertyId,
        rowKey: "moved-sensitive",
        requestHash: "moved",
        status: "matched",
        residentId: otherResident,
      },
    ]);
    expect(
      ((await call(key, "GET", `/v1/resident-imports/${importId}`)).json.items as unknown[]).length,
    ).toBe(1);
    const legacyId = randomUUID();
    await db.insert(residentImportRows).values({
      orgId: a.orgId,
      importId: legacyId,
      rowKey: "legacy",
      requestHash: "legacy",
      status: "failed",
      residentId: null,
      error: "legacy",
    });
    expect((await call(key, "GET", `/v1/resident-imports/${legacyId}`)).json.items).toEqual([]);
    expect(
      (await call(key, "POST", `/v1/resident-imports/${legacyId}/rows`, { rows: [allowedRow] }))
        .status,
    ).toBe(403);
    const headers = {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      "idempotency-key": "scoped-replay",
    };
    const request = () =>
      app.request(`/v1/residents/${allowedResident}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ name: "Replay" }),
      });
    expect((await request()).status).toBe(200);
    expect((await request()).status).toBe(200);
    const docHeaders = { ...headers, "idempotency-key": "scoped-doc" };
    const docRequest = () =>
      app.request("/v1/documents", {
        method: "POST",
        headers: docHeaders,
        body: JSON.stringify({
          propertyId: a.propertyId,
          title: "Policy",
          kind: "policy",
          content: "Water policy",
        }),
      });
    expect((await docRequest()).status).toBe(201);
    expect((await docRequest()).status).toBe(201);
    await db
      .update(apiKeys)
      .set({ propertyIds: [] })
      .where(eq(apiKeys.keyHash, hashApiKey(key)));
    expect((await call(key, "GET", "/v1/properties")).json.items).toEqual([]);
    expect((await call(key, "GET", "/v1/residents")).json.items).toEqual([]);
    expect((await call(key, "GET", `/v1/properties/${a.propertyId}`)).status).toBe(403);
  });
});

describe("auth and error shapes", () => {
  it("binds managed writes to a fresh single-use assertion", async () => {
    const [row] = await db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.keyHash, hashApiKey(a.apiKey)));
    if (!row) throw new Error("missing seeded key");
    await db.insert(serviceIssuances).values({
      operationId: randomUUID(),
      orgId: a.orgId,
      generation: 1,
      scopes: '["read","write"]',
      keyId: row.id,
      keyHash: row.keyHash,
      receiptDir: "/data/receipts",
      cleaned: 1,
    });
    const key = randomBytes(32);
    const privateApp = createApp(
      {
        ...deps,
        config: { ...deps.config, MANAGED_WRITE_ASSERTION_SECRET: key.toString("base64url") },
      },
      "managed-private",
    );
    const path = "/v1/properties";
    const body = JSON.stringify({ name: "Bound property", address: "1 Main Street" });
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iat: now,
      exp: now + 55,
      jti: randomBytes(16).toString("base64url"),
      tenantId: "tenant",
      orgId: a.orgId,
      userId: "user",
      method: "POST",
      path,
      bodySha256: createHash("sha256").update(body).digest("hex"),
      idempotencyKey: null,
    };
    const sign = (value: typeof claims) => {
      const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
      return `v1.${payload}.${createHmac("sha256", key).update(`v1.${payload}`).digest("base64url")}`;
    };
    const request = (assertion: string, payload = body) =>
      privateApp.request(path, {
        method: "POST",
        headers: {
          authorization: `Bearer ${a.apiKey}`,
          "content-type": "application/json",
          "x-tangerine-write-assertion": assertion,
        },
        body: payload,
      });
    expect((await request("")).status).toBe(401);
    expect((await request(sign({ ...claims, exp: now + 56 }))).status).toBe(401);
    expect((await request(sign({ ...claims, orgId: b.orgId }))).status).toBe(401);
    expect(
      (await request(sign(claims), JSON.stringify({ name: "tampered", address: "1 Main Street" })))
        .status,
    ).toBe(401);
    const token = sign(claims);
    expect((await request(token)).status).toBe(201);
    expect((await request(token)).status).toBe(401);
    expect(
      (
        await privateApp.request("/v1/triage", {
          method: "POST",
          headers: { authorization: `Bearer ${a.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ text: "test" }),
        })
      ).status,
    ).toBe(503);
  });

  it("rolls back a managed transaction that expires before commit", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      await expect(
        withManagedWriteDeadline(
          { expiresAt: start + 1000, monotonicExpiresAt: performance.now() + 1000 },
          () =>
            db.transaction(async (tx) => {
              await tx
                .update(apiKeys)
                .set({ revokedAt: new Date() })
                .where(eq(apiKeys.keyHash, hashApiKey(a.apiKey)));
              clock.mockReturnValue(start + 1000);
            }),
        ),
      ).rejects.toMatchObject({ code: "managed_assertion_expired", status: 401 });
    } finally {
      clock.mockRestore();
    }
    const [key] = await db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.keyHash, hashApiKey(a.apiKey)));
    expect(key?.revokedAt).toBeNull();
  });

  it("rechecks the deadline after a busy commit", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const prepare = sqlite.prepare.bind(sqlite);
    const interception = vi.spyOn(sqlite, "prepare").mockImplementation((query) => {
      const statement = prepare(query);
      if (query.trim().toLowerCase() === "commit") {
        vi.spyOn(statement, "run").mockImplementationOnce(() => {
          clock.mockReturnValue(start + 1000);
          throw Object.assign(new Error("busy"), { errcode: 5 });
        });
      }
      return statement;
    });
    try {
      await expect(
        withManagedWriteDeadline(
          { expiresAt: start + 1000, monotonicExpiresAt: performance.now() + 1000 },
          () =>
            db.transaction(async (tx) => {
              await tx
                .update(apiKeys)
                .set({ revokedAt: new Date() })
                .where(eq(apiKeys.keyHash, hashApiKey(a.apiKey)));
            }),
        ),
      ).rejects.toMatchObject({ code: "managed_assertion_expired", status: 401 });
    } finally {
      interception.mockRestore();
      clock.mockRestore();
    }
    const [key] = await db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.keyHash, hashApiKey(a.apiKey)));
    expect(key?.revokedAt).toBeNull();
  });

  it("refuses a managed write when its key is revoked while waiting for the transaction", async () => {
    const [key] = await db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.keyHash, hashApiKey(a.apiKey)));
    if (!key) throw new Error("missing seeded key");
    await db.insert(serviceIssuances).values({
      operationId: randomUUID(),
      orgId: a.orgId,
      generation: 1,
      scopes: '["read","write"]',
      keyId: key.id,
      keyHash: key.keyHash,
      receiptDir: "/data/receipts",
      cleaned: 1,
    });
    let release = () => {};
    let signal = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      signal = resolve;
    });
    const revoke = db.transaction(async (tx) => {
      await tx.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, key.id));
      signal();
      await held;
    });
    await started;
    const write = withManagedWriteDeadline(
      {
        expiresAt: Date.now() + 5000,
        monotonicExpiresAt: performance.now() + 5000,
        keyId: key.id,
        orgId: a.orgId,
      },
      () =>
        db.transaction(async (tx) => {
          await tx.update(apiKeys).set({ name: "should-not-commit" }).where(eq(apiKeys.id, key.id));
        }),
    );
    release();
    await revoke;
    await expect(write).rejects.toMatchObject({ code: "managed_key_invalid", status: 401 });
    const [after] = await db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
    expect(after?.name).not.toBe("should-not-commit");
  });

  it("rolls back a managed write when its key expires before commit", async () => {
    const [key] = await db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.keyHash, hashApiKey(a.apiKey)));
    if (!key) throw new Error("missing seeded key");
    const now = Date.now();
    await db.insert(serviceIssuances).values({
      operationId: randomUUID(),
      orgId: a.orgId,
      generation: 1,
      scopes: '["read","write"]',
      keyId: key.id,
      keyHash: key.keyHash,
      receiptDir: "/data/receipts",
      cleaned: 1,
    });
    await db
      .update(apiKeys)
      .set({ expiresAt: new Date(now + 1000) })
      .where(eq(apiKeys.id, key.id));
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await expect(
        withManagedWriteDeadline(
          {
            expiresAt: now + 5000,
            monotonicExpiresAt: performance.now() + 5000,
            keyId: key.id,
            orgId: a.orgId,
          },
          () =>
            db.transaction(async (tx) => {
              await tx
                .update(apiKeys)
                .set({ name: "should-not-commit" })
                .where(eq(apiKeys.id, key.id));
              clock.mockReturnValue(now + 1000);
            }),
        ),
      ).rejects.toMatchObject({ code: "managed_key_invalid", status: 401 });
    } finally {
      clock.mockRestore();
    }
    const [after] = await db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
    expect(after?.name).not.toBe("should-not-commit");
  });
  it("isolates managed credentials by the actual listener, not client headers", async () => {
    const [row] = await db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.keyHash, hashApiKey(a.apiKey)));
    if (!row) throw new Error("missing seeded key");
    await db.insert(serviceIssuances).values({
      operationId: randomUUID(),
      orgId: a.orgId,
      generation: 1,
      scopes: '["read","write"]',
      keyId: row.id,
      keyHash: row.keyHash,
      receiptDir: "/data/receipts",
      cleaned: 1,
    });
    const publicServer = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    const privateServer = serve({
      fetch: createApp(deps, "managed-private").fetch,
      hostname: "127.0.0.1",
      port: 0,
    });
    await Promise.all([
      new Promise<void>((resolve) => publicServer.once("listening", resolve)),
      new Promise<void>((resolve) => privateServer.once("listening", resolve)),
    ]);
    const publicUrl = `http://127.0.0.1:${(publicServer.address() as AddressInfo).port}`;
    const privateUrl = `http://127.0.0.1:${(privateServer.address() as AddressInfo).port}`;
    const request = (url: string, key: string) =>
      fetch(url, {
        headers: {
          authorization: `Bearer ${key}`,
          "x-forwarded-host": "private",
          "x-forwarded-for": "fd00::1",
        },
      });
    try {
      expect((await request(`${publicUrl}/v1/properties`, a.apiKey)).status).toBe(401);
      expect((await request(`${privateUrl}/v1/properties`, a.apiKey)).status).toBe(200);
      expect((await request(`${privateUrl}/v1/properties/${b.propertyId}`, a.apiKey)).status).toBe(
        404,
      );
      expect((await request(`${publicUrl}/v1/properties`, b.apiKey)).status).toBe(200);
      expect((await request(`${privateUrl}/v1/properties`, b.apiKey)).status).toBe(401);
      expect((await fetch(`${privateUrl}/`)).status).toBe(404);
      expect((await fetch(`${privateUrl}/retell/llm/test`)).status).toBe(404);
      await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, row.id));
      expect((await request(`${privateUrl}/v1/properties`, a.apiKey)).status).toBe(401);
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => publicServer.close(() => resolve())),
        new Promise<void>((resolve) => privateServer.close(() => resolve())),
      ]);
    }
  });
  it("rejects a missing key, a malformed header, and an unknown key with 401", async () => {
    for (const key of [null, "", "not-a-key", "tg_live_doesnotexist", "ml_live_doesnotexist"]) {
      const res = await call(key, "GET", "/v1/properties");
      expect(res.status, `key=${String(key)}`).toBe(401);
      expect(errorOf(res.json).code).toBe("unauthorized");
    }
    const basic = await app.request("/v1/properties", {
      headers: { authorization: "Basic abc" },
    });
    expect(basic.status).toBe(401);
  });

  it("still accepts a key issued with the legacy ml_live_ prefix, until it is revoked", async () => {
    const legacy = `ml_live_${randomBytes(24).toString("base64url")}`;
    const [row] = await db
      .insert(apiKeys)
      .values({
        orgId: a.orgId,
        name: "legacy",
        prefix: legacy.slice(0, 12),
        keyHash: hashApiKey(legacy),
      })
      .returning({ id: apiKeys.id });
    const res = await call(legacy, "GET", `/v1/properties/${a.propertyId}`);
    expect(res.status).toBe(200);
    expect((await call(legacy, "GET", `/v1/properties/${b.propertyId}`)).status).toBe(404);
    await db
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(eq(apiKeys.id, row?.id ?? ""));
    expect((await call(legacy, "GET", "/v1/properties")).status).toBe(401);
  });

  it("rejects a known key's hash presented under a prefix it was not issued with", async () => {
    const renamed = `xx_live_${a.apiKey.slice(API_KEY_PREFIX.length)}`;
    await db.insert(apiKeys).values({
      orgId: a.orgId,
      name: "unknown prefix",
      prefix: renamed.slice(0, 12),
      keyHash: hashApiKey(renamed),
    });
    expect((await call(renamed, "GET", "/v1/properties")).status).toBe(401);
  });

  it("turns zod failures into the 422 validation_error body", async () => {
    const res = await call(a.apiKey, "POST", "/v1/properties", {
      name: "",
      emergencyContactPhone: "555",
    });
    expect(res.status).toBe(422);
    const err = errorOf(res.json);
    expect(err.code).toBe("validation_error");
    expect(err.message).toBe("invalid request body");
    expect(Array.isArray(err.details)).toBe(true);
    const paths = (err.details as { path: unknown[] }[]).map((i) => i.path.join("."));
    expect(paths).toEqual(expect.arrayContaining(["name", "address", "emergencyContactPhone"]));
  });

  it("names the request body, not JSON parsing, when a well-formed body fails validation", async () => {
    const bridged = createApp({
      ...deps,
      config: {
        ...deps.config,
        CONTROL_PLANE_BRIDGE_URL: "https://control.example/api/cell/lines",
        CONTROL_PLANE_BRIDGE_CREDENTIAL: `11111111-1111-4111-8111-111111111111.${Buffer.alloc(32, 1).toString("base64url")}`,
      },
    });
    const replies: Record<string, [number, unknown, unknown]> = {};
    for (const op of OPERATIONS) {
      if (!op.http?.body || op.localOnly) continue;
      const path = op.http.path.replace(/\{[^}]+\}/g, randomUUID());
      const res = await bridged.request(`/v1${path}`, {
        method: op.http.method.toUpperCase(),
        headers: {
          authorization: `Bearer ${a.apiKey}`,
          "content-type": "application/json",
          ...(op.notIdempotent ? {} : { "idempotency-key": randomUUID() }),
        },
        body: "[]",
      });
      const error = errorOf((await res.json()) as Json);
      replies[op.id] = [res.status, error.code, error.message];
    }
    const expected = Object.fromEntries(
      OPERATIONS.filter((op) => op.http?.body && !op.localOnly).map((op) => [
        op.id,
        [422, "validation_error", "invalid request body"],
      ]),
    );
    expect(Object.keys(expected)).toEqual(
      expect.arrayContaining(["lines.save-draft", "lines.publish"]),
    );
    expect(replies).toEqual(expected);
  });

  it("answers /v1 validation failures with details and /v1/lines ones with requestId and fields", async () => {
    const bridged = createApp({
      ...deps,
      config: {
        ...deps.config,
        CONTROL_PLANE_BRIDGE_URL: "https://control.example/api/cell/lines",
        CONTROL_PLANE_BRIDGE_CREDENTIAL: `11111111-1111-4111-8111-111111111111.${Buffer.alloc(32, 1).toString("base64url")}`,
      },
    });
    const send = async (method: string, path: string) => {
      const res = await bridged.request(path, {
        method,
        headers: {
          authorization: `Bearer ${a.apiKey}`,
          "content-type": "application/json",
          "idempotency-key": randomUUID(),
        },
        body: "[]",
      });
      return { status: res.status, body: (await res.json()) as Json };
    };
    const issues = [expect.objectContaining({ code: "invalid_type", path: [] })];
    expect(await send("POST", "/v1/properties")).toEqual({
      status: 422,
      body: {
        error: { code: "validation_error", message: "invalid request body", details: issues },
      },
    });
    expect(await send("PUT", `/v1/lines/${randomUUID()}/draft`)).toEqual({
      status: 422,
      body: {
        error: {
          code: "validation_error",
          message: "invalid request body",
          requestId: expect.any(String),
          fields: issues,
        },
      },
    });
  });

  it("keeps a parse failure message for a malformed JSON body", async () => {
    const res = await app.request("/v1/properties", {
      method: "POST",
      headers: { authorization: `Bearer ${a.apiKey}`, "content-type": "application/json" },
      body: "{",
    });
    expect(res.status).toBe(400);
    expect(errorOf((await res.json()) as Json)).toEqual({
      code: "http_error",
      message: "Malformed JSON in request body",
    });
  });

  it("rejects a malformed path id and query with 422", async () => {
    const malformed = await call(a.apiKey, "GET", "/v1/properties/not-a-uuid");
    expect(malformed.status).toBe(422);
    expect(errorOf(malformed.json)).toMatchObject({
      code: "validation_error",
      message: "invalid path parameter: id",
      details: [expect.objectContaining({ path: ["id"] })],
    });
    const res = await call(a.apiKey, "GET", "/v1/properties?limit=999");
    expect(res.status).toBe(422);
    expect(errorOf(res.json).message).toBe("invalid query");
  });

  it("returns 404 not_found for ids of another org and for unknown routes", async () => {
    for (const path of [
      `/v1/properties/${b.propertyId}`,
      `/v1/properties/${b.propertyId}/units`,
      `/v1/documents/${b.propertyId}`,
      `/v1/calls/${b.propertyId}`,
      `/v1/work-orders/${b.propertyId}`,
      `/v1/residents/${b.propertyId}`,
    ]) {
      const res = await call(a.apiKey, "GET", path);
      expect(res.status, path).toBe(404);
      expect(errorOf(res.json).code).toBe("not_found");
    }
    const patch = await call(a.apiKey, "PATCH", `/v1/properties/${b.propertyId}`, { name: "x" });
    expect(patch.status).toBe(404);
    const del = await call(a.apiKey, "DELETE", `/v1/properties/${b.propertyId}`);
    expect(del.status).toBe(404);
    expect((await call(a.apiKey, "GET", "/v1/nope")).status).toBe(404);
    expect(errorOf((await call(a.apiKey, "GET", "/v1/nope")).json).code).toBe("not_found");
  });

  it("serves no managed API key route on the public listener", async () => {
    for (const [method, path] of [
      ["GET", "/v1/api-keys"],
      ["POST", "/v1/api-keys"],
      ["DELETE", `/v1/api-keys/${a.orgId}`],
    ] as const) {
      const res = await call(a.apiKey, method, path, method === "POST" ? { name: "x" } : undefined);
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });

  it("never binds a phone number through the API, so an org cannot capture another's line", async () => {
    const created = await call(a.apiKey, "POST", "/v1/properties", {
      name: "Grab",
      address: "1 St",
      phoneNumber: "+15550002000",
    });
    expect(created.status).toBe(201);
    expect(created.json.phoneNumber).toBeNull();

    const onlyPhone = await call(a.apiKey, "PATCH", `/v1/properties/${a.propertyId}`, {
      phoneNumber: "+15550002000",
    });
    expect(onlyPhone.status).toBe(422);
    const patched = await call(a.apiKey, "PATCH", `/v1/properties/${a.propertyId}`, {
      name: "Maple Court",
      phoneNumber: "+15550002000",
    });
    expect(patched.status).toBe(200);
    expect(patched.json.phoneNumber).toBe("+15550001000");

    const routed = await deps.callStore.findPropertyByPhone("+15550002000");
    expect(routed?.id).toBe(b.propertyId);
  });

  it("rejects an empty PATCH, or one naming only unknown fields, with 422 on every PATCH route", async () => {
    const resident = await call(a.apiKey, "POST", "/v1/residents", { name: "Pat" });
    const workOrder = await call(a.apiKey, "POST", "/v1/work-orders", {
      propertyId: a.propertyId,
      title: "x",
    });
    const endpoint = await call(a.apiKey, "POST", "/v1/webhook-endpoints", {
      url: "https://pm.example/hooks",
      events: ["call.completed"],
    });
    for (const path of [
      `/v1/properties/${a.propertyId}`,
      `/v1/residents/${idOf(resident.json)}`,
      `/v1/work-orders/${idOf(workOrder.json)}`,
      `/v1/webhook-endpoints/${idOf(endpoint.json)}`,
    ]) {
      for (const body of [{}, { bogus: 1 }]) {
        const res = await call(a.apiKey, "PATCH", path, body);
        expect(res.status, `${path} ${JSON.stringify(body)}`).toBe(422);
        expect(errorOf(res.json).code).toBe("validation_error");
        expect(errorOf(res.json).details).toEqual([
          expect.objectContaining({ path: [], message: "at least one field is required" }),
        ]);
      }
    }
  });

  it("returns 400 bad_request for an invalid cursor", async () => {
    const res = await call(a.apiKey, "GET", "/v1/properties?cursor=garbage");
    expect(res.status).toBe(400);
    expect(errorOf(res.json)).toEqual({ code: "bad_request", message: "invalid cursor" });
  });

  it("rejects a body without a JSON content type with 415", async () => {
    const res = await app.request("/v1/properties", {
      method: "POST",
      headers: { authorization: `Bearer ${a.apiKey}` },
      body: "name=x",
    });
    expect(res.status).toBe(415);
  });

  it("echoes a request id header on every response", async () => {
    const res = await call(null, "GET", "/healthz");
    expect(res.headers.get("x-request-id")).toMatch(/[0-9a-f-]{36}/);
  });
});

describe("properties", () => {
  it("creates, reads, updates and deletes within the org", async () => {
    const created = await call(a.apiKey, "POST", "/v1/properties", {
      name: "Oak Villas",
      address: "2 Oak St",
      notes: null,
    });
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({
      orgId: a.orgId,
      name: "Oak Villas",
      phoneNumber: null,
      timezone: "America/New_York",
      emergencyContactPhone: null,
      notes: null,
    });
    expect(typeof created.json.createdAt).toBe("string");
    const id = idOf(created.json);

    const fetched = await call(a.apiKey, "GET", `/v1/properties/${id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.json).toEqual(created.json);

    const patched = await call(a.apiKey, "PATCH", `/v1/properties/${id}`, {
      notes: "Gate code 1234",
    });
    expect(patched.status).toBe(200);
    expect(patched.json).toMatchObject({ notes: "Gate code 1234" });

    expect((await call(b.apiKey, "GET", `/v1/properties/${id}`)).status).toBe(404);

    const deleted = await call(a.apiKey, "DELETE", `/v1/properties/${id}`);
    expect(deleted.status).toBe(204);
    expect(deleted.text).toBe("");
    expect((await call(a.apiKey, "GET", `/v1/properties/${id}`)).status).toBe(404);
  });

  it("reads and changes the fire safety sentence setting", async () => {
    const path = `/v1/properties/${a.propertyId}`;
    expect((await call(a.apiKey, "GET", path)).json).toMatchObject({
      fireSafetyNoticeEnabled: true,
      fireSafetyNoticeText: null,
    });
    const created = await call(a.apiKey, "POST", "/v1/properties", {
      name: "Birch Court",
      address: "9 Birch St",
      fireSafetyNoticeEnabled: false,
    });
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({
      fireSafetyNoticeEnabled: false,
      fireSafetyNoticeText: null,
    });

    const off = await call(a.apiKey, "PATCH", path, { fireSafetyNoticeEnabled: false });
    expect(off.status).toBe(200);
    expect(off.json).toMatchObject({ fireSafetyNoticeEnabled: false, fireSafetyNoticeText: null });

    const wording = "If there is any smoke, get out now. Then call 911.";
    const custom = await call(a.apiKey, "PATCH", path, {
      fireSafetyNoticeEnabled: true,
      fireSafetyNoticeText: `  ${wording} `,
    });
    expect(custom.status).toBe(200);
    expect((await call(a.apiKey, "GET", path)).json).toMatchObject({
      fireSafetyNoticeEnabled: true,
      fireSafetyNoticeText: wording,
    });

    for (const bad of [
      "",
      "   ",
      `${"a".repeat(200)}.`,
      "Leave now. Call 911. Do not wait.",
      "Leave now",
      "Leave now.\nCall 911.",
      "<speak>Leave now.</speak>",
      7,
    ]) {
      const refused = await call(a.apiKey, "PATCH", path, { fireSafetyNoticeText: bad });
      expect(refused.status, JSON.stringify(bad)).toBe(422);
      expect(errorOf(refused.json).code).toBe("validation_error");
    }
    expect((await call(a.apiKey, "PATCH", path, { fireSafetyNoticeEnabled: "no" })).status).toBe(
      422,
    );
    expect((await call(a.apiKey, "GET", path)).json).toMatchObject({
      fireSafetyNoticeText: wording,
    });

    const reset = await call(a.apiKey, "PATCH", path, { fireSafetyNoticeText: null });
    expect(reset.json).toMatchObject({ fireSafetyNoticeEnabled: true, fireSafetyNoticeText: null });

    const readKey = `tg_live_${randomBytes(24).toString("base64url")}`;
    await db.insert(apiKeys).values({
      orgId: a.orgId,
      name: "read only",
      prefix: readKey.slice(0, 12),
      keyHash: hashApiKey(readKey),
      scopes: ["read"],
    });
    expect((await call(readKey, "GET", path)).json).toMatchObject({
      fireSafetyNoticeEnabled: true,
    });
    expect((await call(readKey, "PATCH", path, { fireSafetyNoticeEnabled: false })).status).toBe(
      403,
    );
  });

  it("paginates newest first with an opaque cursor and never leaks across orgs", async () => {
    const ids: string[] = [a.propertyId];
    for (const n of [1, 2]) {
      const res = await call(a.apiKey, "POST", "/v1/properties", {
        name: `P${n}`,
        address: `${n} St`,
      });
      ids.push(idOf(res.json));
    }
    const first = await call(a.apiKey, "GET", "/v1/properties?limit=2");
    expect(first.status).toBe(200);
    const page1 = first.json.items as Json[];
    expect(page1).toHaveLength(2);
    expect(first.json.nextCursor).toEqual(expect.any(String));

    const second = await call(
      a.apiKey,
      "GET",
      `/v1/properties?limit=2&cursor=${encodeURIComponent(first.json.nextCursor as string)}`,
    );
    expect(second.status).toBe(200);
    const page2 = second.json.items as Json[];
    expect(page2).toHaveLength(1);
    expect(second.json.nextCursor).toBeNull();

    const seen = [...page1, ...page2].map(idOf);
    expect(new Set(seen).size).toBe(3);
    expect(seen.sort()).toEqual([...ids].sort());
    expect(seen).not.toContain(b.propertyId);
  });
});

describe("units and residents", () => {
  it("creates units under an owned property, rejects duplicates, lists by label", async () => {
    const u1 = await call(a.apiKey, "POST", `/v1/properties/${a.propertyId}/units`, {
      label: "2B",
    });
    expect(u1.status).toBe(201);
    expect(u1.json).toMatchObject({ propertyId: a.propertyId, label: "2B" });
    const dupe = await call(a.apiKey, "POST", `/v1/properties/${a.propertyId}/units`, {
      label: "2B",
    });
    expect(dupe.status).toBe(409);
    await call(a.apiKey, "POST", `/v1/properties/${a.propertyId}/units`, { label: "1A" });

    const list = await call(a.apiKey, "GET", `/v1/properties/${a.propertyId}/units`);
    expect(list.status).toBe(200);
    expect((list.json.items as Json[]).map((u) => u.label)).toEqual(["1A", "2B"]);

    const other = await call(b.apiKey, "POST", `/v1/properties/${a.propertyId}/units`, {
      label: "9Z",
    });
    expect(other.status).toBe(404);
  });

  it("validates resident input and unit ownership, then supports CRUD and filtered lists", async () => {
    const unit = await call(a.apiKey, "POST", `/v1/properties/${a.propertyId}/units`, {
      label: "3C",
    });
    const unitId = idOf(unit.json);
    const foreignUnit = await call(b.apiKey, "POST", `/v1/properties/${b.propertyId}/units`, {
      label: "1A",
    });

    const badPhone = await call(a.apiKey, "POST", "/v1/residents", {
      name: "Pat",
      phone: "5551234",
    });
    expect(badPhone.status).toBe(422);

    const crossOrg = await call(a.apiKey, "POST", "/v1/residents", {
      name: "Pat",
      unitId: idOf(foreignUnit.json),
    });
    expect(crossOrg.status).toBe(422);
    expect(errorOf(crossOrg.json).details).toEqual([
      { path: ["unitId"], message: "unit not found in this organization" },
    ]);

    const created = await call(a.apiKey, "POST", "/v1/residents", {
      name: "Pat Lee",
      phone: "+15550004000",
      email: "pat@example.com",
      unitId,
    });
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ orgId: a.orgId, unitId, phone: "+15550004000" });
    const residentId = idOf(created.json);
    await call(a.apiKey, "POST", "/v1/residents", { name: "No Unit" });

    const byUnit = await call(a.apiKey, "GET", `/v1/residents?unitId=${unitId}`);
    expect((byUnit.json.items as Json[]).map(idOf)).toEqual([residentId]);
    const byProperty = await call(a.apiKey, "GET", `/v1/residents?propertyId=${a.propertyId}`);
    expect((byProperty.json.items as Json[]).map(idOf)).toEqual([residentId]);
    const all = await call(a.apiKey, "GET", "/v1/residents");
    expect(all.json.items).toHaveLength(2);
    expect((await call(b.apiKey, "GET", "/v1/residents")).json.items).toHaveLength(0);

    const patched = await call(a.apiKey, "PATCH", `/v1/residents/${residentId}`, {
      unitId: null,
      email: null,
    });
    expect(patched.status).toBe(200);
    expect(patched.json).toMatchObject({ unitId: null, email: null, name: "Pat Lee" });

    expect((await call(b.apiKey, "GET", `/v1/residents/${residentId}`)).status).toBe(404);
    expect((await call(a.apiKey, "DELETE", `/v1/residents/${residentId}`)).status).toBe(204);
    expect((await call(a.apiKey, "GET", `/v1/residents/${residentId}`)).status).toBe(404);
  });
});

describe("documents", () => {
  it("creates, lists without content, reads with content, replaces, searches and deletes", async () => {
    const foreign = await call(a.apiKey, "POST", "/v1/documents", {
      title: "x",
      content: "y",
      propertyId: b.propertyId,
    });
    expect(foreign.status).toBe(422);

    const created = await call(a.apiKey, "POST", "/v1/documents", {
      propertyId: a.propertyId,
      title: "Maintenance policy",
      kind: "policy",
      content:
        "Water heater failures are the landlord's responsibility.\n\nTenants replace light bulbs.",
    });
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ orgId: a.orgId, kind: "policy" });
    const id = idOf(created.json);
    await call(a.apiKey, "POST", "/v1/documents", {
      title: "Org-wide FAQ",
      content: "Rent is due.",
    });

    const list = await call(a.apiKey, "GET", "/v1/documents");
    expect(list.status).toBe(200);
    expect(list.json.items).toHaveLength(2);
    for (const item of list.json.items as Json[]) expect(item).not.toHaveProperty("content");
    const scoped = await call(a.apiKey, "GET", `/v1/documents?propertyId=${a.propertyId}`);
    expect((scoped.json.items as Json[]).map(idOf)).toEqual([id]);

    const fetched = await call(a.apiKey, "GET", `/v1/documents/${id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.json.content).toContain("Water heater");

    const search = await call(a.apiKey, "POST", "/v1/documents/search", {
      query: "water heater broken",
      propertyId: a.propertyId,
    });
    expect(search.status).toBe(200);
    const hits = search.json.hits as Json[];
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ documentId: id, documentTitle: "Maintenance policy" });
    expect(
      (await call(b.apiKey, "POST", "/v1/documents/search", { query: "water" })).json.hits,
    ).toEqual([]);

    const replaced = await call(a.apiKey, "PUT", `/v1/documents/${id}`, {
      title: "Vendors",
      kind: "vendor_list",
      content: "Electrician: Volt Co.",
    });
    expect(replaced.status).toBe(200);
    expect(replaced.json).toMatchObject({ title: "Vendors", propertyId: null });
    const stale = await call(a.apiKey, "POST", "/v1/documents/search", { query: "water heater" });
    expect(stale.json.hits).toEqual([]);

    expect(
      (await call(b.apiKey, "PUT", `/v1/documents/${id}`, { title: "t", content: "c" })).status,
    ).toBe(404);
    expect((await call(b.apiKey, "DELETE", `/v1/documents/${id}`)).status).toBe(404);
    expect((await call(a.apiKey, "DELETE", `/v1/documents/${id}`)).status).toBe(204);
    expect((await call(a.apiKey, "GET", `/v1/documents/${id}`)).status).toBe(404);
  });

  it("stores no document when indexing its chunks fails", async () => {
    sqlite.exec(
      "create temp trigger refuse_chunks before insert on document_chunks begin select raise(abort, 'chunk refused'); end",
    );
    try {
      const created = await call(a.apiKey, "POST", "/v1/documents", {
        title: "Maintenance policy",
        kind: "policy",
        content: "Water heater failures are the landlord's responsibility.",
      });
      expect(created.status).toBe(500);
    } finally {
      sqlite.exec("drop trigger refuse_chunks");
    }
    const stored = await db.select().from(documents).where(eq(documents.orgId, a.orgId));
    expect(stored.map((document) => document.title)).toEqual([]);
  });
});

describe("calls", () => {
  it("says who selected each workflow switch", async () => {
    const [row] = await db
      .insert(calls)
      .values({
        orgId: a.orgId,
        propertyId: a.propertyId,
        providerCallId: "switch-selectors",
        twilioCallSid: "switch-selectors",
        fromNumber: "+15550004000",
        toNumber: "+15550001000",
      })
      .returning();
    if (!row) throw new Error("no call");
    await db.insert(callWorkflowSwitches).values([
      { callId: row.id, seq: 0, fromWorkflowId: null, toWorkflowId: "tours", turnIndex: 2 },
      {
        callId: row.id,
        seq: 1,
        fromWorkflowId: "tours",
        toWorkflowId: "inquiry",
        turnIndex: 4,
        selectedBy: "router",
      },
    ]);
    expect((await call(a.apiKey, "GET", `/v1/calls/${row.id}`)).json.workflowSwitches).toEqual([
      expect.objectContaining({ toWorkflowId: "tours", selectedBy: null }),
      expect.objectContaining({ toWorkflowId: "inquiry", selectedBy: "router" }),
    ]);
  });

  it("returns stored model requests and tool durations on HTTP, MCP and local CLI, and clears them after 30 days", async () => {
    const [row] = await db
      .insert(calls)
      .values({
        orgId: a.orgId,
        propertyId: a.propertyId,
        providerCallId: "model-requests",
        twilioCallSid: "model-requests",
        fromNumber: "+15550004000",
        toNumber: "+15550001000",
      })
      .returning();
    if (!row) throw new Error("no call");
    const store = new CallStore(db);
    const request = {
      responseId: 2,
      iteration: 0,
      purpose: "answer" as const,
      raceId: null,
      used: true,
      model: "claude-sonnet-5-5",
      workflowId: "tours",
      startedAt: new Date("2026-11-17T10:00:00.000Z"),
      startMs: 40,
      firstEventMs: 610,
      firstTextMs: null,
      endMs: 900,
      outcome: "ok" as const,
      stopReason: "tool_use",
      retries: 0,
      spokenChars: null,
      inputTokens: 40,
      outputTokens: 12,
      cacheReadTokens: 5000,
      cacheWriteTokens: 0,
      usageStatus: "complete" as const,
      providerRequestId: "req_model_requests",
    };
    await store.recordModelRequest(row.id, request);
    await store.appendTurn(row.id, {
      role: "tool",
      content: "Private tool result",
      toolName: "tour_availability",
      toolInput: { day: "private day" },
      toolOutput: { output: "Private tool result", isError: false },
      durationMs: 6100,
    });
    const http = (await call(a.apiKey, "GET", `/v1/calls/${row.id}`)).json;
    expect(http.modelRequests).toEqual([{ ...request, startedAt: "2026-11-17T10:00:00.000Z" }]);
    expect(http.turns).toEqual([
      expect.objectContaining({ toolName: "tour_availability", durationMs: 6100 }),
    ]);
    const operation = operationById("call.get");
    if (!operation) throw new Error("call.get missing");
    for (const surface of ["cli-local", "mcp"] as const) {
      const detail = await runOperation(
        operation,
        { id: row.id },
        {
          db,
          config: deps.config,
          log: deps.log,
          services: { triage: deps.triage, metrics: deps.metrics, pmsRegistry: deps.pmsRegistry },
          actor: { surface, orgId: a.orgId, keyId: null, scopes: ["read"], propertyIds: null },
        },
      );
      expect(detail).toMatchObject({ status: 200, body: { modelRequests: http.modelRequests } });
    }
    const endedAt = new Date("2026-11-01T00:00:00.000Z");
    await db.update(calls).set({ endedAt }).where(eq(calls.id, row.id));
    expect(
      await clearOldCallTimings(
        db,
        new Date(endedAt.getTime() + OPERATIONAL_DETAIL_RETENTION_MS - 1),
      ),
    ).toBe(false);
    expect(
      await clearOldCallTimings(db, new Date(endedAt.getTime() + OPERATIONAL_DETAIL_RETENTION_MS)),
    ).toBe(true);
    expect(
      await clearOldCallTimings(db, new Date(endedAt.getTime() + OPERATIONAL_DETAIL_RETENTION_MS)),
    ).toBe(false);
    const cleared = (await call(a.apiKey, "GET", `/v1/calls/${row.id}`)).json;
    expect(cleared.modelRequests).toEqual([]);
    expect(cleared.turns).toEqual([
      expect.objectContaining({ toolName: "tour_availability", durationMs: null }),
    ]);
  });

  it("exposes review actions and logs only committed transitions", async () => {
    const [row] = await db
      .insert(calls)
      .values({
        orgId: a.orgId,
        propertyId: a.propertyId,
        providerCallId: "review-actions",
        twilioCallSid: "review-actions",
        fromNumber: "+15550004000",
        toNumber: "+15550001000",
      })
      .returning();
    if (!row) throw new Error("no call");
    const info = vi.spyOn(deps.log, "info");
    const fields = {
      reviewAllowedEvents: ["markReviewed", "markUnreviewed"],
      reviewRefusalReason: null,
    };
    try {
      expect((await call(a.apiKey, "GET", "/v1/calls")).json.items).toEqual([
        expect.objectContaining(fields),
      ]);
      expect((await call(a.apiKey, "GET", `/v1/calls/${row.id}`)).json.call).toMatchObject(fields);
      sqlite.exec(
        `create trigger fail_review_audit before insert on audit_log when new.operation_id = 'call.review' begin select raise(abort, 'test rollback'); end`,
      );
      const failed = await call(a.apiKey, "PATCH", `/v1/calls/${row.id}/review`, {
        reviewState: "reviewed",
      });
      expect(failed.status).toBe(500);
      sqlite.exec("drop trigger fail_review_audit");
      expect(info.mock.calls.filter((args) => args[1] === "call review transitioned")).toHaveLength(
        0,
      );
      expect((await call(a.apiKey, "GET", `/v1/calls/${row.id}`)).json.call).toMatchObject({
        reviewState: "unreviewed",
      });
      const response = await app.request(`/v1/calls/${row.id}/review`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${a.apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "review-log",
        },
        body: JSON.stringify({ reviewState: "reviewed" }),
      });
      expect(await response.json()).toMatchObject(fields);
      await app.request(`/v1/calls/${row.id}/review`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${a.apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "review-log",
        },
        body: JSON.stringify({ reviewState: "reviewed" }),
      });
      await call(a.apiKey, "PATCH", `/v1/calls/${row.id}/review`, { reviewState: "reviewed" });
      expect(info.mock.calls.filter((args) => args[1] === "call review transitioned")).toEqual([
        [
          expect.objectContaining({
            machine: "call-review",
            id: row.id,
            from: "unreviewed",
            event: "markReviewed",
            to: "reviewed",
          }),
          "call review transitioned",
        ],
      ]);
    } finally {
      sqlite.exec("drop trigger if exists fail_review_audit");
      info.mockRestore();
    }
  });

  it("replays legacy review responses without adding new fields", async () => {
    const [row] = await db
      .insert(calls)
      .values({
        orgId: a.orgId,
        propertyId: a.propertyId,
        providerCallId: "legacy-review",
        twilioCallSid: "legacy-review",
        fromNumber: "+15550004000",
        toNumber: "+15550001000",
      })
      .returning();
    if (!row) throw new Error("no call");
    const request = () =>
      app.request(`/v1/calls/${row.id}/review`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${a.apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "legacy-review",
        },
        body: JSON.stringify({ reviewState: "reviewed" }),
      });
    const first = await request();
    const legacy = (await first.json()) as Json;
    delete legacy.reviewAllowedEvents;
    delete legacy.reviewRefusalReason;
    await db
      .update(idempotencyKeys)
      .set({ response: JSON.stringify(legacy) })
      .where(eq(idempotencyKeys.key, "legacy-review"));
    expect(await (await request()).json()).toEqual(legacy);
  });

  it("preserves reversible review updates, no-ops and 24-hour idempotency", async () => {
    const [row] = await db
      .insert(calls)
      .values({
        orgId: a.orgId,
        propertyId: a.propertyId,
        providerCallId: "review-characterization",
        twilioCallSid: "review-characterization",
        fromNumber: "+15550004000",
        toNumber: "+15550001000",
      })
      .returning();
    if (!row) throw new Error("no call");
    const path = `/v1/calls/${row.id}/review`;
    const patch = async (reviewState: string, key?: string) => {
      const res = await app.request(path, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${a.apiKey}`,
          "content-type": "application/json",
          ...(key ? { "idempotency-key": key } : {}),
        },
        body: JSON.stringify({ reviewState }),
      });
      return { status: res.status, body: (await res.json()) as Json };
    };
    const initial = await patch("unreviewed");
    expect(initial.body.updatedAt).toBe(row.updatedAt.toISOString());
    const before = Date.now();
    const reviewed = await patch("reviewed", "review-key");
    expect(reviewed).toMatchObject({ status: 200, body: { reviewState: "reviewed" } });
    const stored = await db.query.idempotencyKeys.findFirst({
      where: eq(idempotencyKeys.key, "review-key"),
    });
    expect(stored?.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 24 * 60 * 60 * 1000);
    expect(stored?.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60 * 1000);
    expect((await patch("reviewed")).body.updatedAt).toBe(reviewed.body.updatedAt);
    expect((await patch("unreviewed")).body.reviewState).toBe("unreviewed");
    expect(await patch("reviewed", "review-key")).toEqual(reviewed);
    expect((await call(a.apiKey, "GET", `/v1/calls/${row.id}`)).json.call).toMatchObject({
      reviewState: "unreviewed",
    });
    expect((await patch("unreviewed", "review-key")).status).toBe(422);
    await db
      .update(idempotencyKeys)
      .set({ expiresAt: new Date(0) })
      .where(eq(idempotencyKeys.key, "review-key"));
    expect((await patch("reviewed", "review-key")).body.reviewState).toBe("reviewed");
  });

  it("lists with filters and returns ordered turns, triages and work orders in detail", async () => {
    const [row] = await db
      .insert(calls)
      .values({
        orgId: a.orgId,
        propertyId: a.propertyId,
        twilioCallSid: "CA1",
        providerCallId: "CA1",
        fromNumber: "+15550004000",
        toNumber: "+15550001000",
        status: "completed",
        triageStatus: "pending",
      })
      .returning();
    if (!row) throw new Error("no call");
    await deps.callStore.appendTurn(row.id, { role: "caller", content: "No hot water." });
    await deps.callStore.appendTurn(row.id, { role: "agent", content: "I will log that." });
    await db.insert(calls).values({
      orgId: b.orgId,
      propertyId: b.propertyId,
      twilioCallSid: "CA2",
      providerCallId: "CA2",
      fromNumber: "+15550005000",
      toNumber: "+15550002000",
    });
    expect((await call(a.apiKey, "GET", "/v1/calls")).json.items).toEqual([
      expect.objectContaining({
        id: row.id,
        status: "completed",
        severity: null,
        reviewState: "unreviewed",
      }),
    ]);
    expect(
      (await call(a.apiKey, "PATCH", `/v1/calls/${row.id}/review`, { reviewState: "reviewed" }))
        .status,
    ).toBe(200);
    const [triage] = await db
      .insert(triages)
      .values({
        orgId: a.orgId,
        callId: row.id,
        propertyId: a.propertyId,
        category: "plumbing",
        urgency: "urgent",
        responsibility: "landlord",
        summary: "No hot water",
        recommendedAction: "Dispatch plumber",
        requiresVendor: true,
        vendorTrade: "plumber",
        citations: [],
        confidence: 0.9,
        model: "test",
        raw: { internalModelInput: "synthetic-call-triage-private" },
      })
      .returning();
    if (!triage) throw new Error("no triage");
    await db.update(calls).set({ triageStatus: "completed" }).where(eq(calls.id, row.id));
    await db.insert(triages).values({ ...triage, id: crypto.randomUUID(), urgency: "routine" });
    const wo = await call(a.apiKey, "POST", "/v1/work-orders", {
      propertyId: a.propertyId,
      title: "Water heater",
    });

    const list = await call(a.apiKey, "GET", "/v1/calls?status=completed&triageStatus=completed");
    expect(list.status).toBe(200);
    expect((list.json.items as Json[]).map(idOf)).toEqual([row.id]);
    expect((list.json.items as Json[])[0]).toMatchObject({
      severity: "urgent",
      reviewState: "reviewed",
    });
    expect(
      (await call(b.apiKey, "PATCH", `/v1/calls/${row.id}/review`, { reviewState: "reviewed" }))
        .status,
    ).toBe(404);
    expect(
      (await call(a.apiKey, "PATCH", `/v1/calls/${row.id}/review`, { reviewState: "invalid" }))
        .status,
    ).toBe(422);
    expect(
      (await call(a.apiKey, "PATCH", `/v1/calls/${row.id}/review`, { reviewState: "reviewed" }))
        .json,
    ).toMatchObject({ reviewState: "reviewed" });
    expect((await call(a.apiKey, "GET", "/v1/calls?reviewState=unreviewed")).json.items).toEqual(
      [],
    );
    expect((await call(a.apiKey, "GET", "/v1/calls?reviewState=reviewed")).json.items).toEqual([
      expect.objectContaining({ id: row.id, severity: "urgent" }),
    ]);
    await db.insert(triages).values({ ...triage, id: crypto.randomUUID(), urgency: "emergency" });
    expect((await call(a.apiKey, "GET", "/v1/calls?reviewState=reviewed")).json.items).toEqual([
      expect.objectContaining({ id: row.id, severity: "emergency", reviewState: "reviewed" }),
    ]);
    expect((await call(a.apiKey, "GET", "/v1/calls?status=failed")).json.items).toEqual([]);
    expect((await call(b.apiKey, "GET", "/v1/calls")).json.items).toEqual([
      expect.objectContaining({ severity: null, reviewState: "unreviewed" }),
    ]);

    const detail = await call(a.apiKey, "GET", `/v1/calls/${row.id}`);
    expect(detail.status).toBe(200);
    expect(detail.json.call).toMatchObject({
      id: row.id,
      status: "completed",
      twilioCallSid: "CA1",
    });
    expect((detail.json.turns as Json[]).map((t) => [t.seq, t.role])).toEqual([
      [0, "caller"],
      [1, "agent"],
    ]);
    expect(detail.json.triages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: triage.id, confidence: 0.9, callId: row.id }),
      ]),
    );
    for (const item of detail.json.triages as Json[]) {
      expect(item).not.toHaveProperty("raw");
      expect(item).toMatchObject({ category: "plumbing", recommendedAction: "Dispatch plumber" });
    }
    expect(detail.text).not.toContain("synthetic-call-triage-private");
    expect(detail.json.workOrders).toEqual([]);
    expect(wo.status).toBe(201);
    expect((await call(b.apiKey, "GET", `/v1/calls/${row.id}`)).status).toBe(404);
  });
});

describe("work orders", () => {
  it("replays responses recorded before lifecycle choices existed", async () => {
    const key = "legacy-work-order-response";
    const request = () =>
      app.request("/v1/work-orders", {
        method: "POST",
        headers: {
          authorization: `Bearer ${a.apiKey}`,
          "content-type": "application/json",
          "idempotency-key": key,
        },
        body: JSON.stringify({ propertyId: a.propertyId, title: "Legacy replay" }),
      });
    const first = await request();
    expect(first.status).toBe(201);
    const saved = (await first.json()) as Record<string, unknown>;
    delete saved.allowedEvents;
    delete saved.refusalReason;
    await db
      .update(idempotencyKeys)
      .set({ response: JSON.stringify(saved) })
      .where(eq(idempotencyKeys.key, key));
    const replay = await request();
    expect(replay.status).toBe(201);
    const replayBody = await replay.json();
    expect(replayBody).toEqual(saved);
    expect(WorkOrderApiSchema.safeParse(replayBody).success).toBe(true);
  });

  it("logs committed transitions once and does not log replays or rollbacks", async () => {
    const created = await call(a.apiKey, "POST", "/v1/work-orders", {
      propertyId: a.propertyId,
      title: "Transition logging",
    });
    const id = idOf(created.json);
    const [key] = await db.select().from(apiKeys).where(eq(apiKeys.orgId, a.orgId));
    expect(key).toBeDefined();
    const log = vi.spyOn(deps.log, "info");
    const patch = (status: string, key: string) =>
      app.request(`/v1/work-orders/${id}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${a.apiKey}`,
          "content-type": "application/json",
          "idempotency-key": key,
        },
        body: JSON.stringify({ status }),
      });
    try {
      expect((await patch("assigned", "work-order-log-replay")).status).toBe(200);
      expect((await patch("assigned", "work-order-log-replay")).status).toBe(200);
      sqlite.exec(
        "CREATE TRIGGER test_reject_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'test rollback'); END",
      );
      expect((await patch("resolved", "work-order-log-rollback")).status).toBe(500);
      const transitions = log.mock.calls.filter((args) => args[1] === "lifecycle transition");
      expect(transitions).toHaveLength(1);
      expect(transitions[0]?.[0]).toMatchObject({
        machine: "work-order",
        id,
        from: "open",
        event: "set_assigned",
        to: "assigned",
        orgId: a.orgId,
        actor: key?.id,
      });
      const [row] = await db.select().from(workOrders).where(eq(workOrders.id, id));
      expect(row?.status).toBe("assigned");
    } finally {
      sqlite.exec("DROP TRIGGER IF EXISTS test_reject_audit");
      log.mockRestore();
    }
  });

  it("includes operator lifecycle choices in work order responses", async () => {
    const created = await call(a.apiKey, "POST", "/v1/work-orders", {
      propertyId: a.propertyId,
      title: "Lifecycle choices",
    });
    expect(created.json.allowedEvents).toEqual([
      "set_open",
      "set_assigned",
      "set_in_progress",
      "set_resolved",
      "set_canceled",
    ]);
    expect(created.json.refusalReason).toBeNull();
  });

  it("accepts every status from every current status", async () => {
    const statuses = ["open", "assigned", "in_progress", "resolved", "canceled"] as const;
    const created = await call(a.apiKey, "POST", "/v1/work-orders", {
      propertyId: a.propertyId,
      title: "Status characterization",
    });
    expect(created.status).toBe(201);
    const path = `/v1/work-orders/${idOf(created.json)}`;
    for (const from of statuses) {
      for (const to of statuses) {
        expect((await call(a.apiKey, "PATCH", path, { status: from })).status).toBe(200);
        const response = await call(a.apiKey, "PATCH", path, { status: to });
        expect(response.status, `${from} to ${to}`).toBe(200);
        expect(response.json.status).toBe(to);
      }
    }
  });

  it("pages emergency ordering with filters and equal timestamps", async () => {
    await db.insert(workOrders).values([
      {
        orgId: a.orgId,
        propertyId: a.propertyId,
        title: "one",
        description: "",
        priority: "emergency",
        createdAt: new Date(1000),
      },
      {
        orgId: a.orgId,
        propertyId: a.propertyId,
        title: "two",
        description: "",
        priority: "emergency",
        createdAt: new Date(1000),
      },
      {
        orgId: a.orgId,
        propertyId: a.propertyId,
        title: "excluded",
        description: "",
        priority: "routine",
        createdAt: new Date(2000),
      },
    ]);
    const path = `/v1/work-orders?sort=emergency-first&priority=emergency&propertyId=${a.propertyId}&limit=1`;
    const first = await call(a.apiKey, "GET", path);
    const second = await call(
      a.apiKey,
      "GET",
      `${path}&cursor=${encodeURIComponent(first.json.nextCursor as string)}`,
    );
    const ids = [...(first.json.items as Json[]), ...(second.json.items as Json[])].map(idOf);
    expect(new Set(ids).size).toBe(2);
    expect(second.json.nextCursor).toBeNull();
    expect(
      (
        await call(
          a.apiKey,
          "GET",
          `${path}&cursor=${encodeURIComponent(`${first.json.nextCursor}=`)}`,
        )
      ).status,
    ).toBe(400);
  });

  it("orders emergencies and open items across pages without crossing organizations", async () => {
    const rows = await db
      .insert(workOrders)
      .values([
        {
          orgId: a.orgId,
          propertyId: a.propertyId,
          title: "old emergency",
          description: "",
          priority: "emergency",
          createdAt: new Date(1000),
        },
        {
          orgId: a.orgId,
          propertyId: a.propertyId,
          title: "new open",
          description: "",
          priority: "routine",
          createdAt: new Date(3000),
        },
        {
          orgId: a.orgId,
          propertyId: a.propertyId,
          title: "new closed",
          description: "",
          priority: "routine",
          status: "resolved",
          createdAt: new Date(4000),
        },
        {
          orgId: b.orgId,
          propertyId: b.propertyId,
          title: "other emergency",
          description: "",
          priority: "emergency",
          createdAt: new Date(5000),
        },
      ])
      .returning();
    const newest = await call(a.apiKey, "GET", "/v1/work-orders?limit=1");
    expect((newest.json.items as Array<{ title: string }>)[0]?.title).toBe("new closed");
    const titles: string[] = [];
    let cursor: string | null = null;
    do {
      const response = await call(
        a.apiKey,
        "GET",
        `/v1/work-orders?sort=emergency-first&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      expect(response.status).toBe(200);
      titles.push(...(response.json.items as Array<{ title: string }>).map((item) => item.title));
      cursor = response.json.nextCursor as string | null;
    } while (cursor);
    expect(titles).toEqual(["old emergency", "new open", "new closed"]);
    expect(rows).toHaveLength(4);
    expect(
      (
        await call(
          a.apiKey,
          "GET",
          `/v1/work-orders?sort=emergency-first&cursor=${newest.json.nextCursor}`,
        )
      ).status,
    ).toBe(400);
  });
  it("validates references, creates, filters, patches status and external ref", async () => {
    const bad = await call(a.apiKey, "POST", "/v1/work-orders", {
      propertyId: b.propertyId,
      title: "x",
    });
    expect(bad.status).toBe(422);
    expect(errorOf(bad.json).details).toEqual([
      { path: ["propertyId"], message: "property not found in this organization" },
    ]);
    const badUnit = await call(a.apiKey, "POST", "/v1/work-orders", {
      propertyId: a.propertyId,
      unitId: a.propertyId,
      title: "x",
    });
    expect(badUnit.status).toBe(422);

    const created = await call(a.apiKey, "POST", "/v1/work-orders", {
      propertyId: a.propertyId,
      title: "Leaking faucet",
      description: "Kitchen sink drips",
      priority: "routine",
      category: "plumbing",
    });
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({
      status: "open",
      priority: "routine",
      category: "plumbing",
      callId: null,
      triageId: null,
      externalRef: null,
    });
    const id = idOf(created.json);
    await call(a.apiKey, "POST", "/v1/work-orders", {
      propertyId: a.propertyId,
      title: "Sparks",
      priority: "emergency",
    });

    const urgent = await call(a.apiKey, "GET", "/v1/work-orders?priority=emergency");
    expect((urgent.json.items as Json[]).map((w) => w.title)).toEqual(["Sparks"]);
    expect((await call(a.apiKey, "GET", "/v1/work-orders?status=open")).json.items).toHaveLength(2);
    expect((await call(b.apiKey, "GET", "/v1/work-orders")).json.items).toHaveLength(0);

    const patched = await call(a.apiKey, "PATCH", `/v1/work-orders/${id}`, {
      status: "assigned",
      externalRef: "PM-42",
    });
    expect(patched.status).toBe(200);
    expect(patched.json).toMatchObject({ status: "assigned", externalRef: "PM-42" });
    expect((await call(a.apiKey, "GET", `/v1/work-orders/${id}`)).json.externalRef).toBe("PM-42");
    expect(
      (await call(a.apiKey, "PATCH", `/v1/work-orders/${id}`, { status: "nope" })).status,
    ).toBe(422);
    expect(
      (await call(b.apiKey, "PATCH", `/v1/work-orders/${id}`, { status: "resolved" })).status,
    ).toBe(404);
  });
});

describe("triage", () => {
  const result: TriageResult = {
    category: "hvac",
    urgency: "urgent",
    responsibility: "landlord",
    summary: "AC not cooling",
    recommendedAction: "Dispatch HVAC tech",
    requiresVendor: true,
    vendorTrade: "hvac",
    citations: [],
    confidence: 0.85,
    workOrderTitle: "Repair AC",
    model: "test-model",
    raw: { tool: "submit_triage", internalModelInput: "synthetic-standalone-triage-private" },
  };

  it("limits scoped triage to authorized property documents", async () => {
    const key = `tg_live_${randomBytes(24).toString("base64url")}`;
    await db.insert(apiKeys).values({
      orgId: a.orgId,
      name: "scoped",
      prefix: key.slice(0, 12),
      keyHash: hashApiKey(key),
      scopes: ["write"],
      propertyIds: [a.propertyId],
    });
    expect((await call(key, "POST", "/v1/triage", { text: "help" })).status).toBe(403);
    expect(
      (await call(key, "POST", "/v1/triage", { text: "help", propertyId: b.propertyId })).status,
    ).toBe(403);
    triageRun.mockResolvedValueOnce(result);
    expect(
      (await call(key, "POST", "/v1/triage", { text: "help", propertyId: a.propertyId })).status,
    ).toBe(200);
    expect(triageRun).toHaveBeenCalledWith(
      expect.objectContaining({ propertyId: a.propertyId, allowedPropertyIds: [a.propertyId] }),
    );
  });

  it("runs the triage with property context and persists a row with callId null", async () => {
    let intentId: string | undefined;
    triageRun.mockImplementationOnce(async () => {
      const entries = await db
        .select()
        .from(auditLog)
        .where(eq(auditLog.operationId, "triage.create"));
      expect(entries).toEqual([
        expect.objectContaining({
          orgId: a.orgId,
          outcome: "pending",
          statusCode: null,
          errorCode: null,
          targetIds: [a.propertyId],
          detail: null,
        }),
      ]);
      intentId = entries[0]?.id;
      return result;
    });
    const res = await call(a.apiKey, "POST", "/v1/triage", {
      text: "Caller: my AC stopped cooling.",
      propertyId: a.propertyId,
      context: { residentName: "Pat" },
    });
    expect(res.status).toBe(200);
    expect(triageRun).toHaveBeenCalledWith({
      orgId: a.orgId,
      propertyId: a.propertyId,
      text: "Caller: my AC stopped cooling.",
      context: {
        receivedAt: expect.any(Date),
        propertyName: "Maple Court",
        propertyNotes:
          "Office hours 9-5 Mon-Fri. After-hours emergencies: call the emergency line.",
        timezone: "America/New_York",
        residentName: "Pat",
      },
    });
    const triage = res.json.triage as Json;
    expect(triage).toMatchObject({
      orgId: a.orgId,
      callId: null,
      propertyId: a.propertyId,
      category: "hvac",
      confidence: 0.85,
      model: "test-model",
    });
    expect(triage).not.toHaveProperty("raw");
    expect(res.text).not.toContain("synthetic-standalone-triage-private");
    const rows = await db.select().from(triages).where(eq(triages.orgId, a.orgId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(triage.id);
    expect(rows[0]?.raw).toEqual(result.raw);
    const entries = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.operationId, "triage.create"));
    expect(intentId).toBeDefined();
    expect(entries).toEqual([
      expect.objectContaining({ id: intentId, orgId: a.orgId, outcome: "ok", statusCode: 200 }),
    ]);
  });

  it("does not invoke standalone triage when the intent audit fails", async () => {
    const invocations = triageRun.mock.calls.length;
    triageRun.mockResolvedValueOnce(result);
    sqlite.exec(
      "CREATE TRIGGER reject_triage_intent BEFORE INSERT ON audit_log WHEN new.operation_id = 'triage.create' AND new.outcome = 'pending' BEGIN SELECT RAISE(ABORT, 'test audit failure'); END",
    );
    try {
      const response = await call(a.apiKey, "POST", "/v1/triage", {
        text: "Synthetic request: air conditioner stopped cooling.",
        propertyId: a.propertyId,
      });
      expect(response.status).toBe(503);
      expect(triageRun.mock.calls).toHaveLength(invocations);
      expect(await db.select().from(triages).where(eq(triages.orgId, a.orgId))).toHaveLength(0);
    } finally {
      sqlite.exec("DROP TRIGGER reject_triage_intent");
    }
  });

  it("retains an audit record when standalone triage commits but the completion audit fails", async () => {
    triageRun.mockResolvedValueOnce(result);
    sqlite.exec(
      "CREATE TRIGGER reject_triage_success_audit BEFORE INSERT ON audit_log WHEN new.operation_id = 'triage.create' AND new.outcome = 'ok' BEGIN SELECT RAISE(ABORT, 'test audit failure'); END",
    );
    sqlite.exec(
      "CREATE TRIGGER reject_triage_success_update BEFORE UPDATE ON audit_log WHEN new.operation_id = 'triage.create' AND new.outcome = 'ok' BEGIN SELECT RAISE(ABORT, 'test audit failure'); END",
    );
    try {
      const response = await call(a.apiKey, "POST", "/v1/triage", {
        text: "Synthetic request: air conditioner stopped cooling.",
        propertyId: a.propertyId,
      });
      expect(response.status).toBe(200);
      expect(await db.select().from(triages).where(eq(triages.orgId, a.orgId))).toHaveLength(1);
      expect(
        sqlite
          .prepare(
            "select outcome, status_code, error_code, detail from audit_log where org_id = ? and operation_id = 'triage.create'",
          )
          .all(a.orgId),
      ).toEqual([{ outcome: "pending", status_code: null, error_code: null, detail: null }]);
    } finally {
      sqlite.exec("DROP TRIGGER reject_triage_success_audit");
      sqlite.exec("DROP TRIGGER reject_triage_success_update");
    }
  });

  it("stores and returns the model confidence rounded to hundredths", async () => {
    triageRun.mockResolvedValueOnce({ ...result, confidence: 0.875 });
    const res = await call(a.apiKey, "POST", "/v1/triage", {
      text: "Caller: my AC stopped cooling.",
      propertyId: a.propertyId,
    });
    expect(res.status).toBe(200);
    expect((res.json.triage as Json).confidence).toBe(0.88);
    const rows = await db.select().from(triages).where(eq(triages.orgId, a.orgId));
    expect(rows.map((row) => row.confidence)).toEqual([0.88]);
  });

  it("rejects a foreign property, an empty body, and reports a runner failure as 503", async () => {
    expect(
      (await call(a.apiKey, "POST", "/v1/triage", { text: "x", propertyId: b.propertyId })).status,
    ).toBe(422);
    expect((await call(a.apiKey, "POST", "/v1/triage", {})).status).toBe(422);

    triageRun.mockRejectedValueOnce(new Error("model down"));
    const res = await call(a.apiKey, "POST", "/v1/triage", { text: "Caller: help" });
    expect(res.status).toBe(503);
    expect(errorOf(res.json).code).toBe("triage_failed");
    expect(await db.select().from(triages)).toHaveLength(0);
    const entries = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.operationId, "triage.create"));
    expect(entries).toHaveLength(2);
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          orgId: a.orgId,
          outcome: "error",
          statusCode: 422,
          errorCode: "validation_error",
        }),
        expect.objectContaining({
          orgId: a.orgId,
          outcome: "pending",
          statusCode: null,
          errorCode: null,
          detail: null,
        }),
      ]),
    );
    expect(triageRun).toHaveBeenCalledTimes(1);
  });
});

describe("webhooks", () => {
  it("accepts only https webhook URLs in production, on create and on update", async () => {
    const production = createApp({ ...deps, config: { ...deps.config, NODE_ENV: "production" } });
    const send = async (method: Method, path: string, body: unknown) => {
      const res = await production.request(path, {
        method,
        headers: { authorization: `Bearer ${a.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Json };
    };
    const plainHttp = { url: "http://pm.example/hooks", events: ["call.completed"] };

    const refused = await send("POST", "/v1/webhook-endpoints", plainHttp);
    expect(refused.status).toBe(422);
    expect(errorOf(refused.json).details).toEqual([
      { path: ["url"], message: "url must use https" },
    ]);
    expect((await call(a.apiKey, "POST", "/v1/webhook-endpoints", plainHttp)).status).toBe(201);

    const created = await send("POST", "/v1/webhook-endpoints", {
      url: "https://pm.example/hooks",
      events: ["call.completed"],
    });
    expect(created.status).toBe(201);
    const downgraded = await send("PATCH", `/v1/webhook-endpoints/${idOf(created.json)}`, {
      url: "http://pm.example/hooks",
    });
    expect(downgraded.status).toBe(422);
    expect(errorOf(downgraded.json).details).toEqual([
      { path: ["url"], message: "url must use https" },
    ]);
  });

  it("shows the secret once, lists without it, lists deliveries, and deletes", async () => {
    expect(
      (
        await call(a.apiKey, "POST", "/v1/webhook-endpoints", {
          url: "ftp://x",
          events: ["call.completed"],
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call(a.apiKey, "POST", "/v1/webhook-endpoints", {
          url: "https://x.example",
          events: [],
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call(a.apiKey, "POST", "/v1/webhook-endpoints", {
          url: "https://x.example",
          events: ["call.deleted"],
        })
      ).status,
    ).toBe(422);

    const created = await call(a.apiKey, "POST", "/v1/webhook-endpoints", {
      url: "https://pm.example/hooks",
      events: ["call.completed", "call.completed", "work_order.created"],
    });
    expect(created.status).toBe(201);
    expect(created.json.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(created.json).toMatchObject({
      orgId: a.orgId,
      active: true,
      events: ["call.completed", "work_order.created"],
    });
    const id = idOf(created.json);

    const list = await call(a.apiKey, "GET", "/v1/webhook-endpoints");
    expect(list.status).toBe(200);
    expect(list.json.items).toHaveLength(1);
    expect((list.json.items as Json[])[0]).not.toHaveProperty("secret");
    expect((await call(b.apiKey, "GET", "/v1/webhook-endpoints")).json.items).toHaveLength(0);

    await enqueueWebhookEvent(db, a.orgId, "call.completed", { callId: "c1" });
    await enqueueWebhookEvent(db, a.orgId, "call.triaged", { callId: "c1" });
    await call(a.apiKey, "POST", "/v1/work-orders", { propertyId: a.propertyId, title: "Manual" });

    const deliveries = await call(a.apiKey, "GET", `/v1/webhook-deliveries?endpointId=${id}`);
    expect(deliveries.status).toBe(200);
    const items = deliveries.json.items as Json[];
    expect(items.map((d) => d.eventType).sort()).toEqual(["call.completed", "work_order.created"]);
    expect(items.find((d) => d.eventType === "call.completed")).toMatchObject({
      status: "pending",
      attempts: 0,
      payload: { callId: "c1" },
    });
    const woDelivery = items.find((d) => d.eventType === "work_order.created");
    expect(WorkOrderCreatedData.safeParse(woDelivery?.payload).error?.issues ?? []).toEqual([]);
    expect(
      (await call(a.apiKey, "GET", "/v1/webhook-deliveries?status=delivered")).json.items,
    ).toHaveLength(0);
    expect((await call(b.apiKey, "GET", "/v1/webhook-deliveries")).json.items).toHaveLength(0);

    expect((await call(b.apiKey, "DELETE", `/v1/webhook-endpoints/${id}`)).status).toBe(404);
    expect((await call(a.apiKey, "DELETE", `/v1/webhook-endpoints/${id}`)).status).toBe(204);
    expect((await call(a.apiKey, "GET", "/v1/webhook-endpoints")).json.items).toHaveLength(0);
    expect((await call(a.apiKey, "GET", "/v1/webhook-deliveries")).json.items).toHaveLength(0);
  });

  it("allows http to a public host outside production but never a non-public host", async () => {
    const ok = await call(a.apiKey, "POST", "/v1/webhook-endpoints", {
      url: "http://pm.example/hook",
      events: ["call.triaged"],
    });
    expect(ok.status).toBe(201);
    for (const url of [
      "http://localhost:4000/hook",
      "https://127.0.0.1:5432/",
      "https://[::1]/",
      "https://169.254.169.254/latest/meta-data/",
      "http://2130706433/",
      "https://10.0.0.1/",
      "https://db:5432/",
      "https://db.internal/",
      "https://user:pw@pm.example/hook",
    ]) {
      const res = await call(a.apiKey, "POST", "/v1/webhook-endpoints", {
        url,
        events: ["call.triaged"],
      });
      expect(res.status, url).toBe(422);
      expect(errorOf(res.json).code).toBe("validation_error");
      expect((errorOf(res.json).details as { path: string[] }[])[0]?.path).toEqual(["url"]);
    }
    expect((await call(a.apiKey, "GET", "/v1/webhook-endpoints")).json.items).toHaveLength(1);
  });

  it("pauses and resumes an endpoint and rewrites its url and events with PATCH", async () => {
    const created = await call(a.apiKey, "POST", "/v1/webhook-endpoints", {
      url: "https://pm.example/hooks",
      events: ["call.completed"],
    });
    const id = idOf(created.json);
    expect(
      (await call(b.apiKey, "PATCH", `/v1/webhook-endpoints/${id}`, { active: false })).status,
    ).toBe(404);

    const paused = await call(a.apiKey, "PATCH", `/v1/webhook-endpoints/${id}`, { active: false });
    expect(paused.status).toBe(200);
    expect(paused.json).toMatchObject({ id, active: false, events: ["call.completed"] });
    expect(paused.json).not.toHaveProperty("secret");
    expect(await enqueueWebhookEvent(db, a.orgId, "call.completed", { callId: "c1" })).toBe(0);
    const listed = (await call(a.apiKey, "GET", "/v1/webhook-endpoints")).json.items as Json[];
    expect(listed[0]?.active).toBe(false);

    const badUrl = await call(a.apiKey, "PATCH", `/v1/webhook-endpoints/${id}`, {
      url: "https://169.254.169.254/latest/meta-data/",
    });
    expect(badUrl.status).toBe(422);
    expect(errorOf(badUrl.json).details).toEqual([
      { path: ["url"], message: "url host must be a public hostname or address" },
    ]);

    const resumed = await call(a.apiKey, "PATCH", `/v1/webhook-endpoints/${id}`, {
      active: true,
      url: "https://pm.example/hooks/v2",
      events: ["call.triaged", "call.triaged"],
    });
    expect(resumed.status).toBe(200);
    expect(resumed.json).toMatchObject({
      active: true,
      url: "https://pm.example/hooks/v2",
      events: ["call.triaged"],
    });
    expect(await enqueueWebhookEvent(db, a.orgId, "call.triaged", { callId: "c1" })).toBe(1);
  });
});

describe("/metrics", () => {
  it("mounts only when TANGERINE_METRICS_ENABLED is on, and answers Prometheus there", async () => {
    const telemetry = startTelemetry(loadTelemetryConfig({ TANGERINE_METRICS_ENABLED: "true" }));
    try {
      const prometheus = telemetry.prometheus;
      if (!prometheus) throw new Error("TANGERINE_METRICS_ENABLED did not mount the endpoint");
      createMetrics().callsStarted.add(1);
      const res = await createApp({ ...deps, telemetry }).request("http://localhost:3000/metrics");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/plain");
      expect(await res.text()).toContain("tangerine_calls_started_total");
    } finally {
      await telemetry.shutdown();
    }
  });
});

describe("system", () => {
  it("serves health, readiness, the OpenAPI document and the docs page without auth", async () => {
    expect((await call(null, "GET", "/healthz")).json).toEqual({ status: "ok" });
    expect((await call(null, "GET", "/readyz")).json).toEqual({ status: "ok" });

    expect((await call(null, "GET", "/metrics")).status).toBe(404);

    const doc = await call(null, "GET", "/openapi.json");
    expect(doc.status).toBe(200);
    const paths = Object.keys(doc.json.paths as Json);
    expect(paths).toEqual(
      expect.arrayContaining([
        "/v1/properties",
        "/v1/properties/{id}",
        "/v1/properties/{id}/units",
        "/v1/residents/{id}",
        "/v1/documents/search",
        "/v1/calls/{id}",
        "/v1/work-orders/{id}",
        "/v1/triage",
        "/v1/webhook-endpoints/{id}",
        "/v1/webhook-deliveries",
      ]),
    );
    const components = doc.json.components as Json;
    const triageSchema = (components.schemas as Json).Triage as Json;
    expect(triageSchema.properties).not.toHaveProperty("raw");
    expect(triageSchema.required).not.toContain("raw");
    expect(triageSchema.properties).toHaveProperty("category");
    expect(components.securitySchemes).toEqual({ ApiKey: { type: "http", scheme: "bearer" } });
    expect(Object.keys(components.schemas as Json)).toEqual(
      expect.arrayContaining([
        "Property",
        "Call",
        "Triage",
        "WorkOrder",
        "WebhookDelivery",
        "WebhookEnvelope",
        "CallCompletedData",
        "CallTriagedData",
        "WorkOrderCreatedData",
        "Error",
      ]),
    );
    const createProperty = (components.schemas as Json).CreateProperty as { properties: Json };
    expect(Object.keys(createProperty.properties)).not.toContain("phoneNumber");
    expect((doc.json.paths as Json)["/v1/webhook-endpoints/{id}"]).toHaveProperty("patch");

    const docs = await call(null, "GET", "/docs");
    expect(docs.status).toBe(200);
    expect(docs.headers.get("content-type")).toContain("text/html");
    expect(docs.text).toContain("@scalar/api-reference@1.25.0");
    expect(docs.text).toMatch(/integrity="sha384-[A-Za-z0-9+/]{64}"/);
    expect(docs.text).toContain('crossorigin="anonymous"');
    expect(docs.text).toContain('data-url="/openapi.json"');
  });
});

describe("audit principal", () => {
  it("records a write made with an API key under that key's id", async () => {
    const seeded = await seedOrg(db, { phoneNumber: null, name: "Audited Key Co" });
    const created = await call(seeded.apiKey, "POST", "/v1/properties", {
      name: "Audit Court",
      address: "1 Audit Way",
    });
    expect(created.status).toBe(201);
    const [key] = await db.select().from(apiKeys).where(eq(apiKeys.orgId, seeded.orgId));
    const entries = await db.select().from(auditLog).where(eq(auditLog.orgId, seeded.orgId));
    expect(entries).toEqual([
      expect.objectContaining({
        operationId: "property.create",
        surface: "http",
        principal: key?.id,
        keyId: key?.id,
        outcome: "ok",
      }),
    ]);
  });
});
