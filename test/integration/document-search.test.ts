import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { documentChunks, documents, properties } from "../../src/db/schema.js";
import { matchExpression, searchDocuments } from "../../src/documents/search.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

async function seed() {
  const { orgId, propertyId } = await seedOrg(db);
  const [other] = await db
    .insert(properties)
    .values({ orgId, name: "Oak Ridge", address: "7 Oak Rd", phoneNumber: "+15550001001" })
    .returning();
  const [lease] = await db
    .insert(documents)
    .values({
      orgId,
      propertyId,
      title: "Lease",
      kind: "lease",
      content: "Lease terms.",
    })
    .returning();
  const [policy] = await db
    .insert(documents)
    .values({
      orgId,
      propertyId: null,
      title: "Maintenance policy",
      kind: "policy",
      content: "Policy.",
    })
    .returning();
  if (!other || !lease || !policy) throw new Error("no fixtures");
  await db.insert(documentChunks).values([
    {
      documentId: lease.id,
      orgId,
      propertyId,
      ord: 0,
      content: "The water heater leaking is the landlord's responsibility after hours.",
    },
    {
      documentId: lease.id,
      orgId,
      propertyId,
      ord: 1,
      content: "The furnace pilot light holds a steady flame.",
    },
    {
      documentId: lease.id,
      orgId,
      propertyId,
      ord: 2,
      content: "Tenant noise complaints go to the office during business hours.",
    },
    {
      documentId: policy.id,
      orgId,
      propertyId: null,
      ord: 0,
      content: "Water damage is an emergency: call the emergency line.",
    },
    {
      documentId: policy.id,
      orgId,
      propertyId: other.id,
      ord: 1,
      content: "Water shutoff for Oak Ridge is behind the clubhouse.",
    },
  ]);
  return { orgId, propertyId, otherId: other.id, lease, policy };
}

const contents = (hits: { content: string }[]) => hits.map((hit) => hit.content);

describe("document search", () => {
  it("ranks the chunk that matched more terms first and exposes a higher-is-better rank", async () => {
    const { orgId, propertyId } = await seed();
    const hits = await searchDocuments(db, { orgId, propertyId }, "water heater leaking");
    expect(hits[0]?.content).toContain("water heater leaking");
    expect(hits[0]?.rank).toBeGreaterThan(0);
    expect(hits.length).toBeGreaterThan(1);
    expect(hits.map((hit) => hit.rank)).toEqual(
      [...hits.map((hit) => hit.rank)].sort((a, b) => b - a),
    );
  });

  it("stems, so a caller's word finds the document's word", async () => {
    const { orgId, propertyId } = await seed();
    expect(contents(await searchDocuments(db, { orgId, propertyId }, "leak"))[0]).toContain(
      "water heater leaking",
    );
    expect(contents(await searchDocuments(db, { orgId, propertyId }, "flames"))[0]).toContain(
      "pilot light",
    );
  });

  it("treats FTS5 syntax in the query as text instead of failing", async () => {
    const { orgId, propertyId } = await seed();
    const water = "The water heater leaking is the landlord's responsibility after hours.";
    expect(
      contents(await searchDocuments(db, { orgId, propertyId }, "water heater: leak"))[0],
    ).toBe(water);
    for (const query of ['"water', "water OR"]) {
      expect(contents(await searchDocuments(db, { orgId, propertyId }, query)), query).toContain(
        water,
      );
    }
    for (const query of ["pilot-", "pilot (light", "-pilot", "pilot AND"]) {
      expect(contents(await searchDocuments(db, { orgId, propertyId }, query))[0], query).toContain(
        "pilot light",
      );
    }
    expect(await searchDocuments(db, { orgId, propertyId }, "NEAR(")).toEqual([]);
  });

  it("matches a word the document inflects, and ignores stopwords that match anything", async () => {
    const { orgId, propertyId } = await seed();
    const hits = await searchDocuments(db, { orgId, propertyId }, "no heat in unit");
    expect(hits[0]?.content).toContain("water heater leaking");
    expect(contents(hits)).not.toContain(
      "Tenant noise complaints go to the office during business hours.",
    );
    expect(matchExpression("no heat in unit")).toBe('"heat"* OR "unit"*');
  });

  it("returns nothing for a query with no searchable terms", async () => {
    const { orgId } = await seed();
    expect(await searchDocuments(db, { orgId }, "   ")).toEqual([]);
    expect(await searchDocuments(db, { orgId }, "?!")).toEqual([]);
    expect(matchExpression("  ")).toBeNull();
    expect(matchExpression("İN THE Heater")).toBe('"Heater"*');
  });

  it("scopes to the property plus org-wide documents, never another property's", async () => {
    const { orgId, propertyId, otherId } = await seed();
    const here = contents(await searchDocuments(db, { orgId, propertyId }, "water"));
    expect(here).toContain("Water damage is an emergency: call the emergency line.");
    expect(here).not.toContain("Water shutoff for Oak Ridge is behind the clubhouse.");

    const orgWide = contents(await searchDocuments(db, { orgId, propertyId: null }, "water"));
    expect(orgWide).toEqual(["Water damage is an emergency: call the emergency line."]);

    const other = contents(await searchDocuments(db, { orgId, propertyId: otherId }, "water"));
    expect(other).toContain("Water shutoff for Oak Ridge is behind the clubhouse.");
    expect(other).not.toContain(
      "The water heater leaking is the landlord's responsibility after hours.",
    );
  });

  it("filters by document kind, one kind or several", async () => {
    const { orgId } = await seed();
    const all = await searchDocuments(db, { orgId }, "water");
    expect(new Set(all.map((hit) => hit.documentKind))).toEqual(new Set(["lease", "policy"]));

    const policies = await searchDocuments(db, { orgId, kinds: ["policy"] }, "water");
    expect(policies.length).toBeGreaterThan(0);
    expect(policies.every((hit) => hit.documentKind === "policy")).toBe(true);

    const both = await searchDocuments(db, { orgId, kinds: ["lease", "policy"] }, "water");
    expect(new Set(both.map((hit) => hit.documentKind))).toEqual(new Set(["lease", "policy"]));

    expect(await searchDocuments(db, { orgId, kinds: ["vendor_list"] }, "water")).toEqual([]);
  });

  it("keeps the index in step when a chunk is updated or deleted", async () => {
    const { orgId, propertyId, lease } = await seed();
    await db
      .update(documentChunks)
      .set({ content: "The balcony door lock is broken." })
      .where(eq(documentChunks.ord, 0));
    expect(await searchDocuments(db, { orgId, propertyId }, "heater")).toEqual([]);
    expect(contents(await searchDocuments(db, { orgId, propertyId }, "balcony"))[0]).toContain(
      "balcony door",
    );

    await db.delete(documentChunks).where(eq(documentChunks.ord, 0));
    expect(await searchDocuments(db, { orgId, propertyId }, "balcony")).toEqual([]);
    expect(
      await db.select().from(documentChunks).where(eq(documentChunks.documentId, lease.id)),
    ).toHaveLength(2);
  });

  it("folds accents, so a caller's spelling finds the document", async () => {
    const { orgId, propertyId, lease } = await seed();
    await db.insert(documentChunks).values({
      documentId: lease.id,
      orgId,
      propertyId,
      ord: 9,
      content: "The café in the lobby closes at three.",
    });
    expect(contents(await searchDocuments(db, { orgId, propertyId }, "cafe"))[0]).toContain("café");
    expect(contents(await searchDocuments(db, { orgId, propertyId }, "café"))[0]).toContain("café");
  });

  it("never returns a chunk from another organization", async () => {
    const a = await seed();
    const b = await seedOrg(db, { phoneNumber: "+15550009000", name: "Other PM" });
    const [doc] = await db
      .insert(documents)
      .values({ orgId: b.orgId, title: "Lease", kind: "lease", content: "x" })
      .returning();
    if (!doc) throw new Error("no doc");
    await db.insert(documentChunks).values({
      documentId: doc.id,
      orgId: b.orgId,
      ord: 0,
      content: "Water heater leaking is the tenant's problem here.",
    });
    const hits = await searchDocuments(db, { orgId: a.orgId }, "water heater leaking");
    expect(
      hits.every((hit) => hit.content !== "Water heater leaking is the tenant's problem here."),
    ).toBe(true);
  });
});
