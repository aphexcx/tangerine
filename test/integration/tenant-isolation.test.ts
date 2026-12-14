import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { calls } from "../../src/db/schema.js";
import { getCallDetail } from "../../src/storage/calls.js";
import { findOrgProperty } from "../../src/storage/properties.js";
import { createUnit, unitBelongsToOrg } from "../../src/storage/units.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

async function twoOrgs() {
  const own = await seedOrg(db);
  const other = await seedOrg(db, { name: "Other PM Co", phoneNumber: null });
  return { own, other };
}

describe("storage reads scoped to one organization", () => {
  it("finds a call's detail only inside its own organization", async () => {
    const { own, other } = await twoOrgs();
    const [call] = await db
      .insert(calls)
      .values({
        orgId: own.orgId,
        propertyId: own.propertyId,
        providerCallId: "CA-tenant",
        twilioCallSid: "CA-tenant",
        fromNumber: "+15550004000",
        toNumber: "+15550001000",
      })
      .returning();
    if (!call) throw new Error("no call");
    expect((await getCallDetail(db, own.orgId, call.id))?.call.id).toBe(call.id);
    expect(await getCallDetail(db, other.orgId, call.id)).toBeNull();
  });

  it("finds a property only inside its own organization", async () => {
    const { own, other } = await twoOrgs();
    expect((await findOrgProperty(db, own.orgId, own.propertyId))?.id).toBe(own.propertyId);
    expect(await findOrgProperty(db, other.orgId, own.propertyId)).toBeNull();
  });

  it("places a unit only in the organization that owns its property", async () => {
    const { own, other } = await twoOrgs();
    const unit = await createUnit(db, own.propertyId, "4B");
    expect(await unitBelongsToOrg(db, own.orgId, unit.id)).toBe(true);
    expect(await unitBelongsToOrg(db, other.orgId, unit.id)).toBe(false);
  });
});
