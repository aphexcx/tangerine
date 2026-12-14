import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { calls } from "../../src/db/schema.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

/**
 * The provider identity the schema enforces. Postgres had a trigger filling `provider_call_id`
 * from the Twilio CallSid; SQLite cannot assign `NEW.*` in a trigger, so the insert path sets it
 * and these checks are what stop a caller from writing a row that disagrees with itself.
 */
describe("call provider identity", () => {
  it("accepts a consistent provider identity and rejects every inconsistent one", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const insert = (values: {
      provider?: "twilio" | "retell";
      providerCallId: string;
      twilioCallSid: string | null;
    }) =>
      db
        .insert(calls)
        .values({
          orgId,
          propertyId,
          fromNumber: "+15551234567",
          toNumber: "+15550001000",
          ...values,
        })
        .returning();

    const raw = (provider: string, providerCallId: string, sid: string | null) =>
      db.run(sql`
        insert into calls (org_id, property_id, provider, provider_call_id, twilio_call_sid,
          from_number, to_number)
        values (${orgId}, ${propertyId}, ${provider}, ${providerCallId}, ${sid},
          '+15551234567', '+15550001000')
      `);

    expect(await insert({ twilioCallSid: "CA1", providerCallId: "CA1" })).toHaveLength(1);
    expect(
      await insert({ provider: "retell", providerCallId: "retell_1", twilioCallSid: null }),
    ).toHaveLength(1);

    for (const [provider, providerCallId, sid] of [
      ["twilio", "CA3", "CA2"],
      ["retell", "retell_2", "CA5"],
      ["retell", "   ", null],
      ["retell", "retell_1", null],
      ["unknown", "id", null],
    ] as const) {
      await expect(raw(provider, providerCallId, sid)).rejects.toThrow();
    }

    const [twilio] = await db.select().from(calls).where(eq(calls.twilioCallSid, "CA1"));
    if (!twilio) throw new Error("no twilio call");
    await expect(
      db.update(calls).set({ providerCallId: "wrong" }).where(eq(calls.id, twilio.id)),
    ).rejects.toThrow();
    await expect(
      db.update(calls).set({ twilioCallSid: "CA_fake" }).where(eq(calls.id, twilio.id)),
    ).rejects.toThrow();
  });
});
