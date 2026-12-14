import type Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordStatedPreferences } from "../../src/agent/leasing-inquiry.js";
import { buildTools } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { ClaudeVoiceAgentFactory } from "../../src/agent/voice-agent.js";
import { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import { loadConfig } from "../../src/config.js";
import {
  calls,
  leadEvents,
  leads,
  properties,
  tourSettings,
  tours,
  webhookDeliveries,
  webhookEndpoints,
} from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { summarizeCall } from "../../src/leads/store.js";
import { LINE_TEMPLATES, resolveLineRevision } from "../../src/lines/config.js";
import { transitionWorkflow } from "../../src/lines/workflow-state.js";
import { createMcpHandler } from "../../src/mcp/server.js";
import { createMetrics } from "../../src/metrics.js";
import type { Actor } from "../../src/operations/types.js";
import { createApiKey } from "../../src/storage/api-keys.js";
import { bookTour } from "../../src/tours/store.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(async () => {
  await truncateAll(db);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-01T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());
const config = loadConfig({
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://localhost:3000",
  TANGERINE_DB_PATH: TEST_DATABASE_PATH,
  ANTHROPIC_API_KEY: "test",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test",
});
const log = pino({ level: "silent" });
const services = {
  metrics: createMetrics(),
  triage: { run: vi.fn() },
  pmsRegistry: new Map(),
} as unknown as Deps;
const store = new CallStore(db);
const app = createApp({
  ...services,
  config,
  log,
  db,
  telemetry: null,
  anthropic: {} as Deps["anthropic"],
  twilio: null,
  callStore: store,
  voiceAgentFactory: {} as Deps["voiceAgentFactory"],
});
const mcp = createMcpHandler({ db, config, log, services });
const day = [{ open: "09:00", close: "17:00" }];
const settings = {
  enabled: true,
  hours: {
    monday: day,
    tuesday: day,
    wednesday: day,
    thursday: day,
    friday: day,
    saturday: day,
    sunday: day,
    closures: [],
  },
  lengthMinutes: 30,
  gapMinutes: 0,
  noticeMinutes: 60,
  horizonDays: 30,
  capacity: 1,
  guides: [],
  meetingInstructions: "Meet at the office",
  feedIncludePhone: false,
};
async function request(
  key: string,
  method: string,
  path: string,
  body?: unknown,
  idempotency?: string,
) {
  const response = await app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      ...(idempotency ? { "idempotency-key": idempotency } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}
async function configured() {
  const org = await seedOrg(db);
  const result = await request(
    org.apiKey,
    "PUT",
    `/v1/properties/${org.propertyId}/tour-settings`,
    settings,
  );
  expect(result.status).toBe(200);
  return org;
}

async function makeTourCall(
  org: { orgId: string; propertyId: string },
  phone: string,
  templateId = "prospective_tenants",
) {
  const [property] = await db.select().from(properties).where(eq(properties.id, org.propertyId));
  const template = LINE_TEMPLATES.find((item) => item.id === templateId);
  if (!property || !template) throw new Error("missing fixture");
  const call = await store.createInbound({
    orgId: org.orgId,
    propertyId: org.propertyId,
    twilioCallSid: crypto.randomUUID(),
    fromNumber: phone,
    toNumber: "+15550001000",
  });
  const revision = {
    ...resolveLineRevision(undefined, org.propertyId),
    workflows: template.workflows,
  };
  await db
    .update(calls)
    .set({ sessionConfigSnapshot: JSON.stringify({ kind: "configured", revision }) })
    .where(eq(calls.id, call.id));
  const epoch = await store.ensureIdentityEpoch(call.id);
  const selected = await transitionWorkflow(db, {
    callId: call.id,
    orgId: org.orgId,
    propertyId: org.propertyId,
    expectedEpoch: epoch,
    workflowId: "tours",
    allowedCollectionIds: new Set(),
  });
  const ctx: CallContext = {
    callId: call.id,
    orgId: org.orgId,
    property,
    resident: null,
    unit: null,
    openWorkOrders: [],
    recognition: { tier: "anonymous", reason: "disabled" },
    channel: "voice",
    profile: profileFor("voice"),
    callerVerified: false,
    priorTurns: [],
    fromNumber: phone,
    startedAt: call.startedAt,
    identityEpoch: selected.epoch,
    workflowSelectionEnabled: true,
  };
  return { ...buildTools({ db, callStore: store, ctx, log }), ctx };
}

async function fixtureTour(
  org: { orgId: string; propertyId: string },
  options: { start?: string; status?: "booked" | "cancelled"; name?: string; phone?: string } = {},
) {
  const [lead] = await db
    .insert(leads)
    .values({
      orgId: org.orgId,
      propertyId: org.propertyId,
      name: options.name ?? "Sam Example",
      phone: options.phone ?? "+15550000001",
    })
    .returning();
  if (!lead) throw new Error("missing lead");
  const startAt = new Date(options.start ?? "2030-01-02T14:00:00Z");
  const [tour] = await db
    .insert(tours)
    .values({
      orgId: org.orgId,
      propertyId: org.propertyId,
      leadId: lead.id,
      startAt,
      endAt: new Date(startAt.getTime() + 1_800_000),
      timezone: "America/New_York",
      status: options.status ?? "booked",
      createdBy: "staff",
    })
    .returning();
  if (!tour) throw new Error("missing tour");
  return { lead, tour };
}

describe("tours", () => {
  it.each(["inquiry", "tour_interest", "tour_book"] as const)(
    "isolates a second lead when the name matches the first but the phone matches the second (%s)",
    async (tool) => {
      const org = await configured();
      const caller = await makeTourCall(org, "+15550000001");
      expect(
        (
          await caller.run("tour_interest", {
            name: "Sam Example",
            phone: "+15550000001",
            bedrooms: 2,
            budget: 2000,
          })
        ).isError,
      ).toBe(false);
      expect(
        (await caller.run("tour_interest", { name: "Alex Example", phone: "+15550000002" }))
          .isError,
      ).toBe(false);
      if (tool === "inquiry") {
        expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(
          false,
        );
        expect(
          (
            await caller.run("save_leasing_inquiry", {
              name: "Sam Example",
              phone: "+15550000002",
              email: null,
              moveInDate: "2030-03-01",
              bedrooms: 3,
              budget: null,
              pets: null,
              leaseLength: null,
              source: null,
              questions: [],
              nextStep: null,
              consent: null,
            })
          ).isError,
        ).toBe(false);
      } else {
        expect(
          (
            await caller.run(tool, {
              name: "Sam Example",
              phone: "+15550000002",
              bedrooms: 3,
              ...(tool === "tour_book"
                ? { start: "2030-01-02T15:00:00.000Z", listing_id: null }
                : {}),
            })
          ).isError,
        ).toBe(false);
      }
      const rows = await db.select().from(leads);
      expect(rows).toHaveLength(2);
      expect(rows.find((lead) => lead.name === "Sam Example")).toMatchObject({
        bedrooms: 2,
        budget: 2000,
      });
      expect(rows.find((lead) => lead.name === "Alex Example")).toMatchObject({
        bedrooms: 3,
        budget: null,
      });
      expect((await store.findById(caller.ctx.callId))?.statedLeasingPreferences).toEqual({
        bedrooms: 2,
        budget: 2000,
      });
    },
  );
  it.each(["tour_interest", "tour_book"] as const)(
    "matches later changes to the second person's own lead with %s",
    async (tool) => {
      const org = await configured();
      const caller = await makeTourCall(org, "+15550000001");
      expect(
        (
          await caller.run("tour_interest", {
            name: "Sam Example",
            phone: "+15550000001",
            bedrooms: 2,
          })
        ).isError,
      ).toBe(false);
      expect(
        (await caller.run("tour_interest", { name: "Alex Example", phone: "+15550000002" }))
          .isError,
      ).toBe(false);
      const extra =
        tool === "tour_book" ? { start: "2030-01-02T14:00:00.000Z", listing_id: null } : {};
      expect(
        (await caller.run(tool, { name: "Alex", phone: "+15550000002", ...extra })).isError,
      ).toBe(false);
      expect(
        (await caller.run(tool, { name: "Alex Example", phone: "+15550000003", ...extra })).isError,
      ).toBe(false);
      const rows = await db.select().from(leads);
      expect(rows).toHaveLength(2);
      expect(rows.find((lead) => lead.name === "Sam Example")).toMatchObject({
        phone: "+15550000001",
        bedrooms: 2,
      });
      expect(rows.find((lead) => lead.name === "Alex Example")).toMatchObject({
        phone: "+15550000003",
        bedrooms: null,
      });
    },
  );

  it("matches a later inquiry to the second person's lead by phone or name", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    expect(
      (
        await caller.run("tour_interest", {
          name: "Sam Example",
          phone: "+15550000001",
          budget: 2000,
        })
      ).isError,
    ).toBe(false);
    expect(
      (await caller.run("tour_interest", { name: "Alex Example", phone: "+15550000002" })).isError,
    ).toBe(false);
    expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    const input = {
      name: "Alex",
      phone: "+15550000002",
      email: null,
      moveInDate: "2030-03-01",
      bedrooms: 1,
      budget: null,
      pets: null,
      leaseLength: null,
      source: null,
      questions: [],
      nextStep: null,
      consent: null,
    };
    expect((await caller.run("save_leasing_inquiry", input)).isError).toBe(false);
    expect(
      (
        await caller.run("save_leasing_inquiry", {
          ...input,
          name: "Alex Example",
          phone: "+15550000003",
        })
      ).isError,
    ).toBe(false);
    const rows = await db.select().from(leads);
    expect(rows).toHaveLength(2);
    expect(rows.find((lead) => lead.name === "Sam Example")).toMatchObject({
      phone: "+15550000001",
      budget: 2000,
    });
    expect(rows.find((lead) => lead.name === "Alex Example")).toMatchObject({
      phone: "+15550000003",
      budget: null,
      bedrooms: 1,
    });
  });

  it("does not attach an unscoped listing search to either person after a second lead exists", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    expect(
      (
        await caller.run("tour_interest", {
          name: "Sam Example",
          phone: "+15550000001",
          bedrooms: 2,
        })
      ).isError,
    ).toBe(false);
    expect(
      (await caller.run("tour_interest", { name: "Alex Example", phone: "+15550000002" })).isError,
    ).toBe(false);
    expect(
      (await caller.run("select_workflow", { workflow_id: "availability_answers" })).isError,
    ).toBe(false);
    expect(
      (await caller.run("search_listings", { bedrooms: 3, max_rent: null, move_in_date: null }))
        .isError,
    ).toBe(false);
    expect((await caller.run("select_workflow", { workflow_id: "tours" })).isError).toBe(false);
    expect(
      (await caller.run("tour_interest", { name: "Sam Example", phone: "+15550000001" })).isError,
    ).toBe(false);
    expect(
      (await db.select().from(leads)).find((lead) => lead.name === "Sam Example")?.bedrooms,
    ).toBe(2);
    expect((await store.findById(caller.ctx.callId))?.statedLeasingPreferences).toEqual({
      bedrooms: 2,
    });
  });
  it("saves a ten-digit US number with +1 on every leasing tool and names the format on refusal", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    const booked = await caller.run("tour_book", {
      name: "Sam Example",
      phone: "555 201 0123",
      start: "2030-01-02T14:00:00.000Z",
      listing_id: null,
    });
    expect(booked.isError).toBe(false);
    expect((await db.select().from(leads))[0]?.phone).toBe("+15552010123");
    const found = await caller.run("tour_find", { name: "Sam Example", phone: "(555) 201-0123" });
    expect(JSON.parse(found.output).tours).toHaveLength(1);
    const refused = await caller.run("tour_interest", { name: "Sam Example", phone: "201-0123" });
    expect(refused.isError).toBe(true);
    expect(refused.output).toContain("phone: must be E.164 with the country code");
    expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    const inquiry = await caller.run("save_leasing_inquiry", {
      name: "Sam Example",
      phone: "5552010123",
      email: null,
      moveInDate: "2030-03-01",
      bedrooms: 2,
      budget: null,
      pets: null,
      leaseLength: null,
      source: null,
      questions: [],
      nextStep: null,
      consent: null,
    });
    expect(inquiry.isError).toBe(false);
    expect((await db.select().from(leads)).map((lead) => lead.phone)).toEqual(["+15552010123"]);
    const definitions = JSON.stringify(caller.definitions);
    for (const name of ["tour_book", "tour_interest", "tour_find", "tour_move", "tour_cancel"])
      expect(definitions).toContain(name);
    expect(definitions.match(/A ten-digit US number is accepted/g)?.length).toBeGreaterThanOrEqual(
      5,
    );
  });

  it("writes a tour move to the lead timeline as a move, not as a second booking", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    const booked = await caller.run("tour_book", {
      name: "Sam Example",
      phone: "+15550000001",
      start: "2030-01-02T14:00:00.000Z",
      listing_id: null,
    });
    expect(booked.isError).toBe(false);
    const [tour] = await db.select().from(tours);
    if (!tour) throw new Error("missing tour");
    const moved = await caller.run("tour_move", {
      name: null,
      phone: null,
      id: tour.id,
      start: "2030-01-02T15:00:00.000Z",
    });
    expect(moved.isError).toBe(false);
    const result = await request(org.apiKey, "GET", `/v1/leads/${tour.leadId}`);
    expect(
      result.body.timeline
        .filter((event: { kind: string }) => event.kind === "tour")
        .map((event: { body: string }) => event.body),
    ).toEqual(["booked: 2030-01-02T14:00:00.000Z", "moved: 2030-01-02T15:00:00.000Z"]);
  });

  it("does not book a duplicate when a same-call callback number changes", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    const first = await caller.run("tour_book", {
      name: "Sam Example",
      phone: "+15550000002",
      start: "2030-01-02T14:00:00.000Z",
      listing_id: null,
    });
    expect(first.isError).toBe(false);
    const second = await caller.run("tour_book", {
      name: "Sam Example",
      phone: "+15550000003",
      start: "2030-01-02T15:00:00.000Z",
      listing_id: null,
    });
    expect(second.isError).toBe(false);
    expect(second.output).toContain("already exists");
    expect(await db.select().from(tours)).toHaveLength(1);
    expect((await db.select().from(leads))[0]?.phone).toBe("+15550000003");
  });

  it("accepts a repeated inquiry after the caller changes and restores a preference", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    const input = {
      name: "Sam Example",
      phone: "+15550000001",
      email: null,
      moveInDate: "2030-03-01",
      bedrooms: 2,
      budget: null,
      pets: null,
      leaseLength: null,
      source: null,
      questions: [],
      nextStep: null,
      consent: null,
    };
    expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    expect((await caller.run("save_leasing_inquiry", input)).isError).toBe(false);
    expect((await caller.run("select_workflow", { workflow_id: "tours" })).isError).toBe(false);
    expect(
      (await caller.run("tour_interest", { name: input.name, phone: input.phone, bedrooms: 3 }))
        .isError,
    ).toBe(false);
    expect((await db.select().from(leads))[0]?.bedrooms).toBe(3);
    expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    expect((await caller.run("save_leasing_inquiry", input)).isError).toBe(false);
    expect((await db.select().from(leads))[0]?.bedrooms).toBe(2);
  });

  it("accepts an inquiry after the caller changes and restores a callback number", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    const input = {
      name: "Sam Example",
      phone: "+15550000001",
      email: null,
      moveInDate: "2030-03-01",
      bedrooms: 2,
      budget: null,
      pets: null,
      leaseLength: null,
      source: null,
      questions: [],
      nextStep: null,
      consent: null,
    };
    expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    expect((await caller.run("save_leasing_inquiry", input)).isError).toBe(false);
    expect((await caller.run("select_workflow", { workflow_id: "tours" })).isError).toBe(false);
    expect(
      (await caller.run("tour_interest", { name: input.name, phone: "+15550000002" })).isError,
    ).toBe(false);
    expect((await db.select().from(leads))[0]?.phone).toBe("+15550000002");
    expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    expect((await caller.run("save_leasing_inquiry", input)).isError).toBe(false);
    expect((await db.select().from(leads))[0]?.phone).toBe(input.phone);
  });
  it("refreshes an inquiry retry when later listing searches add preferences", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    const input = {
      name: "Sam Example",
      phone: "+15550000001",
      email: null,
      moveInDate: "2030-03-01",
      bedrooms: 2,
      budget: null,
      pets: null,
      leaseLength: null,
      source: null,
      questions: [],
      nextStep: null,
      consent: null,
    };
    expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    expect((await caller.run("save_leasing_inquiry", input)).isError).toBe(false);
    expect(
      (await caller.run("select_workflow", { workflow_id: "availability_answers" })).isError,
    ).toBe(false);
    expect(
      (await caller.run("search_listings", { bedrooms: 2, max_rent: 1800, move_in_date: null }))
        .isError,
    ).toBe(false);
    expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    expect((await caller.run("save_leasing_inquiry", input)).isError).toBe(false);
    expect((await db.select().from(leads))[0]?.budget).toBe(1800);
  });

  it("clears unsupported replacement filters instead of retaining earlier values", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    expect(
      (
        await caller.run("tour_interest", {
          name: "Sam Example",
          phone: "+15550000001",
          budget: 2000,
        })
      ).isError,
    ).toBe(false);
    expect(
      (await caller.run("select_workflow", { workflow_id: "availability_answers" })).isError,
    ).toBe(false);
    expect(
      (await caller.run("search_listings", { bedrooms: 2, max_rent: 2000, move_in_date: null }))
        .isError,
    ).toBe(false);
    expect(
      (await caller.run("search_listings", { bedrooms: 101, max_rent: 1500.5, move_in_date: null }))
        .isError,
    ).toBe(false);
    expect((await store.findById(caller.ctx.callId))?.statedLeasingPreferences).toEqual({});
    expect((await caller.run("select_workflow", { workflow_id: "tours" })).isError).toBe(false);
    expect(
      (await caller.run("tour_interest", { name: "Sam Example", phone: "+15550000001" })).isError,
    ).toBe(false);
    expect((await db.select().from(leads))[0]?.budget).toBe(2000);
  });

  it("keeps a different inquiry caller separate from the earlier tour lead", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    expect(
      (
        await caller.run("tour_interest", {
          name: "Sam Example",
          phone: "+15550000001",
          budget: 2000,
        })
      ).isError,
    ).toBe(false);
    expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    expect(
      (
        await caller.run("save_leasing_inquiry", {
          name: "Alex Example",
          phone: "+15550000002",
          email: null,
          moveInDate: "2030-03-01",
          bedrooms: 2,
          budget: null,
          pets: null,
          leaseLength: null,
          source: null,
          questions: [],
          nextStep: null,
          consent: null,
        })
      ).isError,
    ).toBe(false);
    const rows = await db.select().from(leads);
    expect(rows).toHaveLength(2);
    expect(rows.find((lead) => lead.name === "Sam Example")).toMatchObject({
      phone: "+15550000001",
      budget: 2000,
      bedrooms: null,
    });
    expect(rows.find((lead) => lead.name === "Alex Example")).toMatchObject({
      phone: "+15550000002",
      budget: null,
      bedrooms: 2,
    });
    expect((await store.findById(caller.ctx.callId))?.statedLeasingPreferences).toEqual({
      budget: 2000,
    });
  });
  it("keeps the handoff typed, restricted to leasing workflows, and clears it on close", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001", "front_desk");
    expect(
      (
        await caller.run("tour_interest", {
          name: "Sam Example",
          phone: "+15550000001",
          bedrooms: 2,
          pets: "private free text",
          questions: ["another private detail"],
        })
      ).isError,
    ).toBe(false);
    const callId = caller.ctx.callId;
    const call = await store.findById(callId);
    expect(call?.statedLeasingPreferences).toEqual({ bedrooms: 2 });
    for (const workflow_id of ["report_repair", "office_message", "document_answers"]) {
      expect((await caller.run("select_workflow", { workflow_id })).isError).toBe(false);
      expect(
        await recordStatedPreferences(
          db,
          { db, callStore: store, ctx: caller.ctx, log },
          { bedrooms: 3 },
        ),
      ).toEqual({});
      const definitions = await caller.configuredDefinitions(caller.ctx.identityEpoch ?? "");
      expect(JSON.stringify(definitions)).not.toContain("statedLeasingPreferences");
      expect((await store.findById(callId))?.statedLeasingPreferences).toEqual({ bedrooms: 2 });
    }
    if (!call?.twilioCallSid) throw new Error("missing call sid");
    await store.close(call.twilioCallSid, "completed", 60);
    expect((await store.findById(callId))?.statedLeasingPreferences).toBeNull();
  });
  it("carries no saved caller across a switch when the call saved two leads", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    for (const lead of [
      { name: "Sam Example", phone: "+15550000001" },
      { name: "Alex Example", phone: "+15550000002" },
    ])
      expect((await caller.run("tour_interest", lead)).isError).toBe(false);
    expect(
      (await caller.run("select_workflow", { workflow_id: "availability_answers" })).isError,
    ).toBe(false);
    expect((await caller.run("select_workflow", { workflow_id: "tours" })).isError).toBe(false);
    const { callRecords } = await caller.configuredDefinitions(caller.ctx.identityEpoch ?? "");
    expect(callRecords).not.toContain("Example");
  });

  it("carries only tool records across a leasing switch, never what the caller said", async () => {
    const org = await configured();
    await request(org.apiKey, "POST", `/v1/properties/${org.propertyId}/listings`, {
      label: "Birch",
      unitId: null,
      bedrooms: 2,
      bathrooms: 1,
      squareFeet: 900,
      rentMin: 1800,
      rentMax: null,
      deposit: 750,
      availableDate: null,
      availableCount: 1,
      leaseLengths: [12],
      special: null,
      status: "available",
      source: "manual",
    });
    const caller = await makeTourCall(org, "+15550000002");
    const callId = caller.ctx.callId;
    expect(
      (await caller.run("select_workflow", { workflow_id: "availability_answers" })).isError,
    ).toBe(false);
    await store.appendTurn(callId, {
      role: "caller",
      content: "PRIVATE words the caller said before the switch",
    });
    const input = { bedrooms: 2, max_rent: null, move_in_date: null };
    const run = await caller.run("search_listings", input);
    await store.appendTurn(callId, {
      role: "tool",
      content: run.output,
      toolName: "search_listings",
      toolInput: input,
      toolOutput: { output: run.output, isError: run.isError },
    });
    expect((await caller.run("select_workflow", { workflow_id: "tours" })).isError).toBe(false);
    const { callRecords } = await caller.configuredDefinitions(caller.ctx.identityEpoch ?? "");
    expect(callRecords).toContain("Birch");
    expect(callRecords).not.toContain("PRIVATE");
  });

  it("keeps what tools returned and stored across switches: listings, the saved caller and the tour", async () => {
    const org = await configured();
    const listing = (label: string, bedrooms: number, rentMin: number) => ({
      label,
      unitId: null,
      bedrooms,
      bathrooms: bedrooms,
      squareFeet: 900,
      rentMin,
      rentMax: null,
      deposit: 750,
      availableDate: null,
      availableCount: 1,
      leaseLengths: [12],
      special: null,
      status: "available",
      source: "manual",
    });
    const create = async (body: object) => {
      const created = await request(
        org.apiKey,
        "POST",
        `/v1/properties/${org.propertyId}/listings`,
        body,
      );
      expect(created.status).toBe(201);
      return created.body.id as string;
    };
    const cedar = await create(listing("Cedar", 2, 2100));
    const willow = await create(listing("Willow", 1, 1495));
    const caller = await makeTourCall(org, "+15550000001");
    const callId = caller.ctx.callId;
    expect(
      (await caller.run("select_workflow", { workflow_id: "availability_answers" })).isError,
    ).toBe(false);
    for (const bedrooms of [2, 3, 1]) {
      const input = { bedrooms, max_rent: null, move_in_date: null };
      const run = await caller.run("search_listings", input);
      await store.appendTurn(callId, {
        role: "tool",
        content: run.output,
        toolName: "search_listings",
        toolInput: input,
        toolOutput: { output: run.output, isError: run.isError },
      });
    }
    expect((await caller.run("select_workflow", { workflow_id: "tours" })).isError).toBe(false);
    const before = await caller.configuredDefinitions(caller.ctx.identityEpoch ?? "");
    expect(before.callRecords).toContain(cedar);
    expect(before.callRecords).toContain(willow);
    expect(before.callRecords).toContain('"savedCaller":null');
    const booked = await caller.run("tour_book", {
      name: "Sam Example",
      phone: "5552010123",
      start: "2030-01-02T15:00:00.000Z",
      listing_id: null,
      bedrooms: 2,
    });
    expect(booked.isError).toBe(false);
    const [tour] = await db.select().from(tours);
    expect(tour?.listingId).toBe(cedar);
    expect(
      (await caller.run("select_workflow", { workflow_id: "availability_answers" })).isError,
    ).toBe(false);
    expect((await caller.run("select_workflow", { workflow_id: "tours" })).isError).toBe(false);
    const after = await caller.configuredDefinitions(caller.ctx.identityEpoch ?? "");
    expect(after.callRecords).toContain(
      '"savedCaller":{"name":"Sam Example","phone":"+15552010123"}',
    );
    expect(after.callRecords).toContain(`"id":"${tour?.id}"`);
    expect(after.callRecords).toContain("do not ask for them again");
    expect((await caller.run("select_workflow", { workflow_id: "document_answers" })).isError).toBe(
      false,
    );
    expect((await caller.configuredDefinitions(caller.ctx.identityEpoch ?? "")).callRecords).toBe(
      "",
    );
    await summarizeCall(db, callId);
    const [lead] = await db.select().from(leads);
    expect(lead?.summary).toContain(
      "Asked: 2-bedroom homes; 3-bedroom homes (none available); 1-bedroom homes.",
    );
    expect(lead?.summary).toContain(
      "Next: tour booked for Wednesday, January 2, 2030 at 10:00 AM EST at Cedar.",
    );
  });

  it("keeps what an earlier call asked when a later call on the same lead is summarized", async () => {
    const org = await configured();
    const listing = (label: string, bedrooms: number) => ({
      label,
      unitId: null,
      bedrooms,
      bathrooms: bedrooms,
      squareFeet: 900,
      rentMin: 1495,
      rentMax: null,
      deposit: 750,
      availableDate: null,
      availableCount: 1,
      leaseLengths: [12],
      special: null,
      status: "available",
      source: "manual",
    });
    for (const body of [listing("Cedar", 2), listing("Willow", 1)])
      expect(
        (await request(org.apiKey, "POST", `/v1/properties/${org.propertyId}/listings`, body))
          .status,
      ).toBe(201);
    const first = await makeTourCall(org, "+15550000001");
    expect(
      (await first.run("select_workflow", { workflow_id: "availability_answers" })).isError,
    ).toBe(false);
    for (const bedrooms of [2, 3, 1]) {
      const input = { bedrooms, max_rent: null, move_in_date: null };
      const run = await first.run("search_listings", input);
      await store.appendTurn(first.ctx.callId, {
        role: "tool",
        content: run.output,
        toolName: "search_listings",
        toolInput: input,
        toolOutput: { output: run.output, isError: run.isError },
      });
    }
    expect((await first.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    const inquiry = await first.run("save_leasing_inquiry", {
      name: "Sam Example",
      phone: "+15552010123",
      email: null,
      moveInDate: "2030-03-01",
      bedrooms: 1,
      budget: null,
      pets: null,
      leaseLength: null,
      source: null,
      questions: ["Will a one bedroom home still be available in January?"],
      nextStep: null,
      consent: null,
    });
    expect(inquiry.isError).toBe(false);
    expect((await first.run("select_workflow", { workflow_id: "tours" })).isError).toBe(false);
    expect(
      (
        await first.run("tour_book", {
          name: "Sam Example",
          phone: "+15552010123",
          start: "2030-01-02T15:00:00.000Z",
          listing_id: null,
          bedrooms: 2,
        })
      ).isError,
    ).toBe(false);
    await summarizeCall(db, first.ctx.callId);
    const asked =
      "Asked: Will a one bedroom home still be available in January?; 2-bedroom homes; 3-bedroom homes (none available); 1-bedroom homes.";
    expect((await db.select().from(leads))[0]?.summary).toContain(asked);
    const second = await makeTourCall(org, "+15552010123");
    const found = await second.run("tour_find", { name: "Sam Example", phone: "+15552010123" });
    const [tour] = JSON.parse(found.output).tours;
    const moved = await second.run("tour_move", {
      name: "Sam Example",
      phone: "+15552010123",
      id: tour.id,
      start: "2030-01-02T16:30:00.000Z",
    });
    expect(moved.isError).toBe(false);
    await summarizeCall(db, second.ctx.callId);
    const [lead] = await db.select().from(leads);
    if (!lead) throw new Error("missing lead");
    expect(lead.summary).toContain(asked);
    expect(lead.summary).toContain(
      "Next: tour booked for Wednesday, January 2, 2030 at 11:30 AM EST at Cedar.",
    );
    expect(lead.summary).not.toContain("?.");
    const api = await request(org.apiKey, "GET", `/v1/leads/${lead.id}`);
    expect(api.body.summary).toBe(lead.summary);
    const key = await createApiKey(db, org.orgId, "lead reader", { scopes: ["read"] });
    const result = await mcp.handle(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "lead_get", arguments: { id: lead.id } },
      },
      { surface: "mcp", orgId: org.orgId, keyId: key.row.id, scopes: ["read"], propertyIds: null },
    );
    const payload = (result as { result: { content: { text: string }[] } }).result;
    expect(JSON.parse(payload.content[0]?.text ?? "null").summary).toBe(lead.summary);
  });
  it("ends the asked list with one mark when the last question already has one", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    const saved = await caller.run("save_leasing_inquiry", {
      name: "Sam Example",
      phone: "+15552010123",
      email: null,
      moveInDate: "2030-03-01",
      bedrooms: 1,
      budget: null,
      pets: null,
      leaseLength: null,
      source: null,
      questions: ["Is parking included? "],
      nextStep: null,
      consent: null,
    });
    expect(saved.isError).toBe(false);
    await summarizeCall(db, caller.ctx.callId);
    expect((await db.select().from(leads))[0]?.summary).toContain(
      "Asked: Is parking included? Next:",
    );
  });
  it("does not show a lead from an earlier call as the saved caller", async () => {
    const org = await configured();
    await fixtureTour(org, { name: "Alex Earlier", phone: "+15550000001" });
    const caller = await makeTourCall(org, "+15550000001");
    expect(
      (await caller.run("tour_interest", { name: "Sam Example", phone: "+15550000001" })).isError,
    ).toBe(false);
    expect(
      (await caller.run("select_workflow", { workflow_id: "availability_answers" })).isError,
    ).toBe(false);
    const records = (await caller.configuredDefinitions(caller.ctx.identityEpoch ?? ""))
      .callRecords;
    expect(records).not.toContain("Alex Earlier");
    expect(records).not.toContain("2030-01-02");
  });

  it("carries listing search preferences across a workflow switch into a booked lead", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    expect(
      (await caller.run("select_workflow", { workflow_id: "availability_answers" })).isError,
    ).toBe(false);
    expect(
      (
        await caller.run("search_listings", {
          bedrooms: 2,
          max_rent: null,
          move_in_date: "2030-03-01",
        })
      ).isError,
    ).toBe(false);
    expect((await caller.run("select_workflow", { workflow_id: "tours" })).isError).toBe(false);
    expect(
      (
        await caller.run("tour_book", {
          name: "Sam Example",
          phone: "+15550000001",
          start: "2030-01-02T15:00:00.000Z",
          listing_id: null,
        })
      ).isError,
    ).toBe(false);
    await summarizeCall(db, caller.ctx.callId);
    const [lead] = await db.select().from(leads);
    expect(lead).toMatchObject({ bedrooms: 2, moveInDate: "2030-03-01" });
    expect(lead?.summary).toContain("Bedrooms: 2");
    expect(lead?.summary).toContain("Move-in: 2030-03-01");
  });
  it.each(["tour_interest", "tour_book"] as const)(
    "keeps a different person separate when using %s",
    async (tool) => {
      const org = await configured();
      const caller = await makeTourCall(org, "+15550000001");
      expect(
        (
          await caller.run(tool, {
            name: "Sam Example",
            phone: "+15550000001",
            bedrooms: 2,
            ...(tool === "tour_book"
              ? { start: "2030-01-02T14:00:00.000Z", listing_id: null }
              : {}),
          })
        ).isError,
      ).toBe(false);
      expect(
        (
          await caller.run(tool, {
            name: "Alex Example",
            phone: "+15550000002",
            ...(tool === "tour_book"
              ? { start: "2030-01-02T15:00:00.000Z", listing_id: null }
              : {}),
          })
        ).isError,
      ).toBe(false);
      const rows = await db.select().from(leads);
      expect(rows).toHaveLength(2);
      expect(rows.find((lead) => lead.name === "Sam Example")).toMatchObject({
        phone: "+15550000001",
        bedrooms: 2,
      });
      expect(rows.find((lead) => lead.name === "Alex Example")).toMatchObject({
        phone: "+15550000002",
        bedrooms: null,
      });
      expect((await store.findById(caller.ctx.callId))?.statedLeasingPreferences).toEqual({
        bedrooms: 2,
      });
      if (tool === "tour_book") expect(await db.select().from(tours)).toHaveLength(2);
    },
  );

  it("clears consent when the caller corrects their phone", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    expect(
      (await caller.run("tour_interest", { name: "Sam Example", phone: "+15550000001" })).isError,
    ).toBe(false);
    await db.update(leads).set({ consent: true, consentWording: "test", consentAt: new Date() });
    expect(
      (await caller.run("tour_interest", { name: "Sam Example", phone: "+15550000002" })).isError,
    ).toBe(false);
    expect((await db.select().from(leads))[0]).toMatchObject({
      phone: "+15550000002",
      consent: null,
      consentWording: null,
      consentAt: null,
    });
  });

  it.each(["inquiry-first", "tour-first"] as const)(
    "keeps the original name when the same caller uses a shorter name (%s)",
    async (order) => {
      const org = await configured();
      const caller = await makeTourCall(org, "+15550000001");
      const inquiry = (name: string) => ({
        name,
        phone: "+15550000001",
        email: null,
        moveInDate: "2030-03-01",
        bedrooms: 2,
        budget: null,
        pets: null,
        leaseLength: null,
        source: null,
        questions: [],
        nextStep: null,
        consent: null,
      });
      if (order === "inquiry-first") {
        expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(
          false,
        );
        expect((await caller.run("save_leasing_inquiry", inquiry("Sam Example"))).isError).toBe(
          false,
        );
        expect((await caller.run("select_workflow", { workflow_id: "tours" })).isError).toBe(false);
        expect(
          (
            await caller.run("tour_book", {
              name: "Sam",
              phone: "+15550000001",
              start: "2030-01-02T15:00:00.000Z",
              listing_id: null,
            })
          ).isError,
        ).toBe(false);
      } else {
        expect(
          (
            await caller.run("tour_interest", {
              name: "Sam Example",
              phone: "+15550000001",
              budget: 1900,
            })
          ).isError,
        ).toBe(false);
        expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(
          false,
        );
        expect((await caller.run("save_leasing_inquiry", inquiry("Sam"))).isError).toBe(false);
      }
      const rows = await db.select().from(leads);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ name: "Sam Example", bedrooms: 2, moveInDate: "2030-03-01" });
      if (order === "tour-first") expect(rows[0]?.budget).toBe(1900);
    },
  );

  it("does not move another person's tour after recording a lead in the same call", async () => {
    const org = await configured();
    const other = await fixtureTour(org, { name: "Alex Example", phone: "+15550000002" });
    const caller = await makeTourCall(org, "+15550000001");
    expect(
      (await caller.run("tour_interest", { name: "Sam Example", phone: "+15550000001" })).isError,
    ).toBe(false);
    expect(
      (
        await caller.run("tour_move", {
          id: other.tour.id,
          name: "Alex Example",
          phone: "+15550000002",
          start: "2030-01-02T15:00:00.000Z",
          bedrooms: 2,
        })
      ).isError,
    ).toBe(true);
    const [tour] = await db.select().from(tours).where(eq(tours.id, other.tour.id));
    expect(tour?.startAt.toISOString()).toBe("2030-01-02T14:00:00.000Z");
    expect(
      (await db.select().from(leadEvents).where(eq(leadEvents.callId, caller.ctx.callId))).map(
        (event) => event.leadId,
      ),
    ).not.toContain(other.lead.id);
  });
  it("carries a caller's stated preferences through a booking session and summary", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    let request = 0;
    const anthropic = {
      messages: {
        stream() {
          const first = request++ === 0;
          return {
            async *[Symbol.asyncIterator]() {},
            async finalMessage() {
              return {
                stop_reason: first ? "tool_use" : "end_turn",
                content: first
                  ? [
                      {
                        type: "tool_use",
                        id: "book",
                        name: "tour_book",
                        input: {
                          name: "Sam Example",
                          phone: "+15550000001",
                          start: "2030-01-02T15:00:00.000Z",
                          listing_id: null,
                          bedrooms: 2,
                          moveInDate: "2030-03-01",
                        },
                      },
                    ]
                  : [],
              };
            },
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const agent = new ClaudeVoiceAgentFactory({
      anthropic,
      db,
      callStore: store,
      model: "test",
    }).create(caller.ctx, log);
    for await (const _ of agent.respond(
      "I want two bedrooms and plan to move in March. Please book my tour.",
      { signal: new AbortController().signal },
    )) {
    }
    await summarizeCall(db, caller.ctx.callId);
    const [lead] = await db.select().from(leads);
    expect(lead).toMatchObject({ bedrooms: 2, moveInDate: "2030-03-01" });
    expect(lead?.summary).toContain("Bedrooms: 2");
    expect(lead?.summary).toContain("Move-in: 2030-03-01");
  });
  it("retains stated preferences when a session switches from availability to booking", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    expect(
      (await caller.run("select_workflow", { workflow_id: "availability_answers" })).isError,
    ).toBe(false);
    const actions = [
      {
        name: "search_listings",
        input: { bedrooms: 2, max_rent: null, move_in_date: "2030-03-01" },
      },
      { name: "select_workflow", input: { workflow_id: "tours" } },
      {
        name: "tour_book",
        input: {
          name: "Sam Example",
          phone: "+15550000001",
          start: "2030-01-02T15:00:00.000Z",
          listing_id: null,
        },
      },
    ];
    let index = 0;
    const anthropic = {
      messages: {
        stream() {
          const action = actions[index++];
          return {
            async *[Symbol.asyncIterator]() {},
            async finalMessage() {
              return {
                stop_reason: action ? "tool_use" : "end_turn",
                content: action ? [{ type: "tool_use", id: `tool-${index}`, ...action }] : [],
              };
            },
            abort() {},
          };
        },
      },
    } as unknown as Anthropic;
    const factory = new ClaudeVoiceAgentFactory({ anthropic, db, callStore: store, model: "test" });
    for await (const _ of factory
      .create(caller.ctx, log)
      .respond("I'm looking for two bedrooms and plan to move in March. I'd like a tour.", {
        signal: new AbortController().signal,
      })) {
    }
    for await (const _ of factory
      .create(caller.ctx, log)
      .respond("Please book the first slot.", { signal: new AbortController().signal })) {
    }
    await summarizeCall(db, caller.ctx.callId);
    const [lead] = await db.select().from(leads);
    expect(lead).toMatchObject({ bedrooms: 2, moveInDate: "2030-03-01" });
    expect(lead?.summary).toContain("Bedrooms: 2");
    expect(lead?.summary).toContain("Move-in: 2030-03-01");
  });
  it.each(["tour_interest", "tour_book", "tour_move"] as const)(
    "%s retains preferences already stated by the caller",
    async (tool) => {
      const org = await configured();
      const existing = tool === "tour_move" ? await fixtureTour(org) : null;
      const caller = await makeTourCall(org, "+15550000001");
      const input = {
        name: "Sam Example",
        phone: "+15550000001",
        bedrooms: 2,
        moveInDate: "2030-03-01",
        ...(tool === "tour_book" ? { start: "2030-01-02T15:00:00.000Z", listing_id: null } : {}),
        ...(existing ? { id: existing.tour.id, start: "2030-01-02T15:00:00.000Z" } : {}),
      };
      expect((await caller.run(tool, input)).isError).toBe(false);
      const [lead] = await db.select().from(leads);
      if (!lead) throw new Error("missing lead");
      expect(lead?.bedrooms).toBe(2);
      expect(lead?.moveInDate).toBe("2030-03-01");
      await summarizeCall(db, caller.ctx.callId);
      const [summarized] = await db.select().from(leads).where(eq(leads.id, lead.id));
      expect(summarized?.summary).toContain("Bedrooms: 2");
      expect(summarized?.summary).toContain("Move-in: 2030-03-01");
    },
  );

  it("does not expose protected characteristic fields in tour tools", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    const tools = caller.definitions.filter((tool) =>
      ["tour_interest", "tour_book", "tour_move"].includes(tool.name),
    );
    expect(tools).toHaveLength(3);
    for (const tool of tools) {
      const schema = JSON.stringify(tool.input_schema);
      for (const field of [
        "children",
        "race",
        "religion",
        "sex",
        "nationalOrigin",
        "disability",
        "familialStatus",
        "incomeSource",
      ]) {
        expect(schema).not.toContain(`"${field}"`);
      }
      expect(tool.description).toContain("Do not record protected characteristics");
    }
  });
  it("asks for a day instead of saving a month-only move-in date in every leasing tool", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    const ask =
      "Ask the caller once for a rough day, offering the first day of the month they mean";
    const tourTools = caller.definitions.filter((tool) =>
      ["tour_interest", "tour_book", "tour_move"].includes(tool.name),
    );
    expect(tourTools).toHaveLength(3);
    for (const tool of tourTools) {
      const description = JSON.stringify(tool.input_schema);
      expect(description).toContain("Full date YYYY-MM-DD that the caller said or accepted");
      expect(description).toContain(ask);
    }
    const tour = await caller.run("tour_book", {
      name: "Sam Example",
      phone: "+15550000001",
      start: "2030-01-02T14:00:00.000Z",
      listing_id: null,
      moveInDate: "2030-01",
    });
    expect(tour.isError).toBe(true);
    expect(tour.output).toContain("moveInDate: needs a full date YYYY-MM-DD");
    expect(tour.output).toContain(ask);
    expect(
      (await caller.run("select_workflow", { workflow_id: "availability_answers" })).isError,
    ).toBe(false);
    const search = await caller.run("search_listings", {
      bedrooms: 2,
      max_rent: null,
      move_in_date: "January",
    });
    expect(search.isError).toBe(true);
    expect(search.output).toContain(
      "move_in_date: needs a full date YYYY-MM-DD that the caller said or accepted. For a month or season, search with null.",
    );
    expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    const inquiry = {
      name: "Sam Example",
      phone: "+15550000001",
      email: null,
      moveInDate: "Around January, flexible",
      bedrooms: 2,
      budget: null,
      pets: null,
      leaseLength: null,
      source: null,
      questions: [],
      nextStep: null,
      consent: null,
    };
    const definition = JSON.stringify(
      caller.definitions.find((tool) => tool.name === "save_leasing_inquiry")?.input_schema,
    );
    expect(definition).toContain(ask);
    const month = await caller.run("save_leasing_inquiry", inquiry);
    expect(month).toMatchObject({ isError: true });
    expect(month.output).toBe(
      `The inquiry was not saved. moveInDate: needs a full date YYYY-MM-DD; a month or season alone is not enough. ${ask}, and use the day they say or accept. If they answer with only that month again, do not ask again: give no date, and the server saves the first of that month and notes that the day is flexible.`,
    );
    const missing = await caller.run("save_leasing_inquiry", { ...inquiry, moveInDate: null });
    expect(missing).toMatchObject({
      isError: true,
      output: `The inquiry was not saved. moveInDate is required. ${ask}, and use the day they say or accept. If they answer with only that month again, do not ask again: give no date, and the server saves the first of that month and notes that the day is flexible.`,
    });
    expect(await db.select().from(leads)).toHaveLength(0);
    const saved = await caller.run("save_leasing_inquiry", {
      ...inquiry,
      moveInDate: "2031-01-01",
    });
    expect(saved.isError).toBe(false);
    expect((await db.select().from(leads))[0]?.moveInDate).toBe("2031-01-01");
  });

  it.each([
    ["Around January, flexible.", "2027-01-01", true],
    ["January.", "2027-01-01", true],
    ["January fifteenth", null, false],
    ["Late January.", null, false],
    ["No, February would be better.", null, false],
  ])(
    "after one move-in question, saves the first of a month the caller repeats: %j",
    async (answer, saved, flexible) => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-16T04:00:00Z") });
      try {
        const org = await configured();
        const caller = await makeTourCall(org, "+15550000001");
        expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(
          false,
        );
        caller.ctx.retellTranscript = [
          { role: "user", content: "I'd like to leave my details for a one bedroom." },
          { role: "agent", content: "When are you hoping to move in?" },
          { role: "user", content: "Around January, flexible." },
          { role: "agent", content: "Would January first work as a rough move-in date?" },
          { role: "user", content: answer },
        ];
        const result = await caller.run("save_leasing_inquiry", {
          name: "Sam Example",
          phone: "+15550000001",
          email: null,
          moveInDate: null,
          bedrooms: 1,
          budget: null,
          pets: null,
          leaseLength: null,
          source: null,
          questions: [],
          nextStep: null,
          consent: null,
        });
        const [lead] = await db.select().from(leads);
        if (!saved) {
          expect(result.isError).toBe(true);
          expect(result.output).toContain("moveInDate is required.");
          expect(lead).toBeUndefined();
          return;
        }
        expect(result.isError).toBe(false);
        expect(lead?.moveInDate).toBe(saved);
        expect(lead?.nextStep).toBe(
          flexible
            ? "Confirm the move-in day: the caller is flexible within January, saved as the first."
            : null,
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("adds the flexible move-in note after the agent's own next step", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-16T04:00:00Z") });
    try {
      const org = await configured();
      const caller = await makeTourCall(org, "+15550000001");
      expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
      caller.ctx.retellTranscript = [
        { role: "agent", content: "Would January first work as a rough move-in date?" },
        { role: "user", content: "Around January, flexible." },
      ];
      const result = await caller.run("save_leasing_inquiry", {
        name: "Sam Example",
        phone: "+15550000001",
        email: null,
        moveInDate: null,
        bedrooms: 1,
        budget: null,
        pets: null,
        leaseLength: null,
        source: null,
        questions: [],
        nextStep: "Call back Friday",
        consent: null,
      });
      expect(result.isError).toBe(false);
      expect((await db.select().from(leads))[0]?.nextStep).toBe(
        "Call back Friday. Confirm the move-in day: the caller is flexible within January, saved as the first.",
      );
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps a day the caller names after the move-in question", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    caller.ctx.retellTranscript = [
      { role: "agent", content: "Would January first work as a rough move-in date?" },
      { role: "user", content: "January fifteenth" },
    ];
    const result = await caller.run("save_leasing_inquiry", {
      name: "Sam Example",
      phone: "+15550000001",
      email: null,
      moveInDate: "2027-01-15",
      bedrooms: 1,
      budget: null,
      pets: null,
      leaseLength: null,
      source: null,
      questions: [],
      nextStep: null,
      consent: null,
    });
    expect(result.isError).toBe(false);
    const [lead] = await db.select().from(leads);
    expect(lead).toMatchObject({ moveInDate: "2027-01-15", nextStep: null });
  });
  it("does not find, move, or cancel another number without the matching name", async () => {
    const org = await configured();
    const { tour } = await fixtureTour(org);
    const caller = await makeTourCall(org, "+15550000002");
    const identity = { phone: "+15550000001", name: null };
    expect(JSON.parse((await caller.run("tour_find", identity)).output).tours).toEqual([]);
    expect(
      (
        await caller.run("tour_move", {
          ...identity,
          id: tour.id,
          start: "2030-01-02T15:00:00.000Z",
        })
      ).isError,
    ).toBe(true);
    expect((await caller.run("tour_cancel", { ...identity, id: tour.id })).isError).toBe(true);
    expect((await db.select().from(tours).where(eq(tours.id, tour.id)))[0]?.status).toBe("booked");
  });

  it("records tour interest without offering slots when tours are not configured", async () => {
    const org = await seedOrg(db);
    const caller = await makeTourCall(org, "+15550000001");
    const result = JSON.parse(
      (
        await caller.run("tour_slots", {
          from: "2030-01-02",
          through: "2030-01-02",
          earliest: null,
          latest: null,
        })
      ).output,
    );
    expect(result.configured).toBe(false);
    expect(result.slots).toEqual([]);
    expect(
      (await caller.run("tour_interest", { name: "Sam Example", phone: "+15550000001" })).isError,
    ).toBe(false);
    expect((await db.select().from(leads))[0]?.nextStep).toContain("tour");
  });

  it("does not move or cancel a past tour from a call", async () => {
    const org = await configured();
    const { tour } = await fixtureTour(org, { start: "2029-12-31T14:00:00Z" });
    const caller = await makeTourCall(org, "+15550000001");
    const identity = { phone: null, name: null, id: tour.id };
    expect(
      (await caller.run("tour_move", { ...identity, start: "2030-01-02T15:00:00.000Z" })).isError,
    ).toBe(true);
    expect((await caller.run("tour_cancel", identity)).isError).toBe(true);
    expect((await db.select().from(tours).where(eq(tours.id, tour.id)))[0]?.status).toBe("booked");
  });

  it("hides other properties from scoped tour reads and changes", async () => {
    const org = await configured();
    const { tour } = await fixtureTour(org);
    const [other] = await db
      .insert(properties)
      .values({ orgId: org.orgId, name: "Other", address: "Other" })
      .returning();
    if (!other) throw new Error("missing property");
    const scoped = await createApiKey(db, org.orgId, "scoped tours", {
      scopes: ["read", "write"],
      propertyIds: [other.id],
    });
    const unknown = "00000000-0000-4000-8000-000000000099";
    for (const [method, path, body] of [
      ["GET", `/v1/tours/${tour.id}`, undefined],
      ["GET", `/v1/tours?propertyId=${org.propertyId}`, undefined],
      ["PATCH", `/v1/tours/${tour.id}`, { startAt: "2030-01-02T15:00:00.000Z" }],
      ["POST", `/v1/tours/${tour.id}/cancel`, undefined],
      [
        "GET",
        `/v1/properties/${org.propertyId}/tour-slots?from=2030-01-02&through=2030-01-02`,
        undefined,
      ],
      ["GET", `/v1/properties/${org.propertyId}/tour-settings`, undefined],
    ] as const)
      expect((await request(scoped.key, method, path, body)).status).toBe(404);
    expect(await request(scoped.key, "GET", `/v1/tours/${tour.id}`)).toEqual(
      await request(scoped.key, "GET", `/v1/tours/${unknown}`),
    );
    expect(
      await request(scoped.key, "GET", `/v1/properties/${org.propertyId}/tour-settings`),
    ).toEqual(await request(scoped.key, "GET", `/v1/properties/${unknown}/tour-settings`));
  });

  it("offers to move an existing upcoming tour instead of booking another on a call", async () => {
    const org = await configured();
    const { lead } = await fixtureTour(org);
    const caller = await makeTourCall(org, lead.phone);
    const result = await caller.run("tour_book", {
      name: lead.name,
      phone: lead.phone,
      start: "2030-01-02T15:00:00.000Z",
      listing_id: null,
    });
    expect(result.isError).toBe(false);
    expect(result.output).toContain("Offer to move");
    const alternate = await caller.run("tour_book", {
      name: lead.name,
      phone: "+15550000009",
      start: "2030-01-02T15:00:00.000Z",
      listing_id: null,
    });
    expect(alternate.output).toContain("Offer to move");
    expect(await db.select().from(tours)).toHaveLength(1);
    expect(await db.select().from(leads)).toHaveLength(1);
    expect(
      (
        await request(org.apiKey, "POST", "/v1/tours", {
          propertyId: org.propertyId,
          leadId: lead.id,
          startAt: "2030-01-02T15:00:00.000Z",
        })
      ).status,
    ).toBe(201);
  });

  it("filters slots by local time and returns at most six through call and API", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    const query = { from: "2030-01-04", through: "2030-01-04", earliest: "15:00", latest: "16:00" };
    const result = JSON.parse((await caller.run("tour_slots", query)).output);
    const api = await request(
      org.apiKey,
      "GET",
      `/v1/properties/${org.propertyId}/tour-slots?from=${query.from}&through=${query.through}&earliest=15:00&latest=16:00`,
    );
    expect(api.status).toBe(200);
    expect(result.slots.map((slot: { start: string }) => slot.start)).toEqual([
      "2030-01-04T20:00:00.000Z",
      "2030-01-04T20:30:00.000Z",
      "2030-01-04T21:00:00.000Z",
    ]);
    expect(api.body.slots.map((slot: { start: string }) => slot.start)).toEqual(
      result.slots.map((slot: { start: string }) => slot.start),
    );
    expect(
      (
        await request(
          org.apiKey,
          "GET",
          `/v1/properties/${org.propertyId}/tour-slots?from=${query.from}&through=${query.through}`,
        )
      ).body.slots,
    ).toHaveLength(6);
  });

  it("includes recent cancelled tours and excludes old tours from the calendar feed", async () => {
    const org = await configured();
    const old = await fixtureTour(org, {
      start: "2029-12-01T12:00:00Z",
      name: "Old",
      phone: "+15550000001",
    });
    const recent = await fixtureTour(org, {
      start: "2029-12-02T12:00:00Z",
      status: "cancelled",
      name: "Cancelled",
      phone: "+15550000002",
    });
    const future = await fixtureTour(org, {
      start: "2030-01-02T14:00:00Z",
      name: "Future",
      phone: "+15550000003",
    });
    const feed = await request(org.apiKey, "POST", `/v1/properties/${org.propertyId}/tour-feed`);
    const body = await (await app.request(feed.body.url)).text();
    expect(body).not.toContain(old.tour.id);
    expect(body).toContain(recent.tour.id);
    expect(body).toContain(future.tour.id);
    expect(body).toContain("STATUS:CANCELLED");
    expect(body).toContain("LAST-MODIFIED:");
  });

  it("creates, rotates, and revokes the feed through remote admin MCP", async () => {
    const org = await configured();
    const key = await createApiKey(db, org.orgId, "calendar admin", {
      scopes: ["read", "write", "admin"],
    });
    const actor: Actor = {
      surface: "mcp",
      orgId: org.orgId,
      keyId: key.row.id,
      scopes: ["read", "write", "admin"],
      propertyIds: null,
    };
    const call = async (name: string) => {
      const result = await mcp.handle(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: { propertyId: org.propertyId } },
        },
        actor,
      );
      const payload = (result as { result: { isError?: boolean; content: { text: string }[] } })
        .result;
      expect(payload.isError).not.toBe(true);
      return JSON.parse(payload.content[0]?.text ?? "null");
    };
    const created = await call("tour_feed_create");
    expect((await app.request(created.url)).status).toBe(200);
    const rotated = await call("tour_feed_rotate");
    expect((await app.request(created.url)).status).toBe(404);
    expect((await app.request(rotated.url)).status).toBe(200);
    expect(await call("tour_feed_revoke")).toEqual({ revoked: true });
    expect((await app.request(rotated.url)).status).toBe(404);
    const unprivileged = { ...actor, scopes: ["read", "write"] as const };
    const result = await mcp.handle(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "tour_feed_create", arguments: { propertyId: org.propertyId } },
      },
      unprivileged,
    );
    expect(
      (result as { result?: { isError?: boolean }; error?: unknown }).result?.isError ||
        (result as { error?: unknown }).error,
    ).toBeTruthy();
  });
  it("serializes the last capacity place across separate database connections", async () => {
    const org = await configured();
    const [property] = await db.select().from(properties).where(eq(properties.id, org.propertyId));
    const [first, second] = await db
      .insert(leads)
      .values([
        { orgId: org.orgId, propertyId: org.propertyId, name: "First", phone: "+15550000001" },
        { orgId: org.orgId, propertyId: org.propertyId, name: "Second", phone: "+15550000002" },
      ])
      .returning();
    if (!property || !first || !second) throw new Error("missing fixture");
    const other = testDb();
    try {
      const attempt = (connection: typeof db, leadId: string) =>
        connection.transaction((tx) =>
          bookTour(tx, {
            property,
            leadId,
            listingId: null,
            startAt: new Date("2030-01-02T14:00:00Z"),
            guide: null,
            notes: null,
            sourceCallId: null,
            createdBy: "test",
          }),
        );
      const results = await Promise.allSettled([
        attempt(db, first.id),
        attempt(other.db, second.id),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const failure = results.find((result) => result.status === "rejected");
      expect(failure?.status === "rejected" && failure.reason.status).toBe(409);
      expect(await db.select().from(tours)).toHaveLength(1);
    } finally {
      other.sqlite.close();
    }
  });
  it("shares the registry across HTTP and MCP, serializes capacity races and rotates a private feed", async () => {
    const org = await configured();
    const actor: Actor = {
      surface: "mcp",
      orgId: org.orgId,
      keyId: null,
      scopes: ["read", "write", "admin"],
      propertyIds: null,
    };
    const result = await mcp.handle(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "tour_settings_get", arguments: { propertyId: org.propertyId } },
      },
      actor,
    );
    const payload = (result as { result: { content: { text: string }[] } }).result.content[0]?.text;
    expect(JSON.parse(payload ?? "null").settings).toEqual(settings);
    const available = await request(
      org.apiKey,
      "GET",
      `/v1/properties/${org.propertyId}/tour-slots?from=2030-01-02&through=2030-01-02`,
    );
    expect(available.status).toBe(200);
    const startAt = available.body.slots[0].start;
    const a = await request(org.apiKey, "POST", "/v1/leads", {
      propertyId: org.propertyId,
      name: "Sam Example",
      phone: "+15550000001",
      bedrooms: 2,
    });
    const b = await request(org.apiKey, "POST", "/v1/leads", {
      propertyId: org.propertyId,
      name: "Alex Example",
      phone: "+15550000002",
    });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    await db.insert(webhookEndpoints).values({
      orgId: org.orgId,
      url: "https://example.com/hook",
      secret: "test",
      events: ["tour.booked", "tour.updated"],
    });
    const book = (leadId: string, key: string) =>
      request(
        org.apiKey,
        "POST",
        "/v1/tours",
        { propertyId: org.propertyId, leadId, startAt },
        key,
      );
    const race = await Promise.all([book(a.body.id, "race-a"), book(b.body.id, "race-b")]);
    expect(race.map((item) => item.status).sort()).toEqual([201, 409]);
    const winner = race.find((item) => item.status === 201);
    expect(winner).toBeDefined();
    const winnerKey = winner?.body.leadId === a.body.id ? "race-a" : "race-b";
    expect((await book(winner?.body.leadId, winnerKey)).body.id).toBe(winner?.body.id);
    const lead = await db.select().from(leads).where(eq(leads.id, winner?.body.leadId));
    expect(lead[0]?.status).toBe("tour_booked");
    expect(
      (
        await db
          .select()
          .from(leadEvents)
          .where(eq(leadEvents.leadId, lead[0]?.id ?? ""))
      ).map((e) => e.kind),
    ).toContain("tour");
    const event = (await db.select().from(webhookDeliveries))[0];
    expect(event?.eventType).toBe("tour.booked");
    expect(JSON.stringify(event?.payload)).not.toContain("Example");
    expect(
      (await request(org.apiKey, "PATCH", `/v1/tours/${winner?.body.id}`, { notes: "Office note" }))
        .status,
    ).toBe(200);
    expect((await db.select().from(webhookDeliveries)).map((item) => item.eventType)).toContain(
      "tour.updated",
    );
    const feed = await request(org.apiKey, "POST", `/v1/properties/${org.propertyId}/tour-feed`);
    expect(feed.status).toBe(201);
    const calendar = await app.request(feed.body.url);
    expect(calendar.status).toBe(200);
    const text = await calendar.text();
    expect(text).toContain("BEGIN:VEVENT");
    expect(text).toContain(lead[0]?.name);
    expect(text).not.toContain(lead[0]?.phone);
    expect(
      (
        await request(org.apiKey, "PUT", `/v1/properties/${org.propertyId}/tour-settings`, {
          ...settings,
          feedIncludePhone: true,
        })
      ).status,
    ).toBe(200);
    expect(await (await app.request(feed.body.url)).text()).toContain(lead[0]?.phone);
    const rotated = await request(
      org.apiKey,
      "POST",
      `/v1/properties/${org.propertyId}/tour-feed/rotate`,
    );
    expect((await app.request(feed.body.url)).status).toBe(404);
    expect((await app.request(rotated.body.url)).status).toBe(200);
    await request(org.apiKey, "DELETE", `/v1/properties/${org.propertyId}/tour-feed`);
    expect((await app.request(rotated.body.url)).status).toBe(404);
    const [other] = await db
      .insert(properties)
      .values({ orgId: org.orgId, name: "Other", address: "Other" })
      .returning();
    if (!other) throw new Error("missing property");
    const scoped = await createApiKey(db, org.orgId, "scoped", {
      scopes: ["read"],
      propertyIds: [other.id],
    });
    expect((await request(scoped.key, "GET", `/v1/tours/${winner?.body.id}`)).status).toBe(404);
    expect(
      (await request(scoped.key, "GET", `/v1/tours?leadId=${winner?.body.leadId}`)).status,
    ).toBe(404);
    expect(
      (await request(scoped.key, "GET", `/v1/properties/${org.propertyId}/tour-settings`)).status,
    ).toBe(404);
    const mcpCreated = await mcp.handle(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "tour_create",
          arguments: {
            propertyId: org.propertyId,
            leadId: b.body.id,
            startAt: available.body.slots[1].start,
            idempotencyKey: "mcp-create",
          },
        },
      },
      actor,
    );
    const mcpBody = JSON.parse(
      (mcpCreated as { result: { content: { text: string }[] } }).result.content[0]?.text ?? "null",
    );
    expect((await request(org.apiKey, "GET", `/v1/tours/${mcpBody.id}`)).body).toEqual(mcpBody);
    expect(
      (await request(org.apiKey, "PATCH", `/v1/tours/${mcpBody.id}`, { status: "no_show" })).status,
    ).toBe(200);
    const deliveries = await db.select().from(webhookDeliveries);
    expect(
      deliveries.some(
        (item) => item.eventType === "tour.updated" && item.payload.status === "no_show",
      ),
    ).toBe(true);
  });

  it("quotes a listing, saves an inquiry and books, then matches the caller to move it", async () => {
    const org = await configured();
    const listing = {
      label: "Studio",
      unitId: null,
      bedrooms: 0,
      bathrooms: 1,
      squareFeet: 500,
      rentMin: 1200,
      rentMax: null,
      deposit: null,
      availableDate: null,
      availableCount: 1,
      leaseLengths: [12],
      special: null,
      status: "available",
      source: "manual",
    };
    const listed = await request(
      org.apiKey,
      "POST",
      `/v1/properties/${org.propertyId}/listings`,
      listing,
    );
    expect(listed.status).toBe(201);
    const [property] = await db.select().from(properties).where(eq(properties.id, org.propertyId));
    const template = LINE_TEMPLATES.find((item) => item.id === "prospective_tenants");
    if (!property || !template) throw new Error("missing fixtures");
    const propertyFixture = property;
    const workflows = template.workflows;
    async function makeCall(sid: string, phone: string) {
      const call = await store.createInbound({
        orgId: org.orgId,
        propertyId: org.propertyId,
        twilioCallSid: sid,
        fromNumber: phone,
        toNumber: "+15550001000",
      });
      const revision = {
        ...resolveLineRevision(undefined, org.propertyId),
        workflows,
      };
      await db
        .update(calls)
        .set({ sessionConfigSnapshot: JSON.stringify({ kind: "configured", revision }) })
        .where(eq(calls.id, call.id));
      const epoch = await store.ensureIdentityEpoch(call.id);
      const selected = await transitionWorkflow(db, {
        callId: call.id,
        orgId: org.orgId,
        propertyId: org.propertyId,
        expectedEpoch: epoch,
        workflowId: "availability_answers",
        allowedCollectionIds: new Set(),
      });
      const ctx: CallContext = {
        callId: call.id,
        orgId: org.orgId,
        property: propertyFixture,
        resident: null,
        unit: null,
        openWorkOrders: [],
        recognition: { tier: "anonymous", reason: "disabled" },
        channel: "voice",
        profile: profileFor("voice"),
        callerVerified: false,
        priorTurns: [],
        fromNumber: phone,
        startedAt: call.startedAt,
        identityEpoch: selected.epoch,
        workflowSelectionEnabled: true,
      };
      return buildTools({ db, callStore: store, ctx, log });
    }
    const first = await makeCall("CA-tour-first", "+15550000001");
    expect(
      (await first.run("search_listings", { bedrooms: 0, max_rent: 1500, move_in_date: null }))
        .output,
    ).toContain('"status":"matches"');
    expect((await first.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    expect(
      (
        await first.run("save_leasing_inquiry", {
          name: "Sam Example",
          phone: "+15550000001",
          email: null,
          moveInDate: "2030-02-01",
          bedrooms: 0,
          budget: 1500,
          pets: null,
          leaseLength: null,
          source: null,
          questions: [],
          nextStep: null,
          consent: null,
        })
      ).isError,
    ).toBe(false);
    expect((await first.run("select_workflow", { workflow_id: "tours" })).isError).toBe(false);
    const offered = JSON.parse(
      (await first.run("tour_slots", { from: "2030-01-02", through: "2030-01-02" })).output,
    );
    expect(offered.slots).toHaveLength(6);
    expect(
      (
        await first.run("tour_book", {
          name: "Sam Example",
          phone: "+15550000001",
          start: offered.slots[0].start,
          listing_id: listed.body.id,
          pets: "one cat",
          questions: ["Asked about parking"],
        })
      ).isError,
    ).toBe(false);
    const [combined] = await db.select().from(leads);
    expect(await db.select().from(leads)).toHaveLength(1);
    expect(combined).toMatchObject({
      bedrooms: 0,
      moveInDate: "2030-02-01",
      pets: "one cat",
      questions: ["Asked about parking"],
    });
    const second = await makeCall("CA-tour-second", "+15550000001");
    expect((await second.run("select_workflow", { workflow_id: "tours" })).isError).toBe(false);
    const found = JSON.parse((await second.run("tour_find", { phone: null, name: null })).output);
    expect(found.tours).toHaveLength(1);
    expect(
      (
        await second.run("tour_move", {
          id: found.tours[0].id,
          phone: null,
          name: null,
          start: offered.slots[1].start,
        })
      ).isError,
    ).toBe(false);
    const stranger = await makeCall("CA-tour-third", "+15550000002");
    await stranger.run("select_workflow", { workflow_id: "tours" });
    expect(
      JSON.parse(
        (await stranger.run("tour_find", { phone: "+15550000001", name: "Wrong Name" })).output,
      ).tours,
    ).toEqual([]);
    expect(
      JSON.parse(
        (await stranger.run("tour_find", { phone: "+15550000001", name: "Sam Example" })).output,
      ).tours,
    ).toHaveLength(1);
    expect(
      (
        await stranger.run("tour_cancel", {
          id: found.tours[0].id,
          phone: "+15550000001",
          name: "Wrong Name",
        })
      ).isError,
    ).toBe(true);
    expect((await db.select().from(tours))[0]?.startAt.toISOString()).toBe(offered.slots[1].start);
    expect((await db.select().from(tours))[0]?.listingId).toBe(listed.body.id);
    await db.delete(tourSettings).where(eq(tourSettings.propertyId, org.propertyId));
    const unavailable = JSON.parse(
      (await stranger.run("tour_slots", { from: "2030-01-02", through: "2030-01-02" })).output,
    );
    expect(unavailable.configured).toBe(false);
    expect(unavailable.slots).toEqual([]);
    expect(
      (await stranger.run("tour_interest", { name: "Alex Example", phone: "+15550000002" }))
        .isError,
    ).toBe(false);
    expect(
      (await db.select().from(leads).where(eq(leads.phone, "+15550000002")))[0]?.nextStep,
    ).toContain("tour");
  });
  it("answers a tour question from slots read on entry with the tool's facts and no tool round trip", async () => {
    const org = await configured();
    type Slot = { start: string; localTime: string };
    const converse = async (useSupplied: boolean) => {
      const caller = await makeTourCall(org, "+15550000001");
      const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
      const anthropic = {
        messages: {
          stream(params: Anthropic.MessageCreateParamsNonStreaming) {
            requests.push(structuredClone(params));
            const system = (params.system as Anthropic.TextBlockParam[])
              .map((block) => block.text)
              .join("\n");
            const read =
              /<tool_input_json>(.*?)<\/tool_input_json>.*?<tool_result_json>(.*?)<\/tool_result_json>/s.exec(
                system,
              );
            const last = params.messages.at(-1)?.content;
            const toolResult = Array.isArray(last)
              ? last.find((block) => block.type === "tool_result")
              : undefined;
            const result =
              toolResult?.type === "tool_result" && typeof toolResult.content === "string"
                ? toolResult.content
                : useSupplied
                  ? read?.[2]
                  : undefined;
            const speech = result
              ? `I can offer ${(JSON.parse(result).slots as Slot[])
                  .slice(0, 3)
                  .map((slot) => slot.localTime)
                  .join(", ")}.`
              : "";
            return {
              async *[Symbol.asyncIterator]() {
                if (speech)
                  yield {
                    type: "content_block_delta",
                    delta: { type: "text_delta", text: speech },
                  };
              },
              async finalMessage() {
                return speech
                  ? { stop_reason: "end_turn", content: [{ type: "text", text: speech }] }
                  : {
                      stop_reason: "tool_use",
                      content: [
                        {
                          type: "tool_use",
                          id: "slots",
                          name: "tour_slots",
                          input: JSON.parse(read?.[1] ?? "null"),
                        },
                      ],
                    };
              },
              abort() {},
            };
          },
        },
      } as unknown as Anthropic;
      const agent = new ClaudeVoiceAgentFactory({
        anthropic,
        db,
        callStore: store,
        model: "test",
      }).create(caller.ctx, log);
      let spoken = "";
      const tools: string[] = [];
      for await (const event of agent.respond("When can I come see the place?", {
        signal: new AbortController().signal,
        toolEvents: true,
      })) {
        if (event.type === "text") spoken += event.delta;
        if (event.type === "tool") tools.push(event.name);
      }
      const selected = await caller.configuredDefinitions(caller.ctx.identityEpoch ?? "");
      return { caller, requests, spoken, tools, selected };
    };
    const supplied = await converse(true);
    const viaTool = await converse(false);
    expect(supplied.requests).toHaveLength(1);
    expect(supplied.tools).toEqual([]);
    expect(viaTool.requests).toHaveLength(2);
    expect(viaTool.tools).toEqual(["tour_slots"]);
    expect(supplied.spoken).toBe(viaTool.spoken);
    expect(supplied.spoken).toBe(
      "I can offer Tuesday, January one, two thousand thirty at nine AM EST, Tuesday, January one, two thousand thirty at nine thirty AM EST, Tuesday, January one, two thousand thirty at ten AM EST.",
    );
    const entry = supplied.selected.entryRead;
    expect(entry?.input).toEqual({
      from: "2030-01-01",
      through: "2030-01-14",
      earliest: null,
      latest: null,
    });
    expect(entry?.output).toBe((await supplied.caller.run("tour_slots", entry?.input)).output);
  });

  it("refuses a supplied slot booked by someone else and stops supplying it", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    const epoch = () => caller.ctx.identityEpoch ?? "";
    const before = await caller.configuredDefinitions(epoch());
    const [first] = JSON.parse(before.entryRead?.output ?? "{}").slots as { start: string }[];
    if (!first) throw new Error("missing slot");
    const taken = await fixtureTour(org, {
      start: first.start,
      name: "Alex Other",
      phone: "+15550000009",
    });
    const booked = await caller.run("tour_book", {
      name: "Sam Example",
      phone: "+15550000001",
      start: first.start,
      listing_id: null,
    });
    expect(booked.isError).toBe(true);
    expect((await db.select().from(tours)).map((tour) => tour.id)).toEqual([taken.tour.id]);
    const after = await caller.configuredDefinitions(epoch());
    expect(after.entryRead?.output).not.toContain(first.start);
    expect(after.entryRead?.output).toBe(
      (await caller.run("tour_slots", after.entryRead?.input)).output,
    );
    expect(
      (await caller.run("select_workflow", { workflow_id: "availability_answers" })).isError,
    ).toBe(false);
    expect((await caller.configuredDefinitions(epoch())).entryRead?.tool).toBe("search_listings");
  });

  it("prepares the request without the entry read when the read fails", async () => {
    const org = await configured();
    const caller = await makeTourCall(org, "+15550000001");
    await db
      .update(tourSettings)
      .set({ data: { enabled: "broken" } })
      .where(eq(tourSettings.propertyId, org.propertyId));
    const selected = await caller.configuredDefinitions(caller.ctx.identityEpoch ?? "");
    expect(selected.activeWorkflowId).toBe("tours");
    expect(selected.entryRead).toBeNull();
    expect(selected.definitions.map((definition) => definition.name)).toContain("tour_slots");
  });
});

describe("a phone number shared by several people", () => {
  const shared = "+15550007777";
  const inquiry = (name: string, phone = shared) => ({
    name,
    phone,
    email: null,
    moveInDate: "2030-03-01",
    bedrooms: 2,
    budget: null,
    pets: null,
    leaseLength: null,
    source: null,
    questions: [],
    nextStep: null,
    consent: null,
  });
  async function saveInquiry(
    org: { orgId: string; propertyId: string },
    name: string,
    phone = shared,
  ) {
    const caller = await makeTourCall(org, shared);
    expect((await caller.run("select_workflow", { workflow_id: "inquiry" })).isError).toBe(false);
    return caller.run("save_leasing_inquiry", inquiry(name, phone));
  }
  async function leadNamed(name: string) {
    const [lead] = await db.select().from(leads).where(eq(leads.name, name));
    if (!lead) throw new Error(`missing lead ${name}`);
    return lead;
  }
  async function mcpCall(org: { orgId: string }, name: string, args: object) {
    const result = await mcp.handle(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      {
        surface: "mcp",
        orgId: org.orgId,
        keyId: null,
        scopes: ["read", "write"],
        propertyIds: null,
      },
    );
    return result as {
      result?: { content: { text: string }[] };
      error?: { message: string; data: { status: number } };
    };
  }

  it("updates the same person's lead when they call again", async () => {
    const org = await configured();
    expect((await saveInquiry(org, "Ana Lee")).isError).toBe(false);
    expect((await saveInquiry(org, "  ANA   lee ")).isError).toBe(false);
    const rows = await db.select().from(leads);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "Ana Lee", phone: shared });
  });

  it("gives a different person on the number their own lead through the inquiry tool", async () => {
    const org = await configured();
    expect((await saveInquiry(org, "Ana Lee")).isError).toBe(false);
    const ana = await leadNamed("Ana Lee");
    expect((await saveInquiry(org, "Bo Park")).isError).toBe(false);
    expect((await saveInquiry(org, "Cy Diaz", "+15550008888")).isError).toBe(false);
    expect(await leadNamed("Ana Lee")).toEqual(ana);
    expect(await leadNamed("Bo Park")).toMatchObject({ phone: shared });
    expect(await leadNamed("Cy Diaz")).toMatchObject({ phone: "+15550008888" });
    expect(await db.select().from(leads)).toHaveLength(3);
  });

  it.each(["inquiry", "tour_interest"] as const)(
    "moves the same person to the number they give when they call again from the shared number (%s)",
    async (tool) => {
      const org = await configured();
      expect((await saveInquiry(org, "Ana Lee")).isError).toBe(false);
      await db
        .update(leads)
        .set({ consent: true, consentWording: "Texts are fine", consentAt: new Date() });
      if (tool === "inquiry")
        expect((await saveInquiry(org, "ana  lee", "+15550008888")).isError).toBe(false);
      else {
        const caller = await makeTourCall(org, shared);
        expect((await caller.run(tool, { name: "ana  lee", phone: "+15550008888" })).isError).toBe(
          false,
        );
      }
      const rows = await db.select().from(leads);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        name: "Ana Lee",
        phone: "+15550008888",
        consent: null,
        consentWording: null,
        consentAt: null,
      });
    },
  );

  it("refuses a caller who gives no name and leaves the number's lead alone", async () => {
    const org = await configured();
    expect((await saveInquiry(org, "Ana Lee")).isError).toBe(false);
    const ana = await leadNamed("Ana Lee");
    const nameless = await saveInquiry(org, "   ");
    expect(nameless.isError).toBe(true);
    expect(nameless.output).toContain("name");
    expect(await db.select().from(leads)).toEqual([ana]);
  });

  it.each(["tour_interest", "tour_book"] as const)(
    "gives a different person on the number their own lead through %s",
    async (tool) => {
      const org = await configured();
      expect((await saveInquiry(org, "Ana Lee")).isError).toBe(false);
      const ana = await leadNamed("Ana Lee");
      const caller = await makeTourCall(org, shared);
      const extra =
        tool === "tour_book" ? { start: "2030-01-02T15:00:00.000Z", listing_id: null } : {};
      expect((await caller.run(tool, { name: "Bo Park", phone: shared, ...extra })).isError).toBe(
        false,
      );
      expect(
        (await caller.run("tour_interest", { name: "Cy Diaz", phone: "+15550008888" })).isError,
      ).toBe(false);
      expect(await leadNamed("Ana Lee")).toEqual(ana);
      expect(await leadNamed("Bo Park")).toMatchObject({ phone: shared });
      expect(await leadNamed("Cy Diaz")).toMatchObject({ phone: "+15550008888" });
    },
  );

  it("creates a second person on the number over the API and refuses only the same person", async () => {
    const org = await configured();
    const create = (name: string) =>
      request(org.apiKey, "POST", "/v1/leads", { propertyId: org.propertyId, name, phone: shared });
    expect((await create("Ana Lee")).status).toBe(201);
    const ana = await leadNamed("Ana Lee");
    const bo = await create("Bo Park");
    expect(bo.status).toBe(201);
    const same = await create(" ana  LEE");
    expect(same.status).toBe(409);
    expect(same.body.error.message).toBe(
      "An open lead already exists for this name and phone number",
    );
    expect(
      (await request(org.apiKey, "PATCH", `/v1/leads/${bo.body.id}`, { name: "ANA LEE" })).status,
    ).toBe(409);
    expect(await leadNamed("Ana Lee")).toEqual(ana);
    expect(await db.select().from(leads)).toHaveLength(2);
  });

  it("creates a second person on the number over MCP and refuses only the same person", async () => {
    const org = await configured();
    const create = (name: string) =>
      mcpCall(org, "lead_create", { propertyId: org.propertyId, name, phone: shared });
    expect((await create("Ana Lee")).error).toBeUndefined();
    const ana = await leadNamed("Ana Lee");
    const bo = await create("Bo Park");
    expect(bo.error).toBeUndefined();
    expect((await create("ana lee")).error).toMatchObject({
      message: "An open lead already exists for this name and phone number",
      data: { status: 409 },
    });
    const boId = JSON.parse(bo.result?.content[0]?.text ?? "null").id;
    expect((await mcpCall(org, "lead_update", { id: boId, name: "Ana Lee" })).error).toMatchObject({
      data: { status: 409 },
    });
    expect(await leadNamed("Ana Lee")).toEqual(ana);
    expect(await db.select().from(leads)).toHaveLength(2);
  });

  it("ends concurrent saves as one lead for one person and two leads for two people", async () => {
    const org = await configured();
    const samePerson = await Promise.all([
      saveInquiry(org, "Ana Lee"),
      saveInquiry(org, "ana lee"),
    ]);
    expect(samePerson.map((result) => result.isError)).toEqual([false, false]);
    expect(await db.select().from(leads)).toHaveLength(1);
    const twoPeople = await Promise.all([saveInquiry(org, "Bo Park"), saveInquiry(org, "Cy Diaz")]);
    expect(twoPeople.map((result) => result.isError)).toEqual([false, false]);
    expect((await db.select().from(leads)).map((lead) => lead.name).sort()).toEqual([
      "Ana Lee",
      "Bo Park",
      "Cy Diaz",
    ]);
    const creates = await Promise.all(
      ["Dee Lin", " DEE lin"].map((name) =>
        request(org.apiKey, "POST", "/v1/leads", {
          propertyId: org.propertyId,
          name,
          phone: shared,
        }),
      ),
    );
    expect(creates.map((result) => result.status).sort()).toEqual([201, 409]);
  });
});
