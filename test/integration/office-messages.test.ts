import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  calls,
  events,
  officeMessages,
  webhookDeliveries,
  webhookEndpoints,
} from "../../src/db/schema.js";
import { OfficeMessageCreatedData } from "../../src/http/schemas.js";
import { saveOfficeMessage } from "../../src/office-messages/store.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

async function fixture() {
  const org = await seedOrg(db);
  const [call] = await db
    .insert(calls)
    .values({
      orgId: org.orgId,
      propertyId: org.propertyId,
      provider: "retell",
      providerCallId: "test-call",
      fromNumber: "+15550000001",
      toNumber: "+15550000002",
    })
    .returning();
  if (!call) throw new Error("missing call");
  const input = {
    orgId: org.orgId,
    propertyId: org.propertyId,
    callId: call.id,
    idempotencyKey: "intent-1",
    lineId: "line",
    lineRevision: 1,
    workflowId: "inquiry",
    kind: "custom",
    callerStatedName: "Example",
    callerStatedCallback: "private contact",
    body: "private body",
    details: [{ label: "Question", type: "text" as const, value: "private detail" }],
    identityStatus: "unverified" as const,
  };
  return { org, input };
}

describe("office message persistence", () => {
  it("commits a single minimal event and subscribed delivery across retries", async () => {
    const { org, input } = await fixture();
    await db.insert(webhookEndpoints).values([
      {
        orgId: org.orgId,
        url: "https://example.com/hook",
        secret: "test",
        events: ["office_message.created"],
      },
      {
        orgId: org.orgId,
        url: "https://example.com/other",
        secret: "test",
        events: ["call.completed"],
      },
    ]);
    const first = await db.transaction((tx) => saveOfficeMessage(tx, input));
    const retry = await db.transaction((tx) => saveOfficeMessage(tx, input));
    expect(first.created).toBe(true);
    expect(retry).toEqual({ message: first.message, created: false });
    const second = await db.transaction((tx) =>
      saveOfficeMessage(tx, { ...input, idempotencyKey: "intent-2" }),
    );
    expect(second.message.id).not.toBe(first.message.id);
    const rows = await db.select().from(events).where(eq(events.orgId, org.orgId));
    const deliveries = await db.select().from(webhookDeliveries);
    expect(rows.map((row) => row.seq)).toEqual([1, 2]);
    expect(deliveries).toHaveLength(2);
    expect(deliveries[0]?.payload).toEqual(rows[0]?.data);
    expect(OfficeMessageCreatedData.parse(rows[0]?.data)).toEqual({
      messageId: first.message.id,
      propertyId: org.propertyId,
      callId: input.callId,
      conversationId: null,
      kind: "custom",
      identityStatus: "unverified",
      createdAt: first.message.createdAt.toISOString(),
    });
    expect(JSON.stringify(rows)).not.toContain("private");
    await expect(
      db.transaction((tx) => saveOfficeMessage(tx, { ...input, workflowId: "other" })),
    ).rejects.toThrow("idempotency");
  });

  it("rolls back message, event and delivery together and permits retry", async () => {
    const { org, input } = await fixture();
    await db.insert(webhookEndpoints).values({
      orgId: org.orgId,
      url: "https://example.com/hook",
      secret: "test",
      events: ["office_message.created"],
    });
    await expect(
      db.transaction(async (tx) => {
        await saveOfficeMessage(tx, input);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await db.select().from(officeMessages)).toHaveLength(0);
    expect(await db.select().from(events)).toHaveLength(0);
    expect(await db.select().from(webhookDeliveries)).toHaveLength(0);
    expect((await db.transaction((tx) => saveOfficeMessage(tx, input))).created).toBe(true);
  });

  it("rejects changed content or identity on an existing key", async () => {
    const { input } = await fixture();
    await db.transaction((tx) => saveOfficeMessage(tx, input));
    const changes = [
      { ...input, body: "corrected body" },
      { ...input, callerStatedName: "Other" },
      { ...input, callerStatedCallback: "other contact" },
      { ...input, details: [{ label: "Question", type: "text" as const, value: "corrected" }] },
      { ...input, identityStatus: "verified" as const },
    ];
    for (const changed of changes) {
      await expect(db.transaction((tx) => saveOfficeMessage(tx, changed))).rejects.toThrow(
        "idempotency",
      );
    }
    expect(await db.select().from(officeMessages)).toHaveLength(1);
    expect(await db.select().from(events)).toHaveLength(1);
  });

  it("rejects sources outside the message organization or property", async () => {
    const { input } = await fixture();
    const other = await seedOrg(db, { phoneNumber: null });
    await expect(
      db.transaction((tx) =>
        saveOfficeMessage(tx, { ...input, orgId: other.orgId, propertyId: other.propertyId }),
      ),
    ).rejects.toThrow("source");
    await expect(
      db.transaction((tx) =>
        saveOfficeMessage(tx, { ...input, conversationId: input.callId, callId: null }),
      ),
    ).rejects.toThrow("source");
    expect(await db.select().from(officeMessages)).toHaveLength(0);
    expect(await db.select().from(events)).toHaveLength(0);
  });
});
