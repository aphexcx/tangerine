import { eq, sql } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leasingInquiryDefinition } from "../../src/agent/leasing-inquiry.js";
import { configuredSystemPrompt } from "../../src/agent/prompts.js";
import { buildTools } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import { loadConfig } from "../../src/config.js";
import {
  calls,
  callWorkflows,
  leadEvents,
  leads,
  properties,
  webhookDeliveries,
  webhookEndpoints,
} from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { summarizeNextClosedCall } from "../../src/leads/store.js";
import { LINE_TEMPLATES, resolveLineSnapshot } from "../../src/lines/config.js";
import { createMcpHandler } from "../../src/mcp/server.js";
import { createMetrics } from "../../src/metrics.js";
import { operationById } from "../../src/operations/registry.js";
import { createApiKey } from "../../src/storage/api-keys.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const input = {
  name: "Sam",
  phone: "+15550001234",
  email: null,
  moveInDate: "2027-01-01",
  bedrooms: 2,
  budget: 2000,
  pets: null,
  leaseLength: null,
  source: null,
  questions: ["Asked about a ground floor home and an assistance animal"],
  nextStep: "Contact the prospect about the request",
  consent: null,
};

async function lineWithoutBedrooms(org: Awaited<ReturnType<typeof seedOrg>>) {
  const [property] = await db.select().from(properties).where(eq(properties.id, org.propertyId));
  const template = LINE_TEMPLATES.find((item) => item.id === "prospective_tenants");
  if (!property || !template) throw new Error("missing fixture");
  const store = new CallStore(db);
  const snapshot = resolveLineSnapshot(
    {
      schemaVersion: 1,
      lineId: "line",
      propertyId: org.propertyId,
      revision: 1,
      name: "Line",
      workflows: template.workflows,
    },
    org.propertyId,
  );
  const makeCall = async (sid: string, askTextConsent: boolean, fromNumber = input.phone) => {
    const call = await store.createInbound({
      orgId: org.orgId,
      propertyId: org.propertyId,
      twilioCallSid: sid,
      fromNumber,
      toNumber: "+15550001000",
    });
    if (!call?.identityEpoch) throw new Error("missing call");
    const callSnapshot = structuredClone(snapshot);
    const inquiry = callSnapshot.revision.workflows.find((item) => item.id === "inquiry");
    if (!inquiry || inquiry.kind !== "builtin" || !inquiry.leasingSettings)
      throw new Error("missing inquiry");
    inquiry.leasingSettings.askTextConsent = askTextConsent;
    inquiry.leasingSettings.questions = inquiry.leasingSettings.questions.filter(
      (item) => item.field !== "bedrooms",
    );
    await db
      .update(calls)
      .set({
        sessionConfigSnapshot: JSON.stringify(callSnapshot),
        statedLeasingPreferences: { bedrooms: 3 },
      })
      .where(eq(calls.id, call.id));
    await db.insert(callWorkflows).values({ callId: call.id, workflowId: "inquiry" });
    const ctx: CallContext = {
      callId: call.id,
      identityEpoch: call.identityEpoch,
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
      fromNumber,
      startedAt: call.startedAt,
      workflowSelectionEnabled: true,
    };
    return buildTools({ db, callStore: store, ctx, log: pino({ level: "silent" }) });
  };
  return makeCall;
}

describe("leasing inquiry", () => {
  it("backs off a failed summary without starving another call", async () => {
    const org = await seedOrg(db);
    const [firstCall, secondCall] = await db
      .insert(calls)
      .values([
        {
          orgId: org.orgId,
          propertyId: org.propertyId,
          provider: "retell",
          providerCallId: "first",
          fromNumber: "+15550000001",
          toNumber: "+15550001000",
          status: "completed",
        },
        {
          orgId: org.orgId,
          propertyId: org.propertyId,
          provider: "retell",
          providerCallId: "second",
          fromNumber: "+15550000002",
          toNumber: "+15550001000",
          status: "completed",
        },
      ])
      .returning();
    if (!firstCall || !secondCall) throw new Error("missing calls");
    const [first, second] = await db
      .insert(leads)
      .values([
        { orgId: org.orgId, propertyId: org.propertyId, name: "First", phone: "+15550000001" },
        { orgId: org.orgId, propertyId: org.propertyId, name: "Second", phone: "+15550000002" },
      ])
      .returning();
    if (!first || !second) throw new Error("missing leads");
    await db.insert(leadEvents).values([
      {
        leadId: first.id,
        callId: firstCall.id,
        kind: "call",
        summaryPending: true,
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
      },
      {
        leadId: second.id,
        callId: secondCall.id,
        kind: "call",
        summaryPending: true,
        createdAt: new Date("2026-01-02T00:00:00.000Z"),
      },
    ]);
    await db.run(
      sql.raw(
        `create trigger fail_one_summary before update on leads when old.id = '${first.id}' begin select raise(fail, 'test failure'); end`,
      ),
    );
    try {
      await expect(summarizeNextClosedCall(db)).rejects.toThrow();
      await db
        .update(leadEvents)
        .set({ summaryRetryAt: new Date(0) })
        .where(eq(leadEvents.callId, firstCall.id));
      await summarizeNextClosedCall(db);
      const [updated] = await db.select().from(leads).where(eq(leads.id, second.id));
      expect(updated?.summary).toContain("Wants:");
    } finally {
      await db.run(sql.raw("drop trigger fail_one_summary"));
    }
  });
  it("exposes the lifecycle through scoped HTTP operations", async () => {
    const org = await seedOrg(db);
    const [other] = await db
      .insert(properties)
      .values({ orgId: org.orgId, name: "Other", address: "Other" })
      .returning();
    if (!other) throw new Error("missing property");
    const { key } = await createApiKey(db, org.orgId, "scoped", {
      scopes: ["read", "write", "admin"],
      propertyIds: [org.propertyId],
    });
    const deps: Deps = {
      config: loadConfig({
        NODE_ENV: "test",
        PUBLIC_BASE_URL: "http://localhost:3000",
        TANGERINE_DB_PATH: TEST_DATABASE_PATH,
        ANTHROPIC_API_KEY: "test",
        TWILIO_ACCOUNT_SID: "ACtest",
        TWILIO_AUTH_TOKEN: "test",
      }),
      db,
      log: pino({ level: "silent" }),
      metrics: createMetrics(),
      telemetry: null,
      anthropic: {} as Deps["anthropic"],
      twilio: null,
      callStore: new CallStore(db),
      voiceAgentFactory: {
        create: () => {
          throw new Error("unused");
        },
      },
      triage: { run: vi.fn() },
      pmsRegistry: new Map(),
    };
    const app = createApp(deps);
    const request = (method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const created = await request("POST", "/v1/leads", {
      propertyId: org.propertyId,
      name: "Sam",
      phone: input.phone,
    });
    expect(created.status).toBe(201);
    const lead = (await created.json()) as { id: string };
    expect(
      operationById("lead.update")?.input.safeParse({ id: lead.id, misspelled: true }).success,
    ).toBe(false);
    await db
      .update(leads)
      .set({ consent: true, consentWording: "May we text?", consentAt: new Date() })
      .where(eq(leads.id, lead.id));
    expect((await request("PATCH", `/v1/leads/${lead.id}`, { phone: "+15550009876" })).status).toBe(
      200,
    );
    const changed = (await db.select().from(leads).where(eq(leads.id, lead.id)))[0];
    expect(changed).toMatchObject({ consent: null, consentAt: null, consentWording: null });
    expect((await request("PATCH", `/v1/leads/${lead.id}`, { phone: input.phone })).status).toBe(
      200,
    );
    expect(
      (
        await request("POST", "/v1/leads", {
          propertyId: org.propertyId,
          name: "Sam",
          phone: input.phone,
        })
      ).status,
    ).toBe(409);
    const [hidden] = await db
      .insert(leads)
      .values({ orgId: org.orgId, propertyId: other.id, name: "Private", phone: "+15550004321" })
      .returning();
    if (!hidden) throw new Error("missing lead");
    expect((await request("GET", `/v1/leads/${hidden.id}`)).status).toBe(404);
    expect((await request("GET", "/v1/leads/00000000-0000-4000-8000-000000000000")).status).toBe(
      404,
    );
    expect((await request("PATCH", `/v1/leads/${lead.id}`, { status: "lost" })).status).toBe(409);
    expect(
      (
        await request("PATCH", `/v1/leads/${lead.id}`, {
          status: "lost",
          lostReason: "Moved elsewhere",
        })
      ).status,
    ).toBe(200);
    expect(
      (await request("POST", `/v1/leads/${lead.id}/notes`, { body: "Called back" })).status,
    ).toBe(201);
    const detail = (await (await request("GET", `/v1/leads/${lead.id}`)).json()) as {
      timeline: unknown[];
    };
    expect(detail.timeline).toHaveLength(2);
    const listed = (await (await request("GET", "/v1/leads?format=csv")).json()) as {
      items: unknown[];
      csv: string;
    };
    expect(listed.items).toHaveLength(1);
    expect(listed.csv).toContain("Sam");
    const fixtures = await db
      .insert(leads)
      .values(
        ["Álpha", "ΟΣΑ", "Charlie", "Straße", "Percent%_", "Unit 2"].map((name, index) => ({
          orgId: org.orgId,
          propertyId: org.propertyId,
          name,
          phone: `+1555555014${index}`,
          createdAt: new Date(1000 + index * 1000),
          lastActivityAt: new Date(10000 - index * 1000),
        })),
      )
      .returning();
    const mcp = createMcpHandler({ db, config: deps.config, log: deps.log, services: deps });
    const actor = {
      surface: "mcp" as const,
      orgId: org.orgId,
      keyId: null,
      scopes: ["read" as const],
      propertyIds: [org.propertyId],
    };
    const call = async (args: object) => {
      const response = await mcp.handle(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "lead_list", arguments: args },
        },
        actor,
      );
      const result = (response as { result: { isError?: boolean; content: { text: string }[] } })
        .result;
      expect(result.isError).not.toBe(true);
      return JSON.parse(result.content[0]?.text ?? "null") as {
        items: { id: string; name: string }[];
        nextCursor: string | null;
        csv?: string;
      };
    };
    for (const [q, names] of [
      ["áLpH", ["Álpha"]],
      ["ΟΣ", ["ΟΣΑ"]],
      ["STRASSE", ["Straße"]],
      ["STRAẞE", ["Straße"]],
      ["unıt", []],
      ["555 0142", ["Charlie"]],
      ["(555) 555-0142", ["Charlie"]],
      ["Unit 2", ["Unit 2"]],
      ["42", []],
      ["%_", ["Percent%_"]],
      ["Private", []],
    ] as const) {
      const http = await (
        await request("GET", `/v1/leads?q=${encodeURIComponent(q)}&sort=activity&format=csv`)
      ).json();
      const result = await call({ q, sort: "activity", format: "csv" });
      expect(result).toEqual(http);
      expect(result.items.map((item) => item.name)).toEqual(names);
    }
    for (const sort of ["created", "activity"] as const) {
      let cursor: string | null = null;
      const ids: string[] = [];
      let pages = 0;
      do {
        const params = new URLSearchParams({ sort, limit: "2", ...(cursor ? { cursor } : {}) });
        const response = await request("GET", `/v1/leads?${params}`);
        expect(response.status).toBe(200);
        const result = (await response.json()) as {
          items: { id: string }[];
          nextCursor: string | null;
        };
        expect(await call({ sort, limit: 2, ...(cursor ? { cursor } : {}) })).toEqual(result);
        ids.push(...result.items.map((item) => item.id));
        cursor = result.nextCursor;
        if (pages === 0 && cursor) {
          const otherSort = sort === "created" ? "activity" : "created";
          expect(
            (
              await request(
                "GET",
                `/v1/leads?sort=${otherSort}&cursor=${encodeURIComponent(cursor)}`,
              )
            ).status,
          ).toBe(400);
        }
        pages++;
      } while (cursor);
      expect(pages).toBeGreaterThanOrEqual(3);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(fixtures.length + 1);
      const fixtureIds = ids.filter((id) => fixtures.some((fixture) => fixture.id === id));
      expect(fixtureIds).toEqual(
        fixtures.map((fixture) => fixture.id)[sort === "created" ? "reverse" : "slice"](),
      );
    }
    const firstPage = (await (await request("GET", "/v1/leads?sort=activity&limit=2")).json()) as {
      items: { id: string }[];
      nextCursor: string;
    };
    const moved = fixtures[4];
    if (!moved) throw new Error("missing fixture");
    await db
      .update(leads)
      .set({ lastActivityAt: new Date(20000) })
      .where(eq(leads.id, moved.id));
    const nextPage = (await (
      await request("GET", `/v1/leads?sort=activity&limit=2&cursor=${firstPage.nextCursor}`)
    ).json()) as { items: { id: string }[] };
    expect(nextPage.items.map((item) => item.id)).toEqual([fixtures[1]?.id, fixtures[2]?.id]);
    expect((await request("DELETE", `/v1/leads/${lead.id}`)).status).toBe(204);
    expect((await request("GET", `/v1/leads/${lead.id}`)).status).toBe(404);
  });
  it("updates the same open lead across calls and records each call once", async () => {
    const org = await seedOrg(db);
    const [property] = await db.select().from(properties).where(eq(properties.id, org.propertyId));
    const template = LINE_TEMPLATES.find((item) => item.id === "prospective_tenants");
    if (!property || !template) throw new Error("missing fixture");
    const store = new CallStore(db);
    await db.insert(webhookEndpoints).values({
      orgId: org.orgId,
      url: "https://example.com/hook",
      secret: "test",
      events: ["lead.created", "lead.updated"],
    });
    const snapshot = resolveLineSnapshot(
      {
        schemaVersion: 1,
        lineId: "line",
        propertyId: org.propertyId,
        revision: 1,
        name: "Line",
        workflows: template.workflows,
      },
      org.propertyId,
    );
    const makeCall = async (sid: string, askTextConsent = false) => {
      const call = await store.createInbound({
        orgId: org.orgId,
        propertyId: org.propertyId,
        twilioCallSid: sid,
        fromNumber: input.phone,
        toNumber: "+15550001000",
      });
      if (!call?.identityEpoch) throw new Error("missing call");
      const callSnapshot = structuredClone(snapshot);
      const inquiry = callSnapshot.revision.workflows.find((item) => item.id === "inquiry");
      if (!inquiry || inquiry.kind !== "builtin" || !inquiry.leasingSettings)
        throw new Error("missing inquiry");
      inquiry.leasingSettings.askTextConsent = askTextConsent;
      await db
        .update(calls)
        .set({ sessionConfigSnapshot: JSON.stringify(callSnapshot) })
        .where(eq(calls.id, call.id));
      await db.insert(callWorkflows).values({ callId: call.id, workflowId: "inquiry" });
      const ctx: CallContext = {
        callId: call.id,
        identityEpoch: call.identityEpoch,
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
        fromNumber: input.phone,
        startedAt: call.startedAt,
        workflowSelectionEnabled: true,
      };
      return {
        call,
        tool: buildTools({ db, callStore: store, ctx, log: pino({ level: "silent" }) }),
      };
    };
    const first = await makeCall("CA_first");
    await store.appendTurn(first.call.id, {
      role: "caller",
      content: "I am looking for a home. I am 72.",
      toolName: null,
    });
    expect((await first.tool.run("save_leasing_inquiry", input)).isError).toBe(false);
    expect(
      (await first.tool.run("save_leasing_inquiry", { ...input, consent: true })).isError,
    ).toBe(true);
    expect((await first.tool.run("save_leasing_inquiry", input)).isError).toBe(false);
    expect(
      (
        await first.tool.run("save_leasing_inquiry", {
          ...input,
          email: "sam@example.com",
          leaseLength: "12 months",
          source: "Found online",
        })
      ).isError,
    ).toBe(false);
    expect(await db.select().from(webhookDeliveries)).toHaveLength(1);
    const second = await makeCall("CA_second");
    expect(
      (
        await second.tool.run("save_leasing_inquiry", {
          ...input,
          phone: "+15550009876",
          budget: 2200,
        })
      ).isError,
    ).toBe(false);
    expect((await first.tool.run("save_leasing_inquiry", input)).isError).toBe(false);
    const rows = await db.select().from(leads);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      budget: 2200,
      phone: "+15550009876",
      pets: null,
      email: null,
      leaseLength: null,
      source: null,
      questions: input.questions,
      createdCallId: first.call.id,
    });
    expect(JSON.stringify(rows[0])).not.toContain("I am 72");
    expect((await store.listTurns(first.call.id))[0]?.content).toContain("I am 72");
    expect(await db.select().from(leadEvents)).toHaveLength(2);
    const third = await makeCall("CA_third", true);
    expect(
      (await third.tool.run("save_leasing_inquiry", { ...input, consent: false })).isError,
    ).toBe(false);
    expect((await db.select().from(leads))[0]).toMatchObject({
      consent: false,
      consentWording: "May the office contact you by text message about your inquiry?",
    });
    const deliveries = await db.select().from(webhookDeliveries);
    expect(deliveries[0]?.eventType).toBe("lead.created");
    expect(deliveries[0]?.payload).toMatchObject({
      leadId: rows[0]?.id,
      propertyId: org.propertyId,
      status: "new",
    });
    await summarizeNextClosedCall(db);
    expect((await db.select().from(leads))[0]?.summary).toBeNull();
    await store.close("CA_third", "completed", 60);
    await summarizeNextClosedCall(db);
    expect((await db.select().from(leads))[0]?.summary).toContain("assistance animal");
    const prompt = configuredSystemPrompt(
      JSON.stringify(snapshot),
      org.propertyId,
      "inquiry",
    ).cached;
    expect(prompt).toContain("Give the same information to every caller");
    expect(prompt).toContain("An assistance animal is not a pet");
    const schema = JSON.stringify(leasingInquiryDefinition.input_schema);
    for (const field of [
      "occupants",
      "children",
      "race",
      "color",
      "religion",
      "sex",
      "nationalOrigin",
      "disability",
      "familialStatus",
      "nationality",
      "incomeSource",
      "age",
    ])
      expect(schema).not.toContain(`"${field}"`);
  });
  it("refuses a consent mismatch correctably and keeps unasked fields empty", async () => {
    const makeCall = await lineWithoutBedrooms(await seedOrg(db));
    const withoutConsent = await makeCall("CA_no_consent", false);
    const unasked = await withoutConsent.run("save_leasing_inquiry", { ...input, consent: true });
    expect(unasked).toMatchObject({ isError: true });
    expect(unasked.output).toContain("consent set to null");
    expect((await withoutConsent.run("save_leasing_inquiry", input)).isError).toBe(false);
    expect((await db.select().from(leads))[0]).toMatchObject({ bedrooms: null, budget: 2000 });
    const withConsent = await makeCall("CA_consent", true);
    const missing = await withConsent.run("save_leasing_inquiry", input);
    expect(missing).toMatchObject({ isError: true });
    expect(missing.output).toContain("May the office contact you by text message");
    expect(
      (await withConsent.run("save_leasing_inquiry", { ...input, consent: true })).isError,
    ).toBe(false);
    expect(await db.select().from(leads)).toHaveLength(1);
    expect((await db.select().from(leads))[0]).toMatchObject({ bedrooms: null, consent: true });
  });
  it("keeps a tour's lead values out of reach of an inquiry that does not ask for them", async () => {
    const org = await seedOrg(db);
    const makeCall = await lineWithoutBedrooms(org);
    const tour = { orgId: org.orgId, propertyId: org.propertyId, status: "tour_booked" as const };
    await db.insert(leads).values([
      { ...tour, name: "Ana", phone: "+15550004321", bedrooms: 4 },
      { ...tour, name: "Bo", phone: "+15550005678", bedrooms: null },
    ]);
    const held = await makeCall("CA_held", false, "+15550004321");
    expect(
      (await held.run("save_leasing_inquiry", { ...input, name: "Ana", phone: "+15550004321" }))
        .isError,
    ).toBe(false);
    const empty = await makeCall("CA_empty", false, "+15550005678");
    expect(
      (await empty.run("save_leasing_inquiry", { ...input, name: "Bo", phone: "+15550005678" }))
        .isError,
    ).toBe(false);
    const rows = await db.select().from(leads);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.name === "Ana")).toMatchObject({ bedrooms: 4, budget: 2000 });
    expect(rows.find((row) => row.name === "Bo")).toMatchObject({ bedrooms: null, budget: 2000 });
  });
});
