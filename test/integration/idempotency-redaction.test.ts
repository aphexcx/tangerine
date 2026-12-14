import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import {
  idempotencyKeys,
  leads,
  properties,
  residents,
  tours,
  units,
} from "../../src/db/schema.js";
import { createMetrics } from "../../src/metrics.js";
import { operationById } from "../../src/operations/registry.js";
import { runOperation } from "../../src/operations/run.js";
import type { Actor } from "../../src/operations/types.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const config = loadConfig({
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://localhost:3000",
  TANGERINE_DB_PATH: TEST_DATABASE_PATH,
  ANTHROPIC_API_KEY: "test",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test",
});
const log = pino({ level: "silent" });
const services = { triage: { run: vi.fn() }, metrics: createMetrics(), pmsRegistry: new Map() };

function run(actor: Actor, id: string, input: unknown, idempotencyKey = randomUUID()) {
  const op = operationById(id);
  if (!op) throw new Error(`${id} is not registered`);
  return runOperation(op, input, { db, config, log, services, actor, idempotencyKey });
}

async function stored(key: string) {
  const [row] = await db.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, key));
  return row ? { response: row.response, requestHash: row.requestHash } : null;
}

async function world() {
  const org = await seedOrg(db);
  const owner: Actor = {
    surface: "http",
    orgId: org.orgId,
    keyId: null,
    scopes: ["read", "write", "admin"],
    propertyIds: null,
  };
  return { org, owner };
}

async function bookedTour(orgId: string, propertyId: string, leadId: string, day: number) {
  const startAt = new Date(Date.UTC(2030, 0, day, 14));
  const [tour] = await db
    .insert(tours)
    .values({
      orgId,
      propertyId,
      leadId,
      startAt,
      endAt: new Date(startAt.getTime() + 1_800_000),
      timezone: "America/New_York",
      status: "booked",
      createdBy: "staff",
      notes: "Prefers a morning visit",
    })
    .returning();
  if (!tour) throw new Error("missing tour");
  return tour;
}

const day = [{ open: "09:00", close: "17:00" }];
const weekHours = {
  monday: day,
  tuesday: day,
  wednesday: day,
  thursday: day,
  friday: day,
  saturday: day,
  sunday: day,
  closures: [],
};
const listingInput = {
  label: "Studio",
  unitId: null,
  bedrooms: 0,
  bathrooms: 1,
  squareFeet: 500,
  rentMin: 1200,
  rentMax: 1300,
  deposit: 500,
  availableDate: null,
  availableCount: 1,
  leaseLengths: [12],
  special: null,
  status: "available",
  source: "manual",
};

async function propertyWrites(owner: Actor, propertyId: string, phone: string) {
  const keys: ReturnType<typeof randomUUID>[] = [];
  const keyed = async (id: string, input: unknown) => {
    const key = randomUUID();
    keys.push(key);
    return (await run(owner, id, input, key)).body as { id: string };
  };
  const unit = await keyed("unit.create", { id: propertyId, label: "1A" });
  await keyed("unit.update", { id: propertyId, unitId: unit.id, label: "1B" });
  const listing = await keyed("listing.create", { propertyId, ...listingInput });
  await keyed("listing.update", {
    propertyId,
    listingId: listing.id,
    ...listingInput,
    label: "Loft",
  });
  await keyed("listing.replace-all", { propertyId, items: [{ id: listing.id, ...listingInput }] });
  await keyed("property-facts.put", {
    propertyId,
    freshnessDays: 7,
    officeHours: weekHours,
    petPolicy: null,
    parking: null,
    utilitiesIncluded: [],
    applicationFee: 40,
    applicationLink: null,
    fees: [],
    amenities: [],
    tours: null,
    leasingContact: { name: "Rowan Leach", phone, email: "leasing@example.com" },
  });
  await keyed("tour.settings-put", {
    propertyId,
    enabled: true,
    hours: weekHours,
    lengthMinutes: 30,
    gapMinutes: 0,
    noticeMinutes: 60,
    horizonDays: 30,
    capacity: 1,
    guides: [],
    meetingInstructions: null,
    feedIncludePhone: false,
  });
  const document = await keyed("document.create", { propertyId, title: "Policy", content: "Text" });
  await keyed("document.update", { id: document.id, propertyId, title: "Policy", content: "New" });
  await keyed("document.visibility", { id: document.id, isPublic: true });
  const contact = await keyed("notification-contact.create", {
    name: "Rowan Leach",
    email: "rowan@example.com",
    kinds: [],
    digest: true,
    propertyId,
  });
  await keyed("notification-contact.update", { id: contact.id, name: "Rowan Q. Leach" });
  await keyed("notification-settings.put", {
    propertyId,
    digestEnabled: true,
    digestHour: 9,
    skipEmpty: false,
  });
  const lead = await keyed("lead.create", { propertyId, name: "Avery Quill", phone });
  await keyed("lead.update", { id: lead.id, name: "Avery Q. Quill" });
  await keyed("lead.add-note", { id: lead.id, body: "Asked about parking" });
  const order = await keyed("work-order.create", {
    propertyId,
    title: "Leak",
    description: "Sink",
  });
  await keyed("work-order.update", { id: order.id, description: "Sink and tub" });
  await keyed("work-order-note.create", { id: order.id, body: "Plumber booked" });
  const tour = await bookedTour(owner.orgId, propertyId, lead.id, 3);
  await keyed("tour.update", { id: tour.id, notes: "Bring the keys" });
  await keyed("tour.cancel", { id: tour.id });
  return keys;
}

describe("stored responses after a record is deleted", () => {
  it("follows a document that moved to another property", async () => {
    const { org, owner } = await world();
    const [elsewhere] = await db
      .insert(properties)
      .values({ orgId: org.orgId, name: "Elsewhere", address: "3 Far Rd" })
      .returning();
    if (!elsewhere) throw new Error("missing property");
    const keys = [randomUUID(), randomUUID()];
    const [create, move] = keys;
    const document = (
      await run(
        owner,
        "document.create",
        { propertyId: org.propertyId, title: "Policy", content: "Text" },
        create,
      )
    ).body as { id: string };
    await run(
      owner,
      "document.update",
      { id: document.id, propertyId: elsewhere.id, title: "Policy", content: "Text" },
      move,
    );

    await run(owner, "property.delete", { id: org.propertyId });
    for (const key of keys) expect((await stored(key))?.requestHash).not.toBe("redacted");
    await run(owner, "property.delete", { id: elsewhere.id });
    for (const key of keys)
      expect(await stored(key)).toEqual({ response: "null", requestHash: "redacted" });
  });

  it("redacts the stored replies of every record a property delete removes, and only those", async () => {
    const { org, owner } = await world();
    const [elsewhere] = await db
      .insert(properties)
      .values({ orgId: org.orgId, name: "Elsewhere", address: "3 Far Rd" })
      .returning();
    if (!elsewhere) throw new Error("missing property");
    const removed = await propertyWrites(owner, org.propertyId, "+15550004001");
    const kept = await propertyWrites(owner, elsewhere.id, "+15550004002");

    const prepared = vi.spyOn(sqlite, "prepare");
    try {
      await run(owner, "property.delete", { id: org.propertyId });
      const redactions = prepared.mock.calls.filter(([query]) =>
        /^update "idempotency_keys"/i.test(String(query)),
      );
      expect(redactions).toHaveLength(2);
    } finally {
      prepared.mockRestore();
    }

    for (const key of removed)
      expect(await stored(key)).toEqual({ response: "null", requestHash: "redacted" });
    for (const key of kept) expect((await stored(key))?.requestHash).not.toBe("redacted");
    const [unitKey] = removed;
    if (!unitKey) throw new Error("no keyed write");
    await expect(
      run(owner, "unit.create", { id: org.propertyId, label: "1A" }, unitKey),
    ).rejects.toMatchObject({ status: 422, code: "idempotency_key_reused" });
  });

  it("redacts every stored lead and tour response that names a deleted lead, and only those", async () => {
    const { org, owner } = await world();
    const lead = (
      await run(owner, "lead.create", {
        propertyId: org.propertyId,
        name: "Avery Quinn",
        phone: "+15550003001",
      })
    ).body as { id: string };
    const kept = (
      await run(owner, "lead.create", {
        propertyId: org.propertyId,
        name: "Blair Stone",
        phone: "+15550003002",
      })
    ).body as { id: string };
    const keys = {
      update: randomUUID(),
      note: randomUUID(),
      tourUpdate: randomUUID(),
      tourCancel: randomUUID(),
      kept: randomUUID(),
      keptTour: randomUUID(),
    };
    await run(owner, "lead.update", { id: lead.id, name: "Avery Q. Quinn" }, keys.update);
    await run(owner, "lead.add-note", { id: lead.id, body: "Asked about parking" }, keys.note);
    const moved = await bookedTour(org.orgId, org.propertyId, lead.id, 2);
    const cancelled = await bookedTour(org.orgId, org.propertyId, lead.id, 3);
    await run(owner, "tour.update", { id: moved.id, notes: "Bring the dog" }, keys.tourUpdate);
    await run(owner, "tour.cancel", { id: cancelled.id }, keys.tourCancel);
    await run(owner, "lead.update", { id: kept.id, name: "Blair R. Stone" }, keys.kept);
    const keptTour = await bookedTour(org.orgId, org.propertyId, kept.id, 4);
    await run(owner, "tour.update", { id: keptTour.id, notes: "Second visit" }, keys.keptTour);
    for (const key of Object.values(keys))
      expect((await stored(key))?.requestHash).not.toBe("redacted");

    await run(owner, "lead.delete", { id: lead.id });

    for (const key of [keys.update, keys.note, keys.tourUpdate, keys.tourCancel])
      expect(await stored(key)).toEqual({ response: "null", requestHash: "redacted" });
    expect(JSON.parse((await stored(keys.kept))?.response ?? "null")).toMatchObject({
      id: kept.id,
      name: "Blair R. Stone",
    });
    expect(JSON.parse((await stored(keys.keptTour))?.response ?? "null")).toMatchObject({
      id: keptTour.id,
      leadId: kept.id,
    });
    await expect(
      run(owner, "lead.update", { id: lead.id, name: "Avery Q. Quinn" }, keys.update),
    ).rejects.toMatchObject({ status: 422, code: "idempotency_key_reused" });
  });

  it("redacts a stored tour.create response once its lead is deleted", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2030-01-01T12:00:00Z") });
    try {
      const { org, owner } = await world();
      const hours = [{ open: "09:00", close: "17:00" }];
      await run(owner, "tour.settings-put", {
        propertyId: org.propertyId,
        enabled: true,
        hours: {
          monday: hours,
          tuesday: hours,
          wednesday: hours,
          thursday: hours,
          friday: hours,
          saturday: hours,
          sunday: hours,
          closures: [],
        },
        lengthMinutes: 30,
        gapMinutes: 0,
        noticeMinutes: 60,
        horizonDays: 30,
        capacity: 1,
        guides: [],
        meetingInstructions: "Meet at the office",
        feedIncludePhone: false,
      });
      const lead = (
        await run(owner, "lead.create", {
          propertyId: org.propertyId,
          name: "Gray Ellis",
          phone: "+15550003007",
        })
      ).body as { id: string };
      const createKey = randomUUID();
      const tour = (
        await run(
          owner,
          "tour.create",
          { propertyId: org.propertyId, leadId: lead.id, startAt: "2030-01-02T15:00:00.000Z" },
          createKey,
        )
      ).body as { id: string };
      expect(JSON.parse((await stored(createKey))?.response ?? "null")).toMatchObject({
        id: tour.id,
        leadId: lead.id,
      });

      await run(owner, "lead.delete", { id: lead.id });

      expect(await stored(createKey)).toEqual({ response: "null", requestHash: "redacted" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("redacts a deleted resident's stored create and update responses", async () => {
    const { owner } = await world();
    const createKey = randomUUID();
    const resident = (
      await run(owner, "resident.create", { name: "Casey Lane", phone: "+15550003003" }, createKey)
    ).body as { id: string };
    const updateKey = randomUUID();
    await run(owner, "resident.update", { id: resident.id, name: "Casey M. Lane" }, updateKey);
    const deleteKey = randomUUID();
    await run(owner, "resident.delete", { id: resident.id }, deleteKey);
    expect(await stored(createKey)).toEqual({ response: "null", requestHash: "redacted" });
    expect(await stored(updateKey)).toEqual({ response: "null", requestHash: "redacted" });
    expect(await stored(deleteKey)).toMatchObject({ response: "null" });
  });
  it("redacts the leads and tours a property deletion removes, and keeps residents it keeps", async () => {
    const { org, owner } = await world();
    const [other] = await db
      .insert(properties)
      .values({ orgId: org.orgId, name: "Other", address: "2 Other Rd" })
      .returning();
    if (!other) throw new Error("missing property");
    const [unit] = await db
      .insert(units)
      .values({ propertyId: org.propertyId, label: "4D" })
      .returning();
    if (!unit) throw new Error("missing unit");
    const seed = async (propertyId: string, name: string, phone: string, day: number) => {
      const leadKey = randomUUID();
      const lead = (await run(owner, "lead.create", { propertyId, name, phone }, leadKey)).body as {
        id: string;
      };
      const tour = await bookedTour(org.orgId, propertyId, lead.id, day);
      const tourKey = randomUUID();
      await run(owner, "tour.update", { id: tour.id, notes: `Notes for ${name}` }, tourKey);
      return { leadKey, tourKey };
    };
    const removed = await seed(org.propertyId, "Dana Reyes", "+15550003004", 4);
    const kept = await seed(other.id, "Emery Cole", "+15550003005", 5);
    const residentKey = randomUUID();
    const resident = (
      await run(
        owner,
        "resident.create",
        { name: "Finley Park", phone: "+15550003006", unitId: unit.id },
        residentKey,
      )
    ).body as { id: string };
    const residentBefore = await stored(residentKey);

    await run(owner, "property.delete", { id: org.propertyId });

    expect(await stored(removed.leadKey)).toEqual({ response: "null", requestHash: "redacted" });
    expect(await stored(removed.tourKey)).toEqual({ response: "null", requestHash: "redacted" });
    expect(JSON.parse((await stored(kept.leadKey))?.response ?? "null")).toMatchObject({
      name: "Emery Cole",
    });
    expect(JSON.parse((await stored(kept.tourKey))?.response ?? "null")).toMatchObject({
      notes: "Notes for Emery Cole",
    });
    expect(await stored(residentKey)).toEqual(residentBefore);
    const [survivor] = await db.select().from(residents).where(eq(residents.id, resident.id));
    expect(survivor).toMatchObject({ name: "Finley Park", unitId: null });
  });

  it("redacts a property's leads and tours with one statement per kind, however many there are", async () => {
    const { org, owner } = await world();
    const many = await db
      .insert(leads)
      .values(
        Array.from({ length: 300 }, (_, index) => ({
          orgId: org.orgId,
          propertyId: org.propertyId,
          name: `Lead ${index}`,
          phone: `+1555100${String(index).padStart(4, "0")}`,
        })),
      )
      .returning({ id: leads.id });
    const booked = [];
    for (const [index, lead] of many.entries())
      booked.push(await bookedTour(org.orgId, org.propertyId, lead.id, 1 + (index % 28)));
    const keys = [];
    for (const index of [0, 150, 299]) {
      const leadKey = randomUUID();
      await run(owner, "lead.update", { id: many[index]?.id, name: `Renamed ${index}` }, leadKey);
      const tourKey = randomUUID();
      await run(owner, "tour.update", { id: booked[index]?.id, notes: `Note ${index}` }, tourKey);
      keys.push(leadKey, tourKey);
    }
    const [elsewhere] = await db
      .insert(properties)
      .values({ orgId: org.orgId, name: "Elsewhere", address: "3 Far Rd" })
      .returning();
    if (!elsewhere) throw new Error("missing property");
    const [visitor] = await db
      .insert(leads)
      .values({
        orgId: org.orgId,
        propertyId: elsewhere.id,
        name: "Visitor",
        phone: "+15551009999",
      })
      .returning({ id: leads.id });
    if (!visitor) throw new Error("missing lead");
    const visit = await bookedTour(org.orgId, org.propertyId, visitor.id, 9);
    const visitKey = randomUUID();
    await run(owner, "tour.update", { id: visit.id, notes: "Visiting from elsewhere" }, visitKey);
    keys.push(visitKey);
    expect(await stored(visitKey)).toMatchObject({
      requestHash: expect.not.stringMatching(/^redacted$/),
    });
    expect(JSON.parse((await stored(visitKey))?.response ?? "null")).toMatchObject({
      id: visit.id,
      leadId: visitor.id,
      notes: "Visiting from elsewhere",
    });

    const prepared = vi.spyOn(sqlite, "prepare");
    try {
      await run(owner, "property.delete", { id: org.propertyId });
      const redactions = prepared.mock.calls.filter(([query]) =>
        /^update "idempotency_keys"/i.test(String(query)),
      );
      expect(redactions).toHaveLength(2);
    } finally {
      prepared.mockRestore();
    }
    for (const key of keys)
      expect(await stored(key)).toEqual({ response: "null", requestHash: "redacted" });
  });
});
