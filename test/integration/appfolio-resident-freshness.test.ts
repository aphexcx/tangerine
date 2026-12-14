import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { buildTools } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import {
  calls,
  externalIds,
  organizations,
  pmsConnections,
  properties,
  residents,
  units,
} from "../../src/db/schema.js";
import {
  recognizeCaller,
  residentIdentityAvailable,
} from "../../src/integrations/pms/recognition.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

async function setup(kind: "appfolio" | "rentvine" | "manual") {
  const { orgId, propertyId } = await seedOrg(db);
  await db
    .update(organizations)
    .set({ callerRecognition: "greet_first_name" })
    .where(eq(organizations.id, orgId));
  const [unit] = await db.insert(units).values({ propertyId, label: "4B" }).returning();
  if (!unit) throw new Error("unit missing");
  const [resident] = await db
    .insert(residents)
    .values({ orgId, unitId: unit.id, name: "Jane Doe", firstName: "Jane", phone: "+18435550106" })
    .returning();
  if (!resident) throw new Error("resident missing");
  let connectionId: string | null = null;
  if (kind !== "manual") {
    const [connection] = await db
      .insert(pmsConnections)
      .values({ orgId, kind, accountRef: "test", lastSyncedAt: new Date() })
      .returning();
    if (!connection) throw new Error("connection missing");
    connectionId = connection.id;
    await db.insert(externalIds).values({
      orgId,
      connectionId,
      entity: "resident",
      localId: resident.id,
      externalId: "r1",
      contentHash: "hash",
    });
  }
  let liveResult = true;
  const store = new CallStore(db, undefined, async () => liveResult);
  const callInput = {
    orgId,
    propertyId,
    twilioCallSid: "CA0000000000000000000000000000001",
    fromNumber: "+18435550106",
    toNumber: "+15550001000",
  };
  const call = await store.createInbound(callInput);
  const property = await db.query.properties.findFirst({ where: eq(properties.id, propertyId) });
  if (!property) throw new Error("property missing");
  const ctx: CallContext = {
    callId: call.id,
    identityEpoch: call.identityEpoch ?? undefined,
    callSid: callInput.twilioCallSid,
    orgId,
    property,
    resident: null,
    unit: null,
    openWorkOrders: [],
    recognition: call.recognition,
    channel: "voice",
    profile: profileFor("voice"),
    callerVerified: false,
    priorTurns: [],
    fromNumber: call.fromNumber,
    startedAt: call.startedAt,
  };
  const tools = buildTools({ db, callStore: store, ctx, log: pino({ level: "silent" }) });
  return {
    orgId,
    propertyId,
    resident,
    connectionId,
    call,
    ctx,
    tools,
    store,
    callInput,
    setLiveResult: (value: boolean) => {
      liveResult = value;
    },
  };
}

describe("AppFolio resident freshness", () => {
  it.each([
    ["failed", { lastError: "sync failed" }],
    ["stale", { lastSyncedAt: new Date(0) }],
    ["never synced", { lastSyncedAt: null }],
    ["disconnected", { status: "disconnected" as const }],
    ["syncing", { syncLeaseToken: "in-progress" }],
    ["authentication failed", { status: "auth_failed" as const }],
  ])(
    "blocks sensitive verification when %s, and restores it after recovery",
    async (_label, state) => {
      const s = await setup("appfolio");
      if (!s.connectionId) throw new Error("connection missing");
      expect(s.call.recognition.tier).toBe("recognized");
      await db.update(pmsConnections).set(state).where(eq(pmsConnections.id, s.connectionId));
      const nomination = await recognizeCaller(db, {
        orgId: s.orgId,
        propertyId: s.propertyId,
        fromNumber: s.callInput.fromNumber,
      });
      expect(nomination.tier).toBe(
        ["stale", "never synced", "disconnected"].includes(_label) ? "anonymous" : "recognized",
      );
      expect((await s.store.createInbound(s.callInput)).recognition.tier).toBe("recognized");
      const denied = await s.tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
      expect(denied.output).toContain("No single resident matched");
      expect(s.ctx.callerVerified).toBe(false);
      expect((await db.select().from(calls).where(eq(calls.id, s.call.id)))[0]?.residentId).toBe(
        s.call.residentId,
      );
      await db
        .update(pmsConnections)
        .set({
          status: "active",
          lastError: null,
          lastSyncedAt: new Date(Date.now() - 1000),
          syncLeaseToken: null,
        })
        .where(eq(pmsConnections.id, s.connectionId));
      expect(
        (
          await recognizeCaller(db, {
            orgId: s.orgId,
            propertyId: s.propertyId,
            fromNumber: s.callInput.fromNumber,
          })
        ).tier,
      ).toBe("recognized");
      expect(
        (await s.tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" })).output,
      ).toContain("Caller confirmed");
    },
  );

  it("rejects a sync at the same millisecond as verification", async () => {
    const s = await setup("appfolio");
    if (!s.connectionId) throw new Error("connection missing");
    const syncedAt = new Date(Date.now() - 1000);
    await db
      .update(pmsConnections)
      .set({ lastSyncedAt: syncedAt })
      .where(eq(pmsConnections.id, s.connectionId));
    expect(
      await residentIdentityAvailable(
        db,
        s.orgId,
        s.resident.id,
        s.resident.unitId ?? undefined,
        syncedAt,
      ),
    ).toBe(false);
    expect(
      await residentIdentityAvailable(
        db,
        s.orgId,
        s.resident.id,
        s.resident.unitId ?? undefined,
        new Date(syncedAt.getTime() + 1),
      ),
    ).toBe(true);
  });

  it.each(["manual", "rentvine"] as const)(
    "requires live confirmation for %s verification",
    async (kind) => {
      const s = await setup(kind);
      s.setLiveResult(false);
      expect(
        (
          await recognizeCaller(db, {
            orgId: s.orgId,
            propertyId: s.propertyId,
            fromNumber: s.callInput.fromNumber,
          })
        ).tier,
      ).toBe("recognized");
      const result = await s.tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
      expect(result.output).toContain(
        kind === "manual" ? "Caller confirmed" : "No single resident matched",
      );
    },
  );
});
