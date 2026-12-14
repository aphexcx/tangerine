import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CallStore, type IdentityEpoch } from "../../src/calls/store.js";
import { retellHistoryBoundary } from "../../src/channels/history-boundary.js";
import { calls, callTurns } from "../../src/db/schema.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const store = new CallStore(db);
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

describe("identity epoch fence", () => {
  it("refuses publication atomically when the snapshot changes after admission", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const call = await store.createRetellInbound({
      orgId,
      propertyId,
      providerCallId: "retell-snapshot-fence",
      fromNumber: "+15551234567",
      toNumber: "+15550001000",
      startedAt: new Date(),
    });
    if (!call.identityEpoch) throw new Error("missing epoch");
    const publish = vi.fn();
    await store.runWithIdentityEpoch(call.id, call.identityEpoch, publish);
    await db.update(calls).set({ sessionConfigSnapshot: "{}" }).where(eq(calls.id, call.id));
    await expect(store.runWithIdentityEpoch(call.id, call.identityEpoch, publish)).rejects.toThrow(
      "Invalid session line snapshot",
    );
    expect(publish).toHaveBeenCalledTimes(1);
  });
  it("updates and finalizes a transcript after first verification", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const call = await store.createRetellInbound({
      orgId,
      propertyId,
      providerCallId: "retell-verified",
      fromNumber: "+15551234567",
      toNumber: "+15550001000",
      startedAt: new Date(),
    });
    await db
      .update(calls)
      .set({ historyBoundary: JSON.stringify(retellHistoryBoundary([], [])) })
      .where(eq(calls.id, call.id));
    expect(
      await store.syncRetellTranscript(call.id, [{ role: "caller", content: "verified" }]),
    ).toBe(true);
    expect(await store.listTurns(call.id)).toMatchObject([{ seq: 0, content: "verified" }]);
    const closed = await store.finalizeRetellCall(call.id, {
      status: "completed",
      endedAt: new Date(),
      durationSeconds: 1,
      turns: [{ role: "caller", content: "final" }],
    });
    expect(closed?.status).toBe("completed");
    expect(await store.listTurns(call.id)).toMatchObject([{ seq: 0, content: "final" }]);
  });

  it.each([['{"version":1,"kind":"discard"}'], ["not json"], [null]])(
    "preserves stored turns for untrusted Retell history boundary %s",
    async (boundary) => {
      const { orgId, propertyId } = await seedOrg(db);
      const call = await store.createRetellInbound({
        orgId,
        propertyId,
        providerCallId: "retell-discard",
        fromNumber: "+15551234567",
        toNumber: "+15550001000",
        startedAt: new Date(),
      });
      await store.syncRetellTranscript(call.id, [{ role: "caller", content: "preserved" }]);
      await db.update(calls).set({ historyBoundary: boundary }).where(eq(calls.id, call.id));
      expect(
        await store.syncRetellTranscript(call.id, [{ role: "agent", content: "delayed" }]),
      ).toBe(true);
      expect(await store.listTurns(call.id)).toMatchObject([{ seq: 0, content: "preserved" }]);
      const closed = await store.finalizeRetellCall(call.id, {
        status: "completed",
        endedAt: new Date(),
        durationSeconds: 1,
        turns: [{ role: "agent", content: "delayed final" }],
      });
      expect(closed?.status).toBe("completed");
      expect(await store.listTurns(call.id)).toMatchObject([{ seq: 0, content: "preserved" }]);
    },
  );

  it("does not replace a Retell transcript from a stale epoch", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const call = await store.createRetellInbound({
      orgId,
      propertyId,
      providerCallId: "retell-epoch",
      fromNumber: "+15551234567",
      toNumber: "+15550001000",
      startedAt: new Date(),
    });
    const oldEpoch = call.identityEpoch;
    if (!oldEpoch) throw new Error("no epoch");
    expect(
      await store.syncRetellTranscript(
        call.id,
        [{ role: "caller", content: "before" }],
        undefined,
        oldEpoch,
      ),
    ).toBe(true);
    await db.update(calls).set({ identityEpoch: "new epoch" }).where(eq(calls.id, call.id));
    await expect(
      store.syncRetellTranscript(
        call.id,
        [{ role: "agent", content: "stale" }],
        undefined,
        oldEpoch,
      ),
    ).rejects.toThrow("Identity epoch mismatch");
    expect(await store.listTurns(call.id)).toMatchObject([{ seq: 0, content: "before" }]);
    expect(
      await store.syncRetellTranscript(
        call.id,
        [{ role: "agent", content: "current" }],
        undefined,
        "new epoch",
      ),
    ).toBe(true);
    expect(await store.listTurns(call.id)).toMatchObject([{ seq: 0, content: "current" }]);
  });

  it("rejects stale turns and publication after replacement without partial writes", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const oldEpoch: IdentityEpoch = "old epoch";
    const newEpoch: IdentityEpoch = "new epoch";
    const [call] = await db
      .insert(calls)
      .values({
        orgId,
        propertyId,
        providerCallId: "CA-epoch",
        twilioCallSid: "CA-epoch",
        fromNumber: "+15551234567",
        toNumber: "+15550001000",
        identityEpoch: oldEpoch,
      })
      .returning();
    if (!call) throw new Error("no call");

    expect(await store.runWithIdentityEpoch(call.id, oldEpoch, () => "published")).toBe(
      "published",
    );
    await store.appendTurn(call.id, { role: "caller", content: "before" }, undefined, oldEpoch);
    await db
      .update(calls)
      .set({ lookupEvidence: "new evidence", historyBoundary: "new boundary" })
      .where(eq(calls.id, call.id));
    expect(await store.runWithIdentityEpoch(call.id, oldEpoch, () => "still current")).toBe(
      "still current",
    );
    await db.update(calls).set({ identityEpoch: newEpoch }).where(eq(calls.id, call.id));

    const publish = vi.fn();
    await expect(store.runWithIdentityEpoch(call.id, oldEpoch, publish)).rejects.toThrow(
      "Identity epoch mismatch",
    );
    expect(publish).not.toHaveBeenCalled();
    await expect(
      store.appendTurn(call.id, { role: "agent", content: "stale" }, undefined, oldEpoch),
    ).rejects.toThrow("Identity epoch mismatch");
    await expect(
      store.appendTurn(call.id, { role: "agent", content: "empty epoch" }, undefined, ""),
    ).rejects.toThrow("Identity epoch mismatch");
    const [before] = await db.select().from(callTurns).where(eq(callTurns.callId, call.id));
    if (!before) throw new Error("no turn");
    await expect(store.truncateTurn(before.id, "stale", oldEpoch)).rejects.toThrow(
      "Identity epoch mismatch",
    );
    await expect(
      store.recordHandoff(call.id, "emergency", null, undefined, oldEpoch),
    ).rejects.toThrow("Identity epoch mismatch");
    const write = vi.fn(async () => ({}));
    await expect(
      store.recordEmergencyEscalation(
        call.id,
        undefined,
        { write, disposition: () => ({ needsCallback: true }) },
        oldEpoch,
      ),
    ).rejects.toThrow("Identity epoch mismatch");
    expect(write).not.toHaveBeenCalled();
    const [unchanged] = await db.select().from(calls).where(eq(calls.id, call.id));
    expect(unchanged).toMatchObject({ handoffReason: null, pendingEmergencyCallback: false });
    expect(await db.select().from(callTurns).where(eq(callTurns.callId, call.id))).toMatchObject([
      { seq: 0, content: "before" },
    ]);

    expect(await store.runWithIdentityEpoch(call.id, newEpoch, () => "new publication")).toBe(
      "new publication",
    );
    const turn = await store.appendTurn(
      call.id,
      { role: "agent", content: "current" },
      undefined,
      newEpoch,
    );
    expect(turn.seq).toBe(1);
    expect(turn.content).toBe("current");
    await expect(store.runWithIdentityEpoch("missing", oldEpoch, publish)).rejects.toThrow(
      "Identity epoch mismatch",
    );
    expect(publish).not.toHaveBeenCalled();

    await db.update(calls).set({ identityEpoch: null }).where(eq(calls.id, call.id));
    await expect(store.runWithIdentityEpoch(call.id, oldEpoch, publish)).rejects.toThrow();
    const [first, second] = await Promise.all([
      store.ensureIdentityEpoch(call.id),
      store.ensureIdentityEpoch(call.id),
    ]);
    expect(first).toBeTruthy();
    expect(second).toBe(first);
    const [updated] = await db.select().from(calls).where(eq(calls.id, call.id));
    expect(updated).toMatchObject({
      identityEpoch: first,
      lookupEvidence: "new evidence",
      historyBoundary: "new boundary",
    });
    await db.update(calls).set({ identityEpoch: "" }).where(eq(calls.id, call.id));
    await expect(store.ensureIdentityEpoch(call.id)).rejects.toThrow();
    await expect(store.runWithIdentityEpoch(call.id, "", publish)).rejects.toThrow();
    await expect(store.ensureIdentityEpoch("missing")).rejects.toThrow();
    expect(publish).not.toHaveBeenCalled();
  });

  it("retains the epoch after reopening a separate SQLite connection", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const call = await store.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA-durable-epoch",
      fromNumber: "+15551234567",
      toNumber: "+15550001000",
    });
    const oldEpoch = call.identityEpoch;
    if (!oldEpoch) throw new Error("missing epoch");
    await db.update(calls).set({ identityEpoch: "new-durable-epoch" }).where(eq(calls.id, call.id));
    const reopened = testDb();
    try {
      const otherStore = new CallStore(reopened.db);
      expect((await otherStore.findById(call.id))?.identityEpoch).toBe("new-durable-epoch");
      await expect(
        otherStore.appendTurn(call.id, { role: "agent", content: "stale" }, undefined, oldEpoch),
      ).rejects.toThrow("Identity epoch mismatch");
      await otherStore.appendTurn(
        call.id,
        { role: "agent", content: "current" },
        undefined,
        "new-durable-epoch",
      );
      expect(await store.listTurns(call.id)).toMatchObject([{ content: "current" }]);
    } finally {
      reopened.sqlite.close();
    }
  });
});
