import { and, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { residentPhones, residents } from "../../src/db/schema.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const primaryNumbers = async (residentId: string) =>
  (
    await db
      .select({ e164: residentPhones.e164 })
      .from(residentPhones)
      .where(and(eq(residentPhones.residentId, residentId), eq(residentPhones.source, "primary")))
  ).map((row) => row.e164);

describe("resident phone mirror", () => {
  it("keeps the primary resident_phones row in step with residents.phone", async () => {
    const { orgId } = await seedOrg(db);
    const [resident] = await db
      .insert(residents)
      .values({ orgId, name: "Pat Lee", phone: "+15551110001" })
      .returning();
    if (!resident) throw new Error("no resident");
    expect(await primaryNumbers(resident.id)).toEqual(["+15551110001"]);

    await db.update(residents).set({ phone: "+15551110002" }).where(eq(residents.id, resident.id));
    expect(await primaryNumbers(resident.id)).toEqual(["+15551110002"]);

    await db.update(residents).set({ phone: null }).where(eq(residents.id, resident.id));
    expect(await primaryNumbers(resident.id)).toEqual([]);
  });
});
