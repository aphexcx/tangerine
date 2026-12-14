import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, expect, it } from "vitest";
import { buildTools } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import { type DocumentKind, documents, properties, residents, units } from "../../src/db/schema.js";
import { createDocument } from "../../src/documents/ingest.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
beforeEach(() => truncateAll(db));
afterAll(() => sqlite.close());

it.each([
  ["voice", false],
  ["voice", true],
  ["web_chat", false],
  ["web_chat", true],
] as const)("only returns shared documents for %s with verified=%s", async (channel, verified) => {
  const { orgId, propertyId } = await seedOrg(db);
  const otherOrg = await seedOrg(db, { phoneNumber: "+15550001099" });
  const [otherProperty] = await db
    .insert(properties)
    .values({ orgId, name: "Other", address: "Other", phoneNumber: "+15550001098" })
    .returning();
  if (!otherProperty) throw new Error("Missing property");

  async function add(
    title: string,
    kind: DocumentKind,
    property: string | null,
    shared: boolean,
    documentOrg = orgId,
  ) {
    const doc = await createDocument(db, {
      orgId: documentOrg,
      propertyId: property,
      title,
      kind,
      content: `${title} parking guidance`,
    });
    if (shared) await db.update(documents).set({ isPublic: true }).where(eq(documents.id, doc.id));
  }
  await add("Private local", "policy", propertyId, false);
  await add("Shared local", "policy", propertyId, true);
  await add("Private company", "faq", null, false);
  await add("Shared company", "faq", null, true);
  await add("Private emergency", "emergency_procedure", propertyId, false);
  await add("Shared emergency", "emergency_procedure", propertyId, true);
  await add("Other property", "policy", otherProperty.id, true);
  await add("Other organization", "policy", otherOrg.propertyId, true, otherOrg.orgId);
  await add("Shared lease", "lease", propertyId, true);

  const store = new CallStore(db);
  const call =
    channel === "voice"
      ? await store.createInbound({
          orgId,
          propertyId,
          twilioCallSid: "CA0000000000000000000000000000001",
          fromNumber: "+15559990000",
          toNumber: "+15550001000",
        })
      : await store.createTextCall({
          orgId,
          propertyId,
          provider: "web",
          providerCallId: "legacy-visibility",
          channel: "web_chat",
          fromNumber: null,
          toNumber: null,
        });
  const [property] = await db.select().from(properties).where(eq(properties.id, propertyId));
  if (!property || !call.identityEpoch) throw new Error("Missing fixture");
  const ctx: CallContext = {
    callId: call.id,
    orgId,
    property,
    identityEpoch: call.identityEpoch,
    workflowSelectionEnabled: false,
    provider: "twilio",
    channel,
    profile: profileFor(channel),
    resident: null,
    unit: null,
    recognition: { tier: "anonymous", reason: "disabled" },
    callerVerified: false,
    openWorkOrders: [],
    priorTurns: [],
    fromNumber: null,
    startedAt: call.startedAt,
  };
  const tools = buildTools({ db, callStore: store, ctx, log: pino({ level: "silent" }) });
  if (verified) {
    const [unit] = await db.insert(units).values({ propertyId, label: "4B" }).returning();
    if (!unit) throw new Error("Missing unit");
    await db.insert(residents).values({ orgId, unitId: unit.id, name: "Jane Doe" });
    const lookup = await tools.run("lookup_resident", { name: "Jane Doe", unit_label: "4B" });
    expect(lookup.isError).toBe(false);
    expect(ctx.callerVerified).toBe(true);
  }
  for (const [query, present] of [
    ["local", "Shared local"],
    ["company", "Shared company"],
    ["emergency", "Shared emergency"],
  ]) {
    const result = await tools.run("search_documents", { query });
    expect(result.isError).toBe(false);
    expect(result.output).toContain(present);
    expect(result.output).not.toContain("Private");
  }
  const other = await tools.run("search_documents", { query: "organization property" });
  expect(other.output).not.toContain("Other property");
  expect(other.output).not.toContain("Other organization");
  const lease = await tools.run("search_documents", { query: "lease" });
  if (channel === "voice" || verified) expect(lease.output).toContain("Shared lease");
  else expect(lease.output).not.toContain("Shared lease");
});
