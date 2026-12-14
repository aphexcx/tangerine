import { randomUUID } from "node:crypto";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallStore } from "../../src/calls/store.js";
import { loadConfig } from "../../src/config.js";
import {
  calls,
  properties,
  residents,
  triages,
  units,
  workOrderNotes,
  workOrders,
} from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { createMetrics } from "../../src/metrics.js";
import { createApiKey } from "../../src/storage/api-keys.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const deps: Deps = {
  config: loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: "http://localhost:3000",
    TANGERINE_DB_PATH: TEST_DATABASE_PATH,
    ANTHROPIC_API_KEY: "test",
    TWILIO_ACCOUNT_SID: "ACtest",
    TWILIO_AUTH_TOKEN: "test",
  }),
  log: pino({ level: "silent" }),
  db,
  metrics: createMetrics(),
  telemetry: null,
  anthropic: {} as Deps["anthropic"],
  twilio: null,
  callStore: {} as CallStore,
  voiceAgentFactory: {
    create: () => {
      throw new Error("unused");
    },
  },
  triage: { run: vi.fn() },
  pmsRegistry: new Map(),
};
const app = createApp(deps);

describe("related property-scoped operations", () => {
  it("filters lists before pagination and restricts direct access, mutations, and replays", async () => {
    const org = await seedOrg(db);
    const [other] = await db
      .insert(properties)
      .values({ orgId: org.orgId, name: "Other", address: "Other" })
      .returning();
    if (!other) throw new Error("missing property");
    const [otherUnit] = await db
      .insert(units)
      .values({ propertyId: other.id, label: "Other" })
      .returning();
    if (!otherUnit) throw new Error("missing unit");
    const [otherResident] = await db
      .insert(residents)
      .values({ orgId: org.orgId, unitId: otherUnit.id, name: "Other" })
      .returning();
    if (!otherResident) throw new Error("missing resident");
    const [allowedCall, otherCall] = await db
      .insert(calls)
      .values([
        {
          orgId: org.orgId,
          propertyId: org.propertyId,
          unitId: otherUnit.id,
          residentId: otherResident.id,
          recognizedResidentId: otherResident.id,
          pmsIdentityStamp: "private-stamp",
          provider: "web",
          channel: "web_chat",
          providerCallId: randomUUID(),
        },
        {
          orgId: org.orgId,
          propertyId: other.id,
          provider: "web",
          channel: "web_chat",
          providerCallId: randomUUID(),
        },
      ])
      .returning();
    if (!allowedCall || !otherCall) throw new Error("missing calls");
    const [otherTriage] = await db
      .insert(triages)
      .values({
        orgId: org.orgId,
        propertyId: other.id,
        category: "other",
        urgency: "routine",
        responsibility: "landlord",
        summary: "other",
        recommendedAction: "other",
        confidence: 1,
        model: "test",
        raw: {},
      })
      .returning();
    if (!otherTriage) throw new Error("missing triage");
    const [allowedOrder, otherOrder] = await db
      .insert(workOrders)
      .values([
        {
          orgId: org.orgId,
          propertyId: org.propertyId,
          title: "Allowed",
          description: "",
          unitId: otherUnit.id,
          residentId: otherResident.id,
          callId: otherCall.id,
          triageId: otherTriage.id,
        },
        { orgId: org.orgId, propertyId: other.id, title: "Other", description: "" },
      ])
      .returning();
    if (!allowedCall || !otherCall || !allowedOrder || !otherOrder)
      throw new Error("missing records");
    await db.insert(workOrderNotes).values([
      { orgId: org.orgId, workOrderId: allowedOrder.id, body: "allowed", operatorCreated: true },
      { orgId: org.orgId, workOrderId: allowedOrder.id, body: "unknown provenance" },
      { orgId: org.orgId, workOrderId: allowedOrder.id, callId: otherCall.id, body: "other call" },
    ]);
    const { key } = await createApiKey(db, org.orgId, "scoped", {
      scopes: ["read", "write", "admin"],
      propertyIds: [org.propertyId],
    });
    const request = async (method: string, path: string, body?: unknown, idem?: string) => {
      const response = await app.request(path, {
        method,
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          ...(idem ? { "idempotency-key": idem } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    for (const path of [
      "/v1/calls?channel=all",
      `/v1/calls/${allowedCall.id}`,
      "/v1/work-orders",
      `/v1/work-orders/${allowedOrder.id}`,
      `/v1/work-orders/${allowedOrder.id}/notes`,
    ]) {
      expect((await request("GET", path)).status).toBe(200);
    }
    expect(
      (await request("PATCH", `/v1/calls/${allowedCall.id}/review`, { reviewState: "reviewed" }))
        .status,
    ).toBe(200);
    const callDetail = (await request("GET", `/v1/calls/${allowedCall.id}`)).body.call as Record<
      string,
      unknown
    >;
    expect(callDetail.residentId).toBeNull();
    expect(callDetail.unitId).toBeNull();
    expect(callDetail).toMatchObject({
      reviewAllowedEvents: ["markReviewed", "markUnreviewed"],
      reviewRefusalReason: null,
    });
    expect(callDetail).not.toHaveProperty("recognizedResidentId");
    expect(callDetail).not.toHaveProperty("pmsIdentityStamp");
    const list = (await request("GET", "/v1/calls?channel=all")).body.items as Record<
      string,
      unknown
    >[];
    expect(list[0]?.residentId).toBeNull();
    expect(list[0]).toMatchObject({ reviewAllowedEvents: ["markReviewed", "markUnreviewed"] });
    expect(list[0]).not.toHaveProperty("recognizedResidentId");
    const review = () =>
      request(
        "PATCH",
        `/v1/calls/${allowedCall.id}/review`,
        { reviewState: "reviewed" },
        "review-key",
      );
    expect((await review()).body.residentId).toBeNull();
    expect((await review()).body.residentId).toBeNull();
    expect(
      (await request("PATCH", `/v1/work-orders/${allowedOrder.id}`, { title: "updated" })).status,
    ).toBe(200);
    expect((await request("GET", `/v1/calls/${otherCall.id}`)).status).toBe(403);
    expect((await request("GET", `/v1/work-orders/${otherOrder.id}`)).status).toBe(403);
    expect(
      (await request("GET", `/v1/work-orders/${allowedOrder.id}/notes`)).body.items,
    ).toMatchObject([{ body: "allowed" }]);
    expect(
      (await request("POST", "/v1/work-orders", { propertyId: other.id, title: "no" })).status,
    ).toBe(403);
    expect(
      (
        await request("POST", "/v1/work-orders", {
          propertyId: org.propertyId,
          residentId: otherResident.id,
          title: "no",
        })
      ).status,
    ).toBe(403);
    expect(
      (await request("POST", `/v1/work-orders/${otherOrder.id}/notes`, { body: "no" })).status,
    ).toBe(403);
    expect(
      (
        await request(
          "POST",
          `/v1/work-orders/${allowedOrder.id}/notes`,
          { body: "yes" },
          "note-key",
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await request(
          "POST",
          `/v1/work-orders/${allowedOrder.id}/notes`,
          { body: "yes" },
          "note-key",
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await request(
          "POST",
          "/v1/work-orders",
          { propertyId: org.propertyId, title: "yes" },
          "order-key",
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await request(
          "POST",
          "/v1/work-orders",
          { propertyId: org.propertyId, title: "yes" },
          "order-key",
        )
      ).status,
    ).toBe(201);
  });
});
