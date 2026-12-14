import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { properties } from "../../src/db/schema.js";
import { createDocument, deleteDocument, updateDocument } from "../../src/documents/ingest.js";
import { searchDocuments } from "../../src/documents/search.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

describe("documents: ingest and search", () => {
  it("chunks on create, finds by full-text query, scopes by org and property", async () => {
    const a = await seedOrg(db, { phoneNumber: "+15550001000" });
    const b = await seedOrg(db, { phoneNumber: "+15550002000", name: "Other" });

    const policy = await createDocument(db, {
      orgId: a.orgId,
      propertyId: null,
      title: "Maintenance policy",
      kind: "policy",
      content:
        "Water heater failures are the landlord's responsibility.\n\nTenants are responsible for replacing light bulbs and smoke detector batteries.",
    });
    await createDocument(db, {
      orgId: b.orgId,
      propertyId: null,
      title: "Other org policy",
      kind: "policy",
      content: "Water heater repairs are billed to the tenant.",
    });

    const hits = await searchDocuments(
      db,
      { orgId: a.orgId, propertyId: a.propertyId },
      "water heater not working",
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]?.documentId).toBe(policy.id);
    expect(hits[0]?.content).toContain("Water heater");
    expect(hits[0]?.rank).toBeGreaterThan(0);

    const bulbs = await searchDocuments(db, { orgId: a.orgId }, "light bulb");
    expect(bulbs.map((h) => h.content)).toEqual([expect.stringContaining("light bulbs")]);
  });

  it("re-chunks on update and removes chunks on delete", async () => {
    const a = await seedOrg(db);
    const doc = await createDocument(db, {
      orgId: a.orgId,
      propertyId: a.propertyId,
      title: "Vendors",
      kind: "vendor_list",
      content: "Plumber: Acme Plumbing 555-0100.",
    });
    expect(await searchDocuments(db, { orgId: a.orgId }, "plumber")).toHaveLength(1);

    const updated = await updateDocument(db, a.orgId, doc.id, {
      content: "Electrician: Volt Co 555-0200.",
    });
    expect(updated?.content).toContain("Electrician");
    expect(await searchDocuments(db, { orgId: a.orgId }, "plumber")).toHaveLength(0);
    expect(await searchDocuments(db, { orgId: a.orgId }, "electrician")).toHaveLength(1);

    expect(
      await updateDocument(db, "00000000-0000-0000-0000-000000000000", doc.id, { title: "x" }),
    ).toBeNull();
    expect(await deleteDocument(db, "00000000-0000-0000-0000-000000000000", doc.id)).toBe(false);
    expect(await deleteDocument(db, a.orgId, doc.id)).toBe(true);
    expect(await searchDocuments(db, { orgId: a.orgId }, "electrician")).toHaveLength(0);
  });

  it("with propertyId null searches org-wide documents only; omitted searches every property", async () => {
    const a = await seedOrg(db);
    const [other] = await db
      .insert(properties)
      .values({ orgId: a.orgId, name: "Oak Villas", address: "200 Oak St", phoneNumber: null })
      .returning();
    if (!other) throw new Error("no property");
    const leaseA = await createDocument(db, {
      orgId: a.orgId,
      propertyId: a.propertyId,
      title: "Maple Court lease",
      kind: "lease",
      content: "Tenant pays for water heater repair.",
    });
    const leaseB = await createDocument(db, {
      orgId: a.orgId,
      propertyId: other.id,
      title: "Oak Villas lease",
      kind: "lease",
      content: "Landlord covers water heater repair.",
    });
    const orgWide = await createDocument(db, {
      orgId: a.orgId,
      propertyId: null,
      title: "Company FAQ",
      kind: "faq",
      content: "Report a water heater problem to the maintenance line.",
    });
    const ids = async (propertyId?: string | null) =>
      (
        await searchDocuments(
          db,
          propertyId === undefined ? { orgId: a.orgId } : { orgId: a.orgId, propertyId },
          "water heater",
        )
      )
        .map((h) => h.documentId)
        .sort();

    expect(await ids(null)).toEqual([orgWide.id]);
    expect(await ids(a.propertyId)).toEqual([leaseA.id, orgWide.id].sort());
    expect(await ids()).toEqual([leaseA.id, leaseB.id, orgWide.id].sort());
  });

  it("returns nothing for an empty query", async () => {
    const a = await seedOrg(db);
    expect(await searchDocuments(db, { orgId: a.orgId }, "   ")).toEqual([]);
  });
});
