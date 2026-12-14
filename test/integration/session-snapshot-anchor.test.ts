import { eq } from "drizzle-orm";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import { calls } from "../../src/db/schema.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const store = new CallStore(db);
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

it("allows pre-admission replacement but fences replacement and restoration after admission", async () => {
  const { orgId, propertyId } = await seedOrg(db);
  const call = await store.createTextCall({
    orgId,
    propertyId,
    provider: "web",
    providerCallId: "snapshot-anchor",
    channel: "web_chat",
    fromNumber: null,
    toNumber: null,
    recognition: { tier: "anonymous", reason: "disabled" },
  });
  if (!call.identityEpoch || !call.sessionConfigSnapshot) throw new Error("missing fixture");
  const replacement = `${call.sessionConfigSnapshot} `;
  await db.update(calls).set({ sessionConfigSnapshot: replacement }).where(eq(calls.id, call.id));
  expect((await store.findById(call.id))?.identityEpoch).toBe(call.identityEpoch);
  const publish = vi.fn();
  await expect(
    store.runWithIdentityEpoch(call.id, call.identityEpoch, publish, call.sessionConfigSnapshot),
  ).rejects.toThrow("Identity epoch mismatch");
  await store.runWithIdentityEpoch(call.id, call.identityEpoch, publish, replacement);
  await db
    .update(calls)
    .set({ sessionConfigSnapshot: call.sessionConfigSnapshot })
    .where(eq(calls.id, call.id));
  await db.update(calls).set({ sessionConfigSnapshot: replacement }).where(eq(calls.id, call.id));
  await expect(store.runWithIdentityEpoch(call.id, call.identityEpoch, publish)).rejects.toThrow(
    "Identity epoch mismatch",
  );
  expect(publish).toHaveBeenCalledTimes(1);
});
