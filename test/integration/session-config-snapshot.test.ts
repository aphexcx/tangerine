import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import { calls } from "../../src/db/schema.js";
import { resolveLineRevision } from "../../src/lines/config.js";
import { callToJson } from "../../src/storage/serialize.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const store = new CallStore(db);
const first = JSON.stringify({ binding: "binding-a", revision: "revision-1" });

afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

describe("session configuration snapshot persistence", () => {
  it("keeps the first Twilio snapshot when the webhook is retried", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const input = {
      orgId,
      propertyId,
      twilioCallSid: "CA-snapshot",
      fromNumber: "+15550100001",
      toNumber: "+15550100002",
    };
    const call = await store.createInbound(input);
    expect(JSON.parse(call.sessionConfigSnapshot as string)).toEqual({
      kind: "legacy",
      revision: resolveLineRevision(undefined, propertyId),
    });
    await db.update(calls).set({ sessionConfigSnapshot: first }).where(eq(calls.id, call.id));
    const retry = await store.createInbound(input);
    expect(retry.sessionConfigSnapshot).toBe(first);
    expect((await new CallStore(db).findById(call.id))?.sessionConfigSnapshot).toBe(first);
    expect(callToJson(call)).not.toHaveProperty("sessionConfigSnapshot");
  });

  it("keeps the first Retell snapshot when the call is reconstructed", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const input = {
      orgId,
      propertyId,
      providerCallId: "retell-snapshot",
      fromNumber: "+15550100001",
      toNumber: "+15550100002",
      startedAt: new Date("2026-01-01T00:00:00Z"),
    };
    const call = await store.createRetellInbound(input);
    expect(JSON.parse(call.sessionConfigSnapshot as string)).toEqual({
      kind: "legacy",
      revision: resolveLineRevision(undefined, propertyId),
    });
    await db.update(calls).set({ sessionConfigSnapshot: first }).where(eq(calls.id, call.id));
    const retry = await store.createRetellInbound(input);
    expect(retry.sessionConfigSnapshot).toBe(first);
    expect((await new CallStore(db).findById(call.id))?.sessionConfigSnapshot).toBe(first);
  });

  it.each([
    ["telnyx", "sms"],
    ["web", "web_chat"],
  ] as const)("restores the %s conversation snapshot", async (provider, channel) => {
    const { orgId, propertyId } = await seedOrg(db);
    const call = await store.createTextCall({
      orgId,
      propertyId,
      provider,
      providerCallId: `${provider}-snapshot`,
      channel,
      fromNumber: channel === "sms" ? "+15550100001" : null,
      toNumber: channel === "sms" ? "+15550100002" : null,
      recognition: { tier: "anonymous", reason: "not_recognized" },
    });
    expect(JSON.parse(call.sessionConfigSnapshot as string)).toEqual({
      kind: "legacy",
      revision: resolveLineRevision(undefined, propertyId),
    });
    expect((await new CallStore(db).findById(call.id))?.sessionConfigSnapshot).toBe(
      call.sessionConfigSnapshot,
    );
  });

  it("leaves legacy sessions without a snapshot", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const call = await store.createTextCall({
      orgId,
      propertyId,
      provider: "web",
      providerCallId: "legacy-snapshot",
      channel: "web_chat",
      fromNumber: null,
      toNumber: null,
      recognition: { tier: "anonymous", reason: "not_recognized" },
    });
    await db.update(calls).set({ sessionConfigSnapshot: null }).where(eq(calls.id, call.id));
    expect((await store.findById(call.id))?.sessionConfigSnapshot).toBeNull();
  });
});
