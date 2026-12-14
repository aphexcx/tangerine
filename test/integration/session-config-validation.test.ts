import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import { calls } from "../../src/db/schema.js";
import * as recognition from "../../src/integrations/pms/recognition.js";
import {
  loadLineSnapshot,
  resolveLineSnapshot,
  validateSessionSnapshot,
} from "../../src/lines/config.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const store = new CallStore(db);
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

describe("session snapshot validation", () => {
  it("does not hold the writer lock during recognition or admit a concurrent retry", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const otherOrg = await seedOrg(db, { phoneNumber: null });
    const otherCall = await store.createInbound({
      orgId: otherOrg.orgId,
      propertyId: otherOrg.propertyId,
      twilioCallSid: "CA-emergency",
      fromNumber: "+15550100003",
      toNumber: "+15550100004",
    });
    const second = testDb();
    const other = new CallStore(second.db);
    let started = () => {};
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lookup = vi.spyOn(recognition, "recognizeCaller").mockImplementation(async () => {
      started();
      await gate;
      return { tier: "anonymous", reason: "no_match" };
    });
    try {
      const input = {
        orgId,
        propertyId,
        twilioCallSid: "CA-pending",
        fromNumber: "+15550100001",
        toNumber: "+15550100002",
      };
      const first = store.createInbound(input);
      await entered;
      let retryDone = false;
      const retry = other.createInbound(input).then((call) => {
        retryDone = true;
        return call;
      });
      const write = other.recordHandoff(otherCall.id, "emergency", null);
      const result = await Promise.race([
        write.then(() => "written"),
        new Promise<string>((resolve) => setTimeout(() => resolve("blocked"), 500)),
      ]);
      expect(result).toBe("written");
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(retryDone).toBe(false);
      release();
      const completed = await first;
      expect((await retry).id).toBe(completed.id);
      await expect(other.assertSessionReady(completed)).resolves.toBeUndefined();
    } finally {
      release();
      lookup.mockRestore();
      second.sqlite.close();
    }
  });
  it("serializes concurrent initializations across database handles without duplicate recognition", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const second = testDb();
    const lookup = vi.spyOn(recognition, "recognizeCaller");
    try {
      const input = {
        orgId,
        propertyId,
        twilioCallSid: "CA-concurrent",
        fromNumber: "+15550100001",
        toNumber: "+15550100002",
      };
      const other = new CallStore(second.db);
      const settled = await Promise.allSettled(
        Array.from({ length: 12 }, (_, i) => (i % 2 ? store : other).createInbound(input)),
      );
      const results = settled.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      for (const result of settled) {
        if (result.status === "rejected")
          expect(result.reason.message).toBe("Session initialization incomplete");
      }
      expect(results.filter((call) => call.inserted)).toHaveLength(1);
      expect(new Set(results.map((call) => call.id)).size).toBe(1);
      expect(lookup).toHaveBeenCalledTimes(1);
    } finally {
      lookup.mockRestore();
      second.sqlite.close();
    }
  });

  it("completes concurrent distinct caller initializations across database handles", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const second = testDb();
    try {
      const other = new CallStore(second.db);
      const calls = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          (i % 2 ? store : other).createInbound({
            orgId,
            propertyId,
            twilioCallSid: `CA-distinct-${i}`,
            fromNumber: "+15550100001",
            toNumber: "+15550100002",
          }),
        ),
      );
      expect(calls.every((call) => call.inserted && call.recognition.tier === "anonymous")).toBe(
        true,
      );
      expect(new Set(calls.map((call) => call.id)).size).toBe(12);
    } finally {
      second.sqlite.close();
    }
  });
  it("validates configured snapshot structure", async () => {
    const { propertyId } = await seedOrg(db);
    const configured = { ...resolveLineSnapshot(undefined, propertyId), kind: "configured" };
    expect(validateSessionSnapshot(JSON.stringify(configured), propertyId)).toEqual(configured);
    expect(loadLineSnapshot(JSON.stringify(configured), propertyId)).toEqual(configured);
  });

  it.each(["twilio", "retell", "sms"] as const)(
    "commits the %s snapshot before recognition and fails closed after a crash",
    async (transport) => {
      const { orgId, propertyId } = await seedOrg(db);
      const other = testDb();
      const input = { orgId, propertyId, fromNumber: "+15550100001", toNumber: "+15550100002" };
      const lookup = vi.spyOn(recognition, "recognizeCaller").mockImplementation(async () => {
        const row = other.sqlite.prepare("select session_config_snapshot from calls").get() as
          | { session_config_snapshot: string }
          | undefined;
        expect(row?.session_config_snapshot).toBeTruthy();
        throw new Error("recognition failure");
      });
      const create = () =>
        transport === "twilio"
          ? store.createInbound({ ...input, twilioCallSid: "CA-order" })
          : transport === "retell"
            ? store.createRetellInbound({
                ...input,
                providerCallId: "retell-order",
                startedAt: new Date(),
              })
            : store.createTextCall({
                ...input,
                provider: "telnyx",
                providerCallId: "sms-order",
                channel: "sms",
              });
      try {
        await expect(create()).rejects.toThrow("recognition failure");
        const [partial] = await db.select().from(calls);
        if (!partial) throw new Error("missing partial call");
        await expect(new CallStore(other.db).assertSessionReady(partial)).rejects.toThrow(
          "Session initialization incomplete",
        );
        await expect(store.loadContext(partial.id)).rejects.toThrow(
          "Session initialization incomplete",
        );
        expect(lookup).toHaveBeenCalledTimes(1);
      } finally {
        lookup.mockRestore();
        other.sqlite.close();
      }
    },
  );
  it.each(["sms", "web"] as const)(
    "rejects invalid snapshots before loading %s context",
    async (transport) => {
      const { orgId, propertyId } = await seedOrg(db);
      const call = await store.createTextCall({
        orgId,
        propertyId,
        provider: transport === "sms" ? "telnyx" : "web",
        providerCallId: transport,
        channel: transport === "sms" ? "sms" : "web_chat",
        fromNumber: transport === "sms" ? "+15550100001" : null,
        toNumber: transport === "sms" ? "+15550100002" : null,
        recognition: { tier: "anonymous", reason: "not_recognized" },
      });
      const snapshot = resolveLineSnapshot(undefined, propertyId);
      for (const invalid of [
        "{",
        "{}",
        JSON.stringify({ ...snapshot, revision: { ...snapshot.revision, propertyId: "other" } }),
      ]) {
        await db.update(calls).set({ sessionConfigSnapshot: invalid }).where(eq(calls.id, call.id));
        await expect(store.loadContext(call.id)).rejects.toThrow("Invalid session line snapshot");
      }
      await db.update(calls).set({ sessionConfigSnapshot: null }).where(eq(calls.id, call.id));
      expect(await store.loadContext(call.id)).not.toBeNull();
    },
  );

  it.each(["twilio", "retell"] as const)(
    "rejects a corrupt %s retry before recognition",
    async (provider) => {
      const { orgId, propertyId } = await seedOrg(db);
      const input = { orgId, propertyId, fromNumber: "+15550100001", toNumber: "+15550100002" };
      const create = () =>
        provider === "twilio"
          ? store.createInbound({ ...input, twilioCallSid: "CA-invalid" })
          : store.createRetellInbound({
              ...input,
              providerCallId: "invalid",
              startedAt: new Date(),
            });
      const call = await create();
      await db.update(calls).set({ sessionConfigSnapshot: "{}" }).where(eq(calls.id, call.id));
      expect((await create()).recognition.tier).toBe("anonymous");
      await expect(store.loadContext(call.id)).rejects.toThrow("Invalid session line snapshot");
    },
  );
});
