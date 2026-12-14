import pino from "pino";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { properties } from "../../src/db/schema.js";
import { createDocument } from "../../src/documents/ingest.js";
import { documentOperations } from "../../src/operations/handlers/documents.js";
import type { OperationContext } from "../../src/operations/types.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

describe("document property scope", () => {
  it("filters lists and search, and protects reads, writes and delete plans", async () => {
    const a = await seedOrg(db);
    const [other] = await db
      .insert(properties)
      .values({ orgId: a.orgId, name: "Other", address: "2 Main" })
      .returning();
    if (!other) throw new Error("no property");
    const body = { title: "Policy", kind: "policy" as const, content: "Water heater policy" };
    const allowed = await createDocument(db, { ...body, orgId: a.orgId, propertyId: a.propertyId });
    const denied = await createDocument(db, { ...body, orgId: a.orgId, propertyId: other.id });
    const orgWide = await createDocument(db, { ...body, orgId: a.orgId, propertyId: null });
    const ctx = {
      db,
      actor: { orgId: a.orgId, propertyIds: [a.propertyId] },
      log: pino({ level: "silent" }),
    } as unknown as OperationContext;
    const op = (id: string) => {
      const result = documentOperations.find((entry) => entry.id === `document.${id}`);
      if (!result) throw new Error(`missing operation ${id}`);
      return result;
    };
    const list = await op("list").run(ctx, { limit: 10 });
    expect(list).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: allowed.id }),
        expect.objectContaining({ id: orgWide.id }),
      ]),
      nextCursor: null,
    });
    const search = await op("search").run(ctx, { query: "water heater" });
    expect(search).toMatchObject({
      hits: expect.arrayContaining([
        expect.objectContaining({ documentId: allowed.id }),
        expect.objectContaining({ documentId: orgWide.id }),
      ]),
    });
    expect(search).not.toMatchObject({
      hits: expect.arrayContaining([expect.objectContaining({ documentId: denied.id })]),
    });
    expect(await op("get").run(ctx, { id: allowed.id })).toMatchObject({ id: allowed.id });
    expect(await op("get").run(ctx, { id: orgWide.id })).toMatchObject({ id: orgWide.id });
    for (const id of [denied.id]) {
      await expect(op("get").run(ctx, { id })).rejects.toMatchObject({ status: 403 });
      await expect(
        op("update").run(ctx, { id, ...body, propertyId: a.propertyId }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(op("delete").run(ctx, { id })).rejects.toMatchObject({ status: 403 });
      await expect(op("delete").plan?.(ctx, { id })).rejects.toMatchObject({ status: 403 });
    }
    await expect(op("update").run(ctx, { id: orgWide.id, ...body })).rejects.toMatchObject({
      status: 403,
    });
    await expect(op("delete").run(ctx, { id: orgWide.id })).rejects.toMatchObject({ status: 403 });
    for (const propertyId of [other.id, null]) {
      await expect(op("create").run(ctx, { ...body, propertyId })).rejects.toMatchObject({
        status: 403,
      });
      await expect(
        op("update").run(ctx, { id: allowed.id, ...body, propertyId }),
      ).rejects.toMatchObject({ status: 403 });
    }
    await expect(op("list").run(ctx, { limit: 10, propertyId: other.id })).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      op("search").run(ctx, { query: "water", propertyId: other.id }),
    ).rejects.toMatchObject({ status: 403 });
    ctx.actor.propertyIds = [];
    expect(await op("list").run(ctx, { limit: 10 })).toMatchObject({ items: [] });
    expect(await op("search").run(ctx, { query: "water" })).toEqual({ hits: [] });
  });
  it("keeps another organization's documents out of an organization's list", async () => {
    const a = await seedOrg(db);
    const b = await seedOrg(db, { phoneNumber: null, name: "Other Org" });
    const body = { title: "Policy", kind: "policy" as const, content: "Water heater policy" };
    const own = await createDocument(db, { ...body, orgId: a.orgId, propertyId: null });
    await createDocument(db, { ...body, orgId: b.orgId, propertyId: null });
    await createDocument(db, { ...body, orgId: b.orgId, propertyId: b.propertyId });
    const ctx = {
      db,
      actor: { orgId: a.orgId, propertyIds: null },
      log: pino({ level: "silent" }),
    } as unknown as OperationContext;
    const list = documentOperations.find((entry) => entry.id === "document.list");
    if (!list) throw new Error("missing operation list");
    const result = (await list.run(ctx, { limit: 10 })) as { items: { id: string }[] };
    expect(result.items.map(({ id }) => id)).toEqual([own.id]);
  });
});
