import { createServer } from "node:net";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import {
  events,
  leads,
  notificationConfirmationRequests,
  notificationContacts,
  notificationCursors,
  notificationDeliveries,
  notificationDigestActivation,
  notificationDigestRuns,
  notificationSettings,
  properties,
  tours,
  workOrders,
} from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { emitEvent } from "../../src/events/emit.js";
import { createApp } from "../../src/http/app.js";
import { createMcpHandler } from "../../src/mcp/server.js";
import { createMetrics } from "../../src/metrics.js";
import { createDueDigest } from "../../src/notifications/digest.js";
import { projectNextEmergency, projectNextEvent } from "../../src/notifications/project.js";
import { sendNotification, smtpTransportOptions } from "../../src/notifications/transport.js";
import {
  clearOldDeliveryBodies,
  processConfirmationRequest,
  processNotification,
} from "../../src/notifications/worker.js";
import type { OperationServices } from "../../src/operations/types.js";
import { createApiKey } from "../../src/storage/api-keys.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));
const config = loadConfig({
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://localhost:3000",
  ANTHROPIC_API_KEY: "test",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test",
  SMTP_HOST: "smtp.example.com",
  SMTP_FROM: "office@example.com",
});

async function fixture(priority: "routine" | "emergency" = "routine") {
  const org = await seedOrg(db);
  const [contact] = await db
    .insert(notificationContacts)
    .values({
      orgId: org.orgId,
      propertyId: org.propertyId,
      name: "Office",
      email: "office@example.com",
      kinds: ["repair_request", "emergency"],
      digest: true,
    })
    .returning();
  const [order] = await db
    .insert(workOrders)
    .values({
      orgId: org.orgId,
      propertyId: org.propertyId,
      title: "Leak",
      description: "Water under sink",
      priority,
    })
    .returning();
  if (!contact || !order) throw new Error("missing fixture");
  const event = await emitEvent(db, org.orgId, "work_order.created", { workOrder: order });
  return { org, contact, event };
}

describe("notification processing", () => {
  it("shares hosted confirmation states through HTTP and MCP and parks unconfirmed delivery", async () => {
    const org = await seedOrg(db);
    const { key } = await createApiKey(db, org.orgId, "office", { scopes: ["read", "write"] });
    const hosted = {
      ...config,
      SMTP_HOST: "",
      SMTP_FROM: "",
      CONTROL_PLANE_BRIDGE_URL: "https://console.example/api/cell/lines",
      CONTROL_PLANE_BRIDGE_CREDENTIAL: `00000000-0000-4000-8000-000000000001.${Buffer.alloc(32, 1).toString("base64url")}`,
    };
    let state = "pending";
    const bridgeFetch = vi.fn(async (url: string | URL, options?: RequestInit) => {
      if (!String(url).endsWith("/notification-recipients"))
        return Response.json({ status: "waiting_confirmation" });
      const body = JSON.parse(String(options?.body)) as { action: string; recipients?: string[] };
      return Response.json(
        body.action === "status_batch"
          ? {
              states: body.recipients?.map((address) =>
                state === "mixed"
                  ? address.toLowerCase().startsWith("batch1@")
                    ? "pending"
                    : "confirmed"
                  : state,
              ),
            }
          : { state },
      );
    });
    vi.stubGlobal("fetch", bridgeFetch);
    try {
      const metrics = createMetrics();
      const services: OperationServices = {
        metrics,
        triage: { run: vi.fn() },
        pmsRegistry: new Map(),
      };
      const log = pino({ level: "silent" });
      const deps = {
        ...services,
        db,
        config: hosted,
        log,
        telemetry: null,
        twilio: null,
        callStore: {} as Deps["callStore"],
        voiceAgentFactory: {} as Deps["voiceAgentFactory"],
      } satisfies Deps;
      const app = createApp(deps);
      const request = (method: string, path: string, body?: unknown) =>
        app.request(path, {
          method,
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
      const created = await request("POST", "/v1/notification-contacts", {
        propertyId: org.propertyId,
        name: "Office",
        email: "office@example.com",
        kinds: ["emergency"],
        digest: true,
      });
      expect(created.status).toBe(201);
      const contact = (await created.json()) as { id: string; confirmationState: string };
      expect(contact.confirmationState).toBe("pending");
      expect((await db.select().from(notificationConfirmationRequests))[0]?.propertyName).toBe(
        "Maple Court",
      );
      const globalContact = await request("POST", "/v1/notification-contacts", {
        propertyId: null,
        name: "Global",
        email: "global@example.com",
        kinds: [],
        digest: false,
      });
      const globalId = ((await globalContact.json()) as { id: string }).id;
      expect(
        (await db.select().from(notificationConfirmationRequests)).find(
          (row) => row.contactId === globalId,
        )?.propertyName,
      ).toBe("Test PM Co");
      await db
        .delete(notificationConfirmationRequests)
        .where(eq(notificationConfirmationRequests.contactId, globalId));
      let release!: () => void;
      let started!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const begun = new Promise<void>((resolve) => {
        started = resolve;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          started();
          await wait;
          return Response.json({ state: "pending" });
        }),
      );
      const first = processConfirmationRequest({ db, config: hosted });
      await begun;
      expect(await processConfirmationRequest({ db, config: hosted })).toBe(false);
      release();
      expect(await first).toBe(true);
      vi.stubGlobal("fetch", bridgeFetch);
      expect(
        (
          await request("POST", `/v1/notification-contacts/${contact.id}/test`, {
            propertyId: org.propertyId,
          })
        ).status,
      ).toBe(202);
      await processNotification({ db, config: hosted });
      expect((await db.select().from(notificationDeliveries))[0]?.status).toBe(
        "waiting_confirmation",
      );
      const handler = createMcpHandler({ db, config: hosted, log, services });
      const actor = {
        surface: "mcp" as const,
        orgId: org.orgId,
        keyId: "key",
        scopes: ["read", "write"] as const,
        propertyIds: null,
      };
      const list = async () => {
        const result = (await handler.handle(
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "notification_contact_list", arguments: {} },
          },
          actor,
        )) as { result?: { content?: { text?: string }[] } };
        return JSON.parse(result.result?.content?.[0]?.text ?? "null") as {
          items: { confirmationState: string }[];
        };
      };
      expect((await list()).items[0]?.confirmationState).toBe("pending");
      const changedCase = await request("PATCH", `/v1/notification-contacts/${contact.id}`, {
        email: "Office@example.com",
      });
      expect(changedCase.status).toBe(200);
      expect((await db.select().from(notificationConfirmationRequests))[0]?.recipient).toBe(
        "Office@example.com",
      );
      state = "confirmed";
      expect(
        (
          (await (await request("GET", "/v1/notification-contacts")).json()) as {
            items: { confirmationState: string }[];
          }
        ).items[0]?.confirmationState,
      ).toBe("confirmed");
      expect((await list()).items[0]?.confirmationState).toBe("confirmed");
      const updated = await request("PATCH", `/v1/notification-contacts/${contact.id}`, {
        name: "Office Team",
      });
      expect(((await updated.json()) as { confirmationState: string }).confirmationState).toBe(
        "confirmed",
      );
      expect(
        (
          await request("POST", `/v1/notification-contacts/${contact.id}/test`, {
            propertyId: org.propertyId,
          })
        ).status,
      ).toBe(202);
      await db.insert(notificationContacts).values(
        Array.from({ length: 201 }, (_, i) => ({
          orgId: org.orgId,
          propertyId: org.propertyId,
          name: "Office",
          email: `batch${i}@example.com`,
          kinds: [],
          digest: false,
        })),
      );
      await db.insert(notificationContacts).values({
        orgId: org.orgId,
        propertyId: org.propertyId,
        name: "Duplicate",
        email: "BATCH1@example.com",
        kinds: [],
        digest: false,
      });
      state = "mixed";
      bridgeFetch.mockClear();
      const batched = await request("GET", "/v1/notification-contacts");
      expect(batched.status).toBe(200);
      const items = (await batched.json()) as {
        items: { email: string; confirmationState: string }[];
      };
      expect(
        items.items
          .filter((item) => item.email.toLowerCase() === "batch1@example.com")
          .map((item) => item.confirmationState),
      ).toEqual(["pending", "pending"]);
      expect(
        items.items.find((item) => item.email === "batch2@example.com")?.confirmationState,
      ).toBe("confirmed");
      expect(bridgeFetch).toHaveBeenCalledTimes(3);
      expect(
        bridgeFetch.mock.calls.map(
          ([, options]) =>
            (JSON.parse(String(options?.body)) as { recipients: string[] }).recipients.length,
        ),
      ).toEqual([100, 100, 3]);
      const emptyOrg = await seedOrg(db, { phoneNumber: null });
      await db.delete(properties).where(eq(properties.id, emptyOrg.propertyId));
      const { key: emptyKey } = await createApiKey(db, emptyOrg.orgId, "office", {
        scopes: ["read", "write"],
      });
      const unavailable = vi.fn().mockRejectedValue(new Error("bridge unavailable"));
      vi.stubGlobal("fetch", unavailable);
      expect((await list()).items[0]?.confirmationState).toBe("unknown");
      expect(unavailable).toHaveBeenCalledTimes(1);
      const offline = await app.request("/v1/notification-contacts", {
        method: "POST",
        headers: { authorization: `Bearer ${emptyKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          propertyId: null,
          name: "Office",
          email: "office@example.com",
          kinds: [],
          digest: true,
        }),
      });
      expect(offline.status).toBe(201);
      const offlineContact = (await offline.json()) as { id: string; confirmationState: string };
      expect(offlineContact.confirmationState).toBe("unknown");
      const offlineList = await app.request("/v1/notification-contacts", {
        headers: { authorization: `Bearer ${emptyKey}` },
      });
      expect(
        ((await offlineList.json()) as { items: { confirmationState: string }[] }).items[0]
          ?.confirmationState,
      ).toBe("unknown");
      const offlineUpdate = await app.request(`/v1/notification-contacts/${offlineContact.id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${emptyKey}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "Office Changed" }),
      });
      expect(
        ((await offlineUpdate.json()) as { confirmationState: string }).confirmationState,
      ).toBe("unknown");
      expect(
        (await db.select().from(notificationConfirmationRequests)).some(
          (row) => row.orgId === emptyOrg.orgId,
        ),
      ).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("requires STARTTLS for remote SMTP unless implicit TLS is enabled", () => {
    expect(
      smtpTransportOptions({ ...config, SMTP_HOST: "smtp.example.com", SMTP_SECURE: false })
        .requireTLS,
    ).toBe(true);
    expect(
      smtpTransportOptions({ ...config, SMTP_HOST: "smtp.example.com", SMTP_SECURE: true })
        .requireTLS,
    ).toBe(false);
    for (const host of ["localhost", "127.0.0.1", "127.2.3.4", "::1"])
      expect(
        smtpTransportOptions({ ...config, SMTP_HOST: host, SMTP_SECURE: false }).requireTLS,
      ).toBe(false);
    expect(smtpTransportOptions({ ...config, SMTP_HOST: "localhost" }).host).toBe("127.0.0.1");
    expect(
      smtpTransportOptions({ ...config, SMTP_HOST: "localhost.example.com", SMTP_SECURE: false })
        .requireTLS,
    ).toBe(true);
  });

  it("clears only old final delivery bodies in bounded batches without changing their metadata", async () => {
    const { org } = await fixture();
    const now = new Date("2026-11-15T12:00:00Z");
    const old = new Date(now.getTime() - 30 * 86_400_000);
    const recent = new Date(old.getTime() + 1);
    await db.insert(notificationDeliveries).values([
      ...Array.from({ length: 101 }, (_, i) => ({
        orgId: org.orgId,
        propertyId: org.propertyId,
        sourceKey: `old:${i}`,
        contactId: "office",
        recipient: "office@example.com",
        kind: "test",
        subject: "Subject",
        text: "Private text",
        html: "Private html",
        status: i === 1 ? ("failed" as const) : i === 2 ? ("unknown" as const) : ("sent" as const),
        attempts: 2,
        updatedAt: old,
      })),
      {
        orgId: org.orgId,
        propertyId: org.propertyId,
        sourceKey: "recent",
        contactId: "office",
        recipient: "office@example.com",
        kind: "test",
        subject: "Subject",
        text: "Recent",
        html: "Recent",
        status: "failed",
        updatedAt: recent,
      },
      {
        orgId: org.orgId,
        propertyId: org.propertyId,
        sourceKey: "pending",
        contactId: "office",
        recipient: "office@example.com",
        kind: "test",
        subject: "Subject",
        text: "Pending",
        html: "Pending",
        status: "pending",
        updatedAt: old,
      },
    ]);
    expect(await clearOldDeliveryBodies(db, now)).toBe(true);
    let rows = await db.select().from(notificationDeliveries);
    expect(rows.filter((row) => row.text === "")).toHaveLength(100);
    expect(rows.find((row) => row.text === "")).toMatchObject({
      subject: "Subject",
      status: "sent",
      attempts: 2,
      updatedAt: old,
    });
    expect(await clearOldDeliveryBodies(db, now)).toBe(true);
    expect(await clearOldDeliveryBodies(db, now)).toBe(false);
    rows = await db.select().from(notificationDeliveries);
    expect(rows.filter((row) => row.text === "")).toHaveLength(101);
    expect(rows.find((row) => row.sourceKey === "old:1")?.html).toBe("");
    expect(rows.find((row) => row.sourceKey === "old:2")?.html).toBe("");
    expect(rows.find((row) => row.sourceKey === "recent")?.text).toBe("Recent");
    expect(rows.find((row) => row.sourceKey === "pending")?.text).toBe("Pending");
  });
  it("notifies tour changes and includes today's local tours before yesterday's activity", async () => {
    const org = await seedOrg(db);
    await db.insert(notificationContacts).values({
      orgId: org.orgId,
      propertyId: org.propertyId,
      name: "Office",
      email: "office@example.com",
      kinds: ["tour_booked", "tour_moved", "tour_cancelled"],
      digest: true,
    });
    const [lead] = await db
      .insert(leads)
      .values({ orgId: org.orgId, propertyId: org.propertyId, name: "Alex", phone: "+15550000001" })
      .returning();
    if (!lead) throw new Error("missing lead");
    await db.insert(tours).values({
      orgId: org.orgId,
      propertyId: org.propertyId,
      leadId: lead.id,
      startAt: new Date("2026-03-08T15:00:00Z"),
      endAt: new Date("2026-03-08T15:30:00Z"),
      timezone: "America/New_York",
      createdBy: "test",
    });
    await db
      .insert(notificationDigestActivation)
      .values({ propertyId: org.propertyId, activatedAt: new Date("2026-03-08T05:00:00Z") });
    const booked = await emitEvent(db, org.orgId, "tour.booked", {
      tourId: "example",
      propertyId: org.propertyId,
      leadId: lead.id,
      startAt: "2026-03-08T15:00:00.000Z",
      status: "booked",
    });
    await db
      .update(events)
      .set({ createdAt: new Date("2026-03-07T17:00:00Z") })
      .where(eq(events.id, booked.id));
    await projectNextEvent(db, "");
    for (const type of ["tour.booked", "tour.rescheduled", "tour.cancelled"] as const) {
      await emitEvent(db, org.orgId, type, {
        tourId: "example",
        propertyId: org.propertyId,
        leadId: lead.id,
        startAt: "2026-03-08T15:00:00.000Z",
        status: "booked",
      });
      await projectNextEvent(db, "");
    }
    expect((await db.select().from(notificationDeliveries)).map((row) => row.kind)).toEqual([
      "tour_booked",
      "tour_booked",
      "tour_moved",
      "tour_cancelled",
    ]);
    expect(await createDueDigest(db, new Date("2026-03-08T12:00:00Z"))).toBe(true);
    const digest = (await db.select().from(notificationDeliveries)).find(
      (row) => row.kind === "digest",
    );
    expect(digest?.text).toContain("11:00 AM: Alex");
    expect(digest?.text.indexOf("Today's tours")).toBeLessThan(
      digest?.text.indexOf("Yesterday's activity") ?? -1,
    );
  });

  it("reconstructs a missed morning tour schedule before later changes", async () => {
    const org = await seedOrg(db);
    await db.insert(notificationContacts).values({
      orgId: org.orgId,
      propertyId: org.propertyId,
      name: "Office",
      email: "office@example.com",
      kinds: [],
      digest: true,
    });
    const [lead] = await db
      .insert(leads)
      .values({ orgId: org.orgId, propertyId: org.propertyId, name: "Alex", phone: "+15550000001" })
      .returning();
    if (!lead) throw new Error("missing lead");
    await db
      .insert(notificationDigestActivation)
      .values({ propertyId: org.propertyId, activatedAt: new Date("2026-03-08T05:00:00Z") });
    for (const entry of [
      {
        type: "tour.booked" as const,
        tourId: "first",
        status: "booked",
        at: "2026-03-07T18:00:00Z",
      },
      {
        type: "tour.cancelled" as const,
        tourId: "first",
        status: "cancelled",
        at: "2026-03-08T16:00:00Z",
      },
      {
        type: "tour.booked" as const,
        tourId: "late",
        status: "booked",
        at: "2026-03-08T17:00:00Z",
      },
    ]) {
      const event = await emitEvent(db, org.orgId, entry.type, {
        tourId: entry.tourId,
        propertyId: org.propertyId,
        leadId: lead.id,
        status: entry.status,
        startAt: "2026-03-08T15:00:00.000Z",
      });
      await db
        .update(events)
        .set({ createdAt: new Date(entry.at) })
        .where(eq(events.id, event.id));
    }
    await createDueDigest(db, new Date("2026-03-08T18:00:00Z"));
    const digest = (await db.select().from(notificationDeliveries)).find(
      (row) => row.kind === "digest",
    );
    expect(digest?.text.match(/11:00 AM: Alex/g)).toHaveLength(1);
  });
  it("shares contact operations across HTTP and MCP and enforces property isolation", async () => {
    const org = await seedOrg(db);
    const [other] = await db
      .insert(properties)
      .values({ orgId: org.orgId, name: "Other", address: "Other" })
      .returning();
    if (!other) throw new Error("missing property");
    const { key } = await createApiKey(db, org.orgId, "scoped", {
      scopes: ["read", "write"],
      propertyIds: [org.propertyId],
    });
    const metrics = createMetrics();
    const services: OperationServices = {
      metrics,
      triage: { run: vi.fn() },
      pmsRegistry: new Map(),
    };
    const log = pino({ level: "silent" });
    const deps = {
      ...services,
      db,
      config,
      log,
      telemetry: null,
      twilio: null,
      callStore: {} as Deps["callStore"],
      voiceAgentFactory: {} as Deps["voiceAgentFactory"],
    } satisfies Deps;
    const app = createApp(deps);
    const request = (method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    const values = {
      propertyId: org.propertyId,
      name: "Office",
      email: "office@example.com",
      kinds: ["new_lead"],
      digest: true,
    };
    expect(
      (await request("POST", "/v1/notification-contacts", { ...values, propertyId: other.id }))
        .status,
    ).toBe(404);
    expect(
      (await request("POST", "/v1/notification-contacts", { ...values, propertyId: null })).status,
    ).toBe(403);
    const created = await request("POST", "/v1/notification-contacts", values);
    expect(created.status).toBe(201);
    const createdContact = (await created.json()) as { id: string; confirmationState: string };
    expect(createdContact.confirmationState).toBe("not_needed");
    expect(
      (await request("PATCH", `/v1/notification-contacts/${createdContact.id}`, {})).status,
    ).toBe(422);
    const list = await request("GET", "/v1/notification-contacts");
    expect(list.status).toBe(200);
    const handler = createMcpHandler({ db, config, log, services });
    const result = (await handler.handle(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "notification_contact_list", arguments: {} },
      },
      {
        surface: "mcp",
        orgId: org.orgId,
        keyId: "key",
        scopes: ["read", "write"],
        propertyIds: [org.propertyId],
      },
    )) as { result?: { content?: { text?: string }[] } };
    expect(JSON.parse(result.result?.content?.[0]?.text ?? "null")).toEqual(await list.json());
    const actor = {
      surface: "mcp" as const,
      orgId: org.orgId,
      keyId: "key",
      scopes: ["read", "write"] as const,
      propertyIds: [org.propertyId],
    };
    const tools = (await handler.handle(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      actor,
    )) as {
      result?: {
        tools?: {
          name: string;
          inputSchema: { properties: Record<string, unknown>; anyOf?: unknown[] };
        }[];
      };
    };
    for (const name of ["notification_contact_create", "notification_contact_test"]) {
      expect(
        tools.result?.tools?.find((tool) => tool.name === name)?.inputSchema.properties,
      ).toHaveProperty("idempotencyKey");
    }
    expect(
      tools.result?.tools?.find((tool) => tool.name === "notification_contact_update")?.inputSchema
        .anyOf,
    ).toEqual(expect.arrayContaining([{ required: ["name"] }, { required: ["email"] }]));
    const call = {
      jsonrpc: "2.0" as const,
      id: 3,
      method: "tools/call",
      params: {
        name: "notification_contact_create",
        arguments: { ...values, name: "Second", idempotencyKey: "contact-create-1" },
      },
    };
    const first = await handler.handle(call, actor);
    const second = await handler.handle(call, actor);
    expect(second).toEqual(first);
    expect(await db.select().from(notificationContacts)).toHaveLength(2);
    const empty = (await handler.handle(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "notification_contact_update", arguments: { id: createdContact.id } },
      },
      actor,
    )) as { error?: { data?: { code?: string } } };
    expect(empty.error?.data?.code).toBe("validation_error");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-03-08T11:00:00Z"));
      const path = `/v1/properties/${org.propertyId}/notification-settings`;
      expect(
        (await request("PUT", path, { digestEnabled: false, digestHour: 8, skipEmpty: false }))
          .status,
      ).toBe(200);
      expect(await createDueDigest(db, new Date())).toBe(false);
      expect(
        (await request("PUT", path, { digestEnabled: true, digestHour: 8, skipEmpty: false }))
          .status,
      ).toBe(200);
      expect(await createDueDigest(db, new Date("2026-03-08T11:59:00Z"))).toBe(false);
      expect(await createDueDigest(db, new Date("2026-03-08T12:00:00Z"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it("projects once across a cursor restart and separates recipients by property", async () => {
    const { org } = await fixture();
    const other = await seedOrg(db, { phoneNumber: null });
    await db.insert(notificationContacts).values({
      orgId: other.orgId,
      propertyId: other.propertyId,
      name: "Other",
      email: "other@example.com",
      kinds: ["repair_request"],
      digest: true,
    });
    expect(await projectNextEvent(db, "")).toBe(true);
    const restarted = testDb();
    try {
      expect(await projectNextEvent(restarted.db, "")).toBe(false);
    } finally {
      restarted.sqlite.close();
    }
    expect(await db.select().from(notificationDeliveries)).toHaveLength(1);
    const [cursor] = await db
      .select()
      .from(notificationCursors)
      .where(eq(notificationCursors.orgId, org.orgId));
    expect(cursor?.seq).toBe(1);
  });

  it("retains an event notification when its lead is deleted before projection", async () => {
    const org = await seedOrg(db);
    await db.insert(notificationContacts).values({
      orgId: org.orgId,
      propertyId: org.propertyId,
      name: "Office",
      email: "office@example.com",
      kinds: ["new_lead"],
      digest: false,
    });
    const [lead] = await db
      .insert(leads)
      .values({
        orgId: org.orgId,
        propertyId: org.propertyId,
        name: "Example",
        phone: "+15550000001",
      })
      .returning();
    if (!lead) throw new Error("missing lead");
    await emitEvent(db, org.orgId, "lead.created", { leadId: lead.id, propertyId: org.propertyId });
    await db.delete(leads).where(eq(leads.id, lead.id));
    await projectNextEvent(db, "");
    expect((await db.select().from(notificationDeliveries))[0]?.text).toContain(
      "The lead is no longer available.",
    );
  });

  it("retries a transient failure then records success", async () => {
    await fixture();
    await projectNextEvent(db, "");
    const send = vi
      .fn()
      .mockResolvedValueOnce({ state: "retry", error: "temporary" })
      .mockResolvedValueOnce({ state: "sent" });
    const start = new Date();
    await processNotification({ db, config }, start, send);
    expect((await db.select().from(notificationDeliveries))[0]).toMatchObject({
      status: "pending",
      attempts: 1,
      lastError: "temporary",
    });
    await processNotification({ db, config }, new Date(start.getTime() + 10_000), send);
    expect((await db.select().from(notificationDeliveries))[0]).toMatchObject({
      status: "sent",
      attempts: 2,
      lastError: null,
    });
  });

  it("keeps retrying hosted deliveries through an extended outage", async () => {
    await fixture();
    await projectNextEvent(db, "");
    await db.update(notificationDeliveries).set({ attempts: 8, transport: "bridge" });
    const hosted = {
      ...config,
      SMTP_HOST: "",
      SMTP_FROM: "",
      CONTROL_PLANE_BRIDGE_URL: "https://example.com/api/cell/lines",
      CONTROL_PLANE_BRIDGE_CREDENTIAL: `00000000-0000-4000-8000-000000000001.${"A".repeat(43)}`,
    };
    await processNotification(
      { db, config: hosted },
      new Date(),
      vi.fn().mockResolvedValue({ state: "retry", error: "unavailable" }),
    );
    expect((await db.select().from(notificationDeliveries))[0]).toMatchObject({
      status: "pending",
      attempts: 9,
    });
  });

  it("keeps the hosted payload stable when a property changes between attempts", async () => {
    const { org } = await fixture();
    await projectNextEvent(db, "");
    const send = vi
      .fn()
      .mockResolvedValueOnce({ state: "retry", error: "temporary" })
      .mockResolvedValueOnce({ state: "sent" });
    const start = new Date();
    await processNotification({ db, config }, start, send);
    await db.update(properties).set({ name: "New name" }).where(eq(properties.id, org.propertyId));
    await db
      .update(workOrders)
      .set({ description: "Updated description" })
      .where(eq(workOrders.orgId, org.orgId));
    await processNotification({ db, config }, new Date(start.getTime() + 10_000), send);
    expect(send.mock.calls[1]?.[1]).toMatchObject({
      subject: send.mock.calls[0]?.[1].subject,
      text: send.mock.calls[0]?.[1].text,
      html: send.mock.calls[0]?.[1].html,
    });
    expect(send.mock.calls[1]?.[2]).toBe(send.mock.calls[0]?.[2]);
  });

  it("records permanent failure and absence of a configured transport", async () => {
    await fixture();
    await projectNextEvent(db, "");
    await processNotification(
      { db, config },
      new Date(),
      vi.fn().mockResolvedValue({ state: "failed", error: "rejected" }),
    );
    expect((await db.select().from(notificationDeliveries))[0]).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "rejected",
    });
    await db.update(notificationDeliveries).set({ status: "pending", nextAttemptAt: new Date(0) });
    const unconfigured = { ...config, SMTP_HOST: "", SMTP_FROM: "" };
    await processNotification({ db, config: unconfigured });
    expect((await db.select().from(notificationDeliveries))[0]).toMatchObject({
      status: "not_configured",
      lastError: "Email transport is not configured",
    });
  });

  it("does not retry an SMTP disconnect after message submission", async () => {
    await fixture();
    await projectNextEvent(db, "");
    const [delivery] = await db.select().from(notificationDeliveries);
    if (!delivery) throw new Error("missing delivery");
    const server = createServer((socket) => {
      socket.write("220 localhost ESMTP\r\n");
      let buffer = "";
      let data = false;
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        for (;;) {
          const index = buffer.indexOf("\r\n");
          if (index < 0) break;
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          if (data) {
            if (line === ".") socket.destroy();
          } else if (line.startsWith("EHLO")) socket.write("250 localhost\r\n");
          else if (line.startsWith("MAIL FROM") || line.startsWith("RCPT TO"))
            socket.write("250 OK\r\n");
          else if (line === "DATA") {
            data = true;
            socket.write("354 Continue\r\n");
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing listener");
    try {
      expect(
        await sendNotification(
          { ...config, SMTP_HOST: "127.0.0.1", SMTP_PORT: address.port },
          delivery,
          "Maple Court",
        ),
      ).toMatchObject({ state: "unknown" });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
    expect(
      await sendNotification(
        { ...config, SMTP_HOST: "127.0.0.1", SMTP_PORT: address.port },
        delivery,
        "Maple Court",
      ),
    ).toMatchObject({ state: "retry" });
  });

  it("sends an emergency before an older ordinary delivery", async () => {
    const { org } = await fixture();
    await projectNextEvent(db, "");
    const [order] = await db
      .insert(workOrders)
      .values({
        orgId: org.orgId,
        propertyId: org.propertyId,
        title: "Flood",
        description: "Active flood",
        priority: "emergency",
      })
      .returning();
    if (!order) throw new Error("missing order");
    await emitEvent(db, org.orgId, "work_order.created", { workOrder: order });
    await projectNextEvent(db, "");
    const send = vi.fn().mockResolvedValue({ state: "sent" });
    await processNotification({ db, config }, new Date(), send);
    expect(send.mock.calls[0]?.[1]).toMatchObject({ kind: "emergency" });
  });

  it("projects emergencies ahead of the cursor without duplicating them later", async () => {
    const { org } = await fixture();
    const [order] = await db
      .insert(workOrders)
      .values({
        orgId: org.orgId,
        propertyId: org.propertyId,
        title: "Flood",
        description: "Active flood",
        priority: "emergency",
      })
      .returning();
    if (!order) throw new Error("missing order");
    await emitEvent(db, org.orgId, "work_order.created", { workOrder: order });
    expect(await projectNextEmergency(db, "")).toBe(true);
    expect((await db.select().from(notificationDeliveries)).map((row) => row.kind)).toEqual([
      "emergency",
    ]);
    expect(await projectNextEmergency(db, "")).toBe(false);
    await projectNextEvent(db, "");
    await projectNextEvent(db, "");
    expect((await db.select().from(notificationDeliveries)).map((row) => row.kind).sort()).toEqual([
      "emergency",
      "repair_request",
    ]);
  });

  it("runs once at the local hour through the spring daylight saving transition", async () => {
    const { org, event } = await fixture();
    await db
      .insert(notificationDigestActivation)
      .values({ propertyId: org.propertyId, activatedAt: new Date("2026-03-08T05:00:00Z") });
    await db
      .update(events)
      .set({ createdAt: new Date("2026-03-07T17:00:00Z") })
      .where(eq(events.id, event.id));
    await db.insert(notificationSettings).values({
      orgId: org.orgId,
      propertyId: org.propertyId,
      digestEnabled: true,
      digestHour: 8,
      skipEmpty: true,
    });
    expect(await createDueDigest(db, new Date("2026-03-08T11:59:00Z"))).toBe(false);
    expect(await createDueDigest(db, new Date("2026-03-08T12:00:00Z"))).toBe(true);
    expect(await createDueDigest(db, new Date("2026-03-08T13:00:00Z"))).toBe(false);
    expect(
      (await db.select().from(notificationDeliveries)).filter((row) => row.kind === "digest"),
    ).toHaveLength(1);
  });

  it("creates separate property digests for a shared contact and catches up missed days", async () => {
    const org = await seedOrg(db);
    const [other] = await db
      .insert(properties)
      .values({ orgId: org.orgId, name: "Other", address: "Other" })
      .returning();
    if (!other) throw new Error("missing property");
    await db.insert(notificationDigestActivation).values([
      { propertyId: org.propertyId, activatedAt: new Date("2026-11-01T04:00:00Z") },
      { propertyId: other.id, activatedAt: new Date("2026-11-01T04:00:00Z") },
    ]);
    await db.insert(notificationContacts).values({
      orgId: org.orgId,
      propertyId: null,
      name: "Shared",
      email: "office@example.com",
      kinds: ["emergency"],
      digest: true,
    });
    await db.insert(notificationSettings).values([
      {
        orgId: org.orgId,
        propertyId: org.propertyId,
        digestEnabled: true,
        digestHour: 8,
        skipEmpty: false,
      },
      {
        orgId: org.orgId,
        propertyId: other.id,
        digestEnabled: true,
        digestHour: 8,
        skipEmpty: false,
      },
    ]);
    const first = new Date("2026-11-01T14:00:00Z");
    await createDueDigest(db, first);
    await createDueDigest(db, first);
    expect(
      (await db.select().from(notificationDeliveries)).filter((row) => row.kind === "digest"),
    ).toHaveLength(2);
    const later = new Date("2026-11-04T14:00:00Z");
    while (await createDueDigest(db, later)) {}
    expect(
      (await db.select().from(notificationDeliveries)).filter((row) => row.kind === "digest"),
    ).toHaveLength(4);
    expect(await db.select().from(notificationDigestRuns)).toHaveLength(8);
  });

  it("catches up from activation when the first worker start is late", async () => {
    const org = await seedOrg(db);
    await db
      .insert(notificationDigestActivation)
      .values({ propertyId: org.propertyId, activatedAt: new Date("2026-11-01T04:00:00Z") });
    await db.insert(notificationContacts).values({
      orgId: org.orgId,
      propertyId: org.propertyId,
      name: "Office",
      email: "office@example.com",
      kinds: [],
      digest: true,
    });
    await db.insert(notificationSettings).values({
      orgId: org.orgId,
      propertyId: org.propertyId,
      digestEnabled: true,
      digestHour: 8,
      skipEmpty: false,
    });
    while (await createDueDigest(db, new Date("2026-11-04T14:00:00Z"))) {}
    expect(await db.select().from(notificationDeliveries)).toHaveLength(1);
    expect(await db.select().from(notificationDigestRuns)).toHaveLength(4);
  });
});
