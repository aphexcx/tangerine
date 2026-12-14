import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import { callInitializations, calls } from "../../src/db/schema.js";
import * as recognition from "../../src/integrations/pms/recognition.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const store = new CallStore(db);
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

describe("session initialization recovery", () => {
  it.each(["twilio", "retell", "sms"] as const)(
    "completes a slow unclaimed %s initialization after lease expiry",
    async (transport) => {
      const { orgId, propertyId } = await seedOrg(db);
      let started = () => {};
      let release = () => {};
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const lookup = vi.spyOn(recognition, "recognizeCaller").mockImplementation(async () => {
        started();
        await gate;
        return { tier: "anonymous", reason: "no_match" };
      });
      const input = { orgId, propertyId, fromNumber: "+15550100001", toNumber: "+15550100002" };
      const create = () =>
        transport === "twilio"
          ? store.createInbound({ ...input, twilioCallSid: "CA-slow" })
          : transport === "retell"
            ? store.createRetellInbound({
                ...input,
                providerCallId: "retell-slow",
                startedAt: new Date(),
              })
            : store.createTextCall({
                ...input,
                provider: "telnyx",
                providerCallId: "sms-slow",
                channel: "sms",
              });
      try {
        const pending = create();
        await entered;
        await db.update(callInitializations).set({ expiresAt: new Date(0) });
        release();
        const call = await pending;
        expect(call.status).toBe("in_progress");
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(await db.select().from(callInitializations)).toHaveLength(0);
      } finally {
        release();
        lookup.mockRestore();
      }
    },
  );
  it("waits for the active lease before recovering", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    let release = () => {};
    let started = () => {};
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let attempts = 0;
    const lookup = vi.spyOn(recognition, "recognizeCaller").mockImplementation(async () => {
      attempts++;
      if (attempts === 1) {
        started();
        await gate;
      }
      return { tier: "anonymous", reason: "no_match" };
    });
    const input = {
      orgId,
      propertyId,
      twilioCallSid: "CA-expiry",
      fromNumber: "+15550100001",
      toNumber: "+15550100002",
    };
    try {
      const original = store.createInbound(input).then(
        () => "completed",
        (err: Error) => err.message,
      );
      await entered;
      await db.update(callInitializations).set({ expiresAt: new Date(Date.now() + 150) });
      const retry = store.createInbound(input);
      const early = await Promise.race([
        retry.then(() => "completed"),
        new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 25)),
      ]);
      expect(early).toBe("waiting");
      expect(attempts).toBe(1);
      expect((await retry).inserted).toBe(false);
      expect(attempts).toBe(2);
      release();
      expect(await original).toBe("Session initialization changed");
    } finally {
      release();
      lookup.mockRestore();
    }
  });
  it.each(["twilio", "retell", "sms"] as const)(
    "recovers an expired %s initialization and fences the stale owner",
    async (transport) => {
      const { orgId, propertyId } = await seedOrg(db);
      const second = testDb();
      let started = () => {};
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let attempts = 0;
      const lookup = vi.spyOn(recognition, "recognizeCaller").mockImplementation(async () => {
        attempts++;
        if (attempts === 1) {
          started();
          await gate;
        }
        return { tier: "anonymous", reason: "no_match" };
      });
      const input = { orgId, propertyId, fromNumber: "+15550100001", toNumber: "+15550100002" };
      const create = () =>
        transport === "twilio"
          ? store.createInbound({ ...input, twilioCallSid: "CA-recovery" })
          : transport === "retell"
            ? store.createRetellInbound({
                ...input,
                providerCallId: "retell-recovery",
                startedAt: new Date(),
              })
            : store.createTextCall({
                ...input,
                provider: "telnyx",
                providerCallId: "sms-recovery",
                channel: "sms",
              });
      try {
        const original = create().then(
          () => "completed",
          (err: Error) => err.message,
        );
        await entered;
        const [partial] = await second.db.select().from(calls);
        if (!partial) throw new Error("missing partial call");
        const other = new CallStore(second.db);
        await expect(other.assertSessionReady(partial)).rejects.toThrow(
          "Session initialization incomplete",
        );
        await second.db
          .update(callInitializations)
          .set({ expiresAt: new Date(0) })
          .where(eq(callInitializations.callId, partial.id));
        const outcomes = await Promise.allSettled(
          Array.from({ length: 8 }, (_, index) =>
            (index % 2 ? store : other).recoverSessionInitialization(partial),
          ),
        );
        const recovered = outcomes.find((outcome) => outcome.status === "fulfilled");
        if (recovered?.status !== "fulfilled") throw new Error("recovery failed");
        expect(attempts).toBe(2);
        await expect(other.assertSessionReady(recovered.value)).resolves.toBeUndefined();
        release();
        expect(await original).toBe("Session initialization changed");
        expect(await db.select().from(callInitializations)).toHaveLength(0);
      } finally {
        release();
        lookup.mockRestore();
        second.sqlite.close();
      }
    },
  );
});
