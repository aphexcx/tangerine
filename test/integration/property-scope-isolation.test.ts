import { randomUUID } from "node:crypto";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import {
  idempotencyKeys,
  notificationContacts,
  notificationDeliveries,
  officeMessages,
  properties,
  residentImportRows,
  tours,
  units,
} from "../../src/db/schema.js";
import { createMetrics } from "../../src/metrics.js";
import { enforceScopedReplay } from "../../src/operations/property-scope.js";
import { OPERATIONS, operationById } from "../../src/operations/registry.js";
import { requestHash, runOperation } from "../../src/operations/run.js";
import type { Actor, OperationContext } from "../../src/operations/types.js";
import { createApiKey } from "../../src/storage/api-keys.js";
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
const UNTRACKED_TABLES = new Set(["audit_log", "idempotency_keys"]);

const day = [{ open: "09:00", close: "17:00" }];
const hours = {
  monday: day,
  tuesday: day,
  wednesday: day,
  thursday: day,
  friday: day,
  saturday: day,
  sunday: day,
  closures: [],
};
const tourSettings = {
  enabled: true,
  hours,
  lengthMinutes: 30,
  gapMinutes: 0,
  noticeMinutes: 60,
  horizonDays: 30,
  capacity: 1,
  guides: [],
  meetingInstructions: null,
  feedIncludePhone: false,
};
const listing = {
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
const facts = {
  freshnessDays: 7,
  officeHours: hours,
  petPolicy: null,
  parking: null,
  utilitiesIncluded: [],
  applicationFee: 40,
  applicationLink: null,
  fees: [],
  amenities: [],
  tours: null,
  leasingContact: null,
};

async function run(actor: Actor, id: string, input: unknown) {
  const op = operationById(id);
  if (!op) throw new Error(`${id} is not registered`);
  return runOperation(op, input, {
    db,
    config,
    log,
    services,
    actor,
    idempotencyKey: op.notIdempotent ? undefined : randomUUID(),
  });
}

async function created(actor: Actor, id: string, input: unknown): Promise<string> {
  const { body } = await run(actor, id, input);
  const value = (body as { id?: unknown }).id;
  if (typeof value !== "string") throw new Error(`${id} returned no id`);
  return value;
}

function dateAfter(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

async function seedProperty(
  owner: Actor,
  propertyId: string,
  marker: string,
  phone: string,
  feed: boolean,
) {
  const listingId = await created(owner, "listing.create", {
    propertyId,
    ...listing,
    label: marker,
  });
  await run(owner, "property-facts.put", { propertyId, ...facts, amenities: [marker] });
  await run(owner, "tour.settings-put", { propertyId, ...tourSettings, guides: [marker] });
  if (feed) await run(owner, "tour.feed-create", { propertyId });
  await run(owner, "notification-settings.put", {
    propertyId,
    digestEnabled: true,
    digestHour: 9,
    skipEmpty: false,
  });
  const leadId = await created(owner, "lead.create", { propertyId, name: marker, phone });
  await run(owner, "lead.add-note", { id: leadId, body: marker });
  const documentId = await created(owner, "document.create", {
    propertyId,
    title: marker,
    content: `${marker} policy text`,
  });
  const startAt = new Date("2030-01-02T14:00:00Z");
  const [tour] = await db
    .insert(tours)
    .values({
      orgId: owner.orgId,
      propertyId,
      leadId,
      startAt,
      endAt: new Date(startAt.getTime() + 1_800_000),
      timezone: "America/New_York",
      status: "booked",
      createdBy: "staff",
      notes: marker,
    })
    .returning();
  const [contact] = await db
    .insert(notificationContacts)
    .values({ orgId: owner.orgId, propertyId, name: marker, email: "ops@example.com", kinds: [] })
    .returning();
  if (!tour || !contact) throw new Error("seed failed");
  const [delivery] = await db
    .insert(notificationDeliveries)
    .values({
      orgId: owner.orgId,
      propertyId,
      sourceKey: `seed:${marker}`,
      contactId: contact.id,
      propertyName: marker,
      recipient: "ops@example.com",
      kind: "new_lead",
      subject: marker,
      text: marker,
      html: marker,
    })
    .returning();
  const [message] = await db
    .insert(officeMessages)
    .values({
      orgId: owner.orgId,
      propertyId,
      idempotencyKey: randomUUID(),
      lineId: "line",
      lineRevision: 1,
      workflowId: "workflow",
      kind: "general",
      details: [],
      body: marker,
      identityStatus: "unverified",
    })
    .returning();
  if (!delivery || !message) throw new Error("seed failed");
  const importId = randomUUID();
  await db.insert(residentImportRows).values({
    orgId: owner.orgId,
    importId,
    propertyId,
    rowKey: marker,
    requestHash: marker,
    status: "failed",
    error: marker,
  });
  const { body: offered } = await run(owner, "tour.slots", {
    propertyId,
    from: dateAfter(1),
    through: dateAfter(3),
  });
  const slotStart = (offered as { slots: Array<{ start: string }> }).slots[0]?.start;
  if (!slotStart) throw new Error("no tour slot offered");
  return {
    propertyId,
    slotStart,
    listingId,
    leadId,
    documentId,
    tourId: tour.id,
    contactId: contact.id,
    deliveryId: delivery.id,
    messageId: message.id,
    importId,
  };
}

type Seeded = Awaited<ReturnType<typeof seedProperty>>;

const INPUTS: Record<string, (target: Seeded, own: Seeded) => unknown> = {
  "property.list": () => ({}),
  "listing.list": (o) => ({ propertyId: o.propertyId }),
  "listing.get": (o) => ({ propertyId: o.propertyId, listingId: o.listingId }),
  "listing.create": (o) => ({ propertyId: o.propertyId, ...listing }),
  "listing.update": (o) => ({ propertyId: o.propertyId, listingId: o.listingId, ...listing }),
  "listing.delete": (o) => ({ propertyId: o.propertyId, listingId: o.listingId }),
  "listing.replace-all": (o) => ({ propertyId: o.propertyId, items: [] }),
  "property-facts.get": (o) => ({ propertyId: o.propertyId }),
  "property-facts.put": (o) => ({ propertyId: o.propertyId, ...facts }),
  "tour.calendar-get": (o) => ({ propertyId: o.propertyId }),
  "tour.settings-get": (o) => ({ propertyId: o.propertyId }),
  "tour.settings-put": (o) => ({ propertyId: o.propertyId, ...tourSettings }),
  "tour.slots": (o) => ({ propertyId: o.propertyId, from: dateAfter(1), through: dateAfter(3) }),
  "tour.list": () => ({}),
  "tour.get": (o) => ({ id: o.tourId }),
  "tour.create": (o) => ({ propertyId: o.propertyId, leadId: o.leadId, startAt: o.slotStart }),
  "tour.update": (o) => ({ id: o.tourId, status: "cancelled" }),
  "tour.cancel": (o) => ({ id: o.tourId }),
  "tour.feed-create": (o) => ({ propertyId: o.propertyId }),
  "tour.feed-rotate": (o) => ({ propertyId: o.propertyId }),
  "tour.feed-revoke": (o) => ({ propertyId: o.propertyId }),
  "resident-import.get": (o) => ({ importId: o.importId }),
  "document.collections": (o) => ({ propertyId: o.propertyId }),
  "document.visibility": (o) => ({ id: o.documentId, isPublic: true }),
  "document.create": (o) => ({ propertyId: o.propertyId, title: "New", content: "New" }),
  "document.list": () => ({}),
  "document.search": () => ({ query: "policy" }),
  "document.get": (o) => ({ id: o.documentId }),
  "document.update": (o, own) => ({
    id: o.documentId,
    propertyId: own.propertyId,
    title: "Changed",
    content: "Changed",
  }),
  "document.delete": (o) => ({ id: o.documentId }),
  "office-message.get": (o) => ({ id: o.messageId }),
  "notification-contact.list": () => ({}),
  "notification-contact.create": (o) => ({
    name: "New",
    email: "new@example.com",
    kinds: [],
    digest: true,
    propertyId: o.propertyId,
  }),
  "notification-contact.update": (o) => ({ id: o.contactId, name: "Changed" }),
  "notification-contact.delete": (o) => ({ id: o.contactId }),
  "notification-contact.test": (o) => ({ id: o.contactId, propertyId: o.propertyId }),
  "notification-settings.get": (o) => ({ propertyId: o.propertyId }),
  "notification-settings.put": (o) => ({
    propertyId: o.propertyId,
    digestEnabled: false,
    digestHour: 3,
    skipEmpty: true,
  }),
  "notification-delivery.list": (o) => ({
    propertyId: o.propertyId,
    from: "2020-01-01T00:00:00.000Z",
    to: "2100-01-01T00:00:00.000Z",
  }),
  "lead.list": () => ({}),
  "lead.get": (o) => ({ id: o.leadId }),
  "lead.create": (o) => ({ propertyId: o.propertyId, name: "New", phone: "+15550001234" }),
  "lead.update": (o) => ({ id: o.leadId, name: "Changed" }),
  "lead.add-note": (o) => ({ id: o.leadId, body: "Changed" }),
  "lead.delete": (o) => ({ id: o.leadId }),
};

function snapshot(): Map<string, string> {
  const tables = sqlite
    .prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'")
    .all() as Array<{ name: string }>;
  return new Map(
    tables
      .map(({ name }) => name)
      .filter((name) => !UNTRACKED_TABLES.has(name) && !name.startsWith("__"))
      .map((name) => [
        name,
        JSON.stringify(
          sqlite
            .prepare(`select * from "${name}"`)
            .all()
            .map((row) => JSON.stringify({ ...(row as object), last_used_at: undefined }))
            .sort(),
        ),
      ]),
  );
}

function changedTables(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...after.keys()].filter((name) => before.get(name) !== after.get(name));
}

describe("property-scoped keys on handler-filtered operations", () => {
  it("names an outside-property input for every handler-filtered operation", () => {
    const handlerFiltered = OPERATIONS.filter((op) => op.propertyScope === "handler")
      .map((op) => op.id)
      .sort();
    expect(Object.keys(INPUTS).sort()).toEqual(handlerFiltered);
  });

  it("refuses local-only operations and hands the control plane only bridged operations", () => {
    expect(
      OPERATIONS.filter((op) => op.localOnly && op.propertyScope !== "refused").map((op) => op.id),
    ).toEqual([]);
    expect(
      OPERATIONS.filter(
        (op) => op.propertyScope === "control-plane" && op.bridge === undefined,
      ).map((op) => op.id),
    ).toEqual([]);
  });

  it.each(Object.keys(INPUTS))(
    "%s returns and changes nothing outside the key's properties, and serves its own",
    async (id) => {
      const org = await seedOrg(db);
      const [outsideProperty] = await db
        .insert(properties)
        .values({ orgId: org.orgId, name: "Outside", address: "1 Outside Rd" })
        .returning();
      if (!outsideProperty) throw new Error("missing property");
      const owner: Actor = {
        surface: "http",
        orgId: org.orgId,
        keyId: null,
        scopes: ["read", "write", "admin"],
        propertyIds: null,
      };
      const feed = id !== "tour.feed-create";
      const marker = `outside-${randomUUID()}`;
      const inside = await seedProperty(
        owner,
        org.propertyId,
        `inside-${randomUUID()}`,
        "+15550002001",
        feed,
      );
      const outside = await seedProperty(owner, outsideProperty.id, marker, "+15550002002", feed);
      const { row: key } = await createApiKey(db, org.orgId, "scoped", {
        scopes: ["read", "write", "admin"],
        propertyIds: [org.propertyId],
      });
      const scoped: Actor = { ...owner, keyId: key.id, propertyIds: [org.propertyId] };
      const input = INPUTS[id];
      if (!input) throw new Error(`no input for ${id}`);

      const before = snapshot();
      let outcome: string;
      try {
        const { status, body } = await run(scoped, id, input(outside, inside));
        const text = JSON.stringify(body ?? null);
        const { slotStart: _, ...outsideRecords } = outside;
        const leaked = [marker, ...Object.values(outsideRecords)].filter((value) =>
          text.includes(value),
        );
        outcome = leaked.length ? `${status} leaked ${leaked.join(", ")}` : "served";
      } catch (error) {
        const status = (error as { status?: number }).status;
        outcome = status === 403 || status === 404 ? "refused" : `error ${String(error)}`;
      }
      const changed = changedTables(before, snapshot());
      expect(changed.length ? `${outcome} and changed ${changed.join(", ")}` : outcome).toMatch(
        /^(served|refused)$/,
      );

      const own = await run(scoped, id, input(inside, inside));
      expect(own.status).toBeGreaterThanOrEqual(200);
      expect(own.status).toBeLessThan(300);
    },
  );
});

async function unitOf(propertyId: string) {
  const [unit] = await db
    .insert(units)
    .values({ propertyId, label: `U-${randomUUID().slice(0, 6)}` })
    .returning();
  if (!unit) throw new Error("missing unit");
  return unit;
}

async function runKeyed(actor: Actor, id: string, input: unknown, idempotencyKey: string) {
  const op = operationById(id);
  if (!op) throw new Error(`${id} is not registered`);
  return runOperation(op, input, { db, config, log, services, actor, idempotencyKey });
}

async function outcome(call: Promise<{ status: number; body: unknown }>) {
  try {
    const { status, body } = await call;
    return { status, body };
  } catch (error) {
    const { status, code } = error as { status?: number; code?: string };
    return { status: status ?? 0, code: code ?? String(error) };
  }
}

async function scopedWorld() {
  const org = await seedOrg(db);
  const [outsideProperty] = await db
    .insert(properties)
    .values({ orgId: org.orgId, name: "Outside", address: "1 Outside Rd" })
    .returning();
  if (!outsideProperty) throw new Error("missing property");
  const owner: Actor = {
    surface: "http",
    orgId: org.orgId,
    keyId: null,
    scopes: ["read", "write", "admin"],
    propertyIds: null,
  };
  const inside = await seedProperty(
    owner,
    org.propertyId,
    `inside-${randomUUID()}`,
    "+15550002001",
    true,
  );
  const outside = await seedProperty(
    owner,
    outsideProperty.id,
    `outside-${randomUUID()}`,
    "+15550002002",
    true,
  );
  const scopedActor = async (name: string): Promise<Actor> => {
    const { row } = await createApiKey(db, org.orgId, name, {
      scopes: ["read", "write", "admin"],
      propertyIds: [org.propertyId],
    });
    return { ...owner, keyId: row.id, propertyIds: [org.propertyId] };
  };
  return { org, owner, inside, outside, scoped: await scopedActor("scoped"), scopedActor };
}

const FAIL_CLOSED_REPLAYS = ["document.delete", "lead.delete", "notification-contact.delete"];
const replayable = Object.keys(INPUTS).filter((id) => {
  const op = operationById(id);
  return op?.idempotent && !op.externalIdempotency;
});

describe("property-scoped replay of idempotent writes", () => {
  it.each(replayable)("%s replays to the key that made it, or fails closed", async (id) => {
    const { inside, scoped } = await scopedWorld();
    const input = INPUTS[id]?.(inside, inside);
    const key = randomUUID();
    const first = await runKeyed(scoped, id, input, key);
    const second = await outcome(runKeyed(scoped, id, input, key));
    if (FAIL_CLOSED_REPLAYS.includes(id)) {
      expect(second).toEqual({ status: 403, code: "forbidden" });
    } else {
      expect(second).toEqual({ status: first.status, body: first.body });
    }
  });

  it("never hands a scoped key a response stored for an org-wide key or another scoped key", async () => {
    const { inside, owner, scoped, scopedActor } = await scopedWorld();
    const other = await scopedActor("other");
    for (const id of ["listing.create", "property-facts.put", "unit.update"]) {
      const input =
        id === "unit.update"
          ? { id: inside.propertyId, unitId: (await unitOf(inside.propertyId)).id, label: "9Z" }
          : INPUTS[id]?.(inside, inside);
      for (const author of [owner, other]) {
        const key = randomUUID();
        await runKeyed(author, id, input, key);
        expect(await outcome(runKeyed(scoped, id, input, key))).toEqual({
          status: 409,
          code: "idempotency_scope_unavailable",
        });
      }
    }
  });

  it("binds the key to the path: the same body on another property is a different request", async () => {
    const { inside, outside, owner } = await scopedWorld();
    const key = randomUUID();
    await runKeyed(
      owner,
      "property-facts.put",
      INPUTS["property-facts.put"]?.(inside, inside),
      key,
    );
    expect(
      await outcome(
        runKeyed(owner, "property-facts.put", INPUTS["property-facts.put"]?.(outside, inside), key),
      ),
    ).toEqual({ status: 422, code: "idempotency_key_reused" });
  });

  it("refuses a reused key with a different body on a newly idempotent write", async () => {
    const { inside, scoped } = await scopedWorld();
    const key = randomUUID();
    await runKeyed(scoped, "listing.create", INPUTS["listing.create"]?.(inside, inside), key);
    expect(
      await outcome(
        runKeyed(
          scoped,
          "listing.create",
          { ...(INPUTS["listing.create"]?.(inside, inside) as object), label: "Changed" },
          key,
        ),
      ),
    ).toEqual({ status: 422, code: "idempotency_key_reused" });
  });

  it("replays a unit update to its scoped key and refuses a scoped triage replay", async () => {
    const { inside, owner, scoped } = await scopedWorld();
    const unit = await unitOf(inside.propertyId);
    const key = randomUUID();
    const input = { id: inside.propertyId, unitId: unit.id, label: "7Q" };
    const first = await runKeyed(scoped, "unit.update", input, key);
    expect(await outcome(runKeyed(scoped, "unit.update", input, key))).toEqual({
      status: first.status,
      body: first.body,
    });
    const triage = { propertyId: inside.propertyId, text: "The kitchen sink drips" };
    const triageKey = randomUUID();
    await db.insert(idempotencyKeys).values({
      orgId: scoped.orgId,
      key: triageKey,
      operationId: "triage.create",
      keyId: scoped.keyId,
      requestHash: "stored",
      statusCode: 200,
      response: "{}",
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await outcome(runKeyed(scoped, "triage.create", triage, triageKey))).toEqual({
      status: 409,
      code: "idempotency_scope_unavailable",
    });
    const triageOp = operationById("triage.create");
    if (!triageOp) throw new Error("triage.create is not registered");
    const replayableKey = randomUUID();
    await db.insert(idempotencyKeys).values({
      orgId: scoped.orgId,
      key: replayableKey,
      operationId: "triage.create",
      keyId: scoped.keyId,
      requestHash: requestHash(triageOp, triage),
      statusCode: 200,
      response: JSON.stringify({ stored: true }),
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await outcome(runKeyed(owner, "triage.create", triage, replayableKey))).toEqual({
      status: 200,
      body: { stored: true },
    });
    expect(await outcome(runKeyed(scoped, "triage.create", triage, replayableKey))).toEqual({
      status: 409,
      code: "idempotency_scope_unavailable",
    });
  });

  it("fails closed for every scoped idempotent write given no evidence or another property's", async () => {
    const { outside, scoped } = await scopedWorld();
    const ctx = { db, actor: scoped } as unknown as OperationContext;
    const reachable = OPERATIONS.filter((op) => op.idempotent && op.propertyScope !== "refused");
    expect(reachable.length).toBeGreaterThan(20);
    const { slotStart: _, propertyId, ...records } = outside;
    const leaks: string[] = [];
    for (const op of reachable) {
      const evidence = [
        { input: {}, body: {} },
        { input: {}, body: null },
        ...Object.values(records).map((recordId) => ({
          input: { id: recordId, propertyId },
          body: {
            id: recordId,
            propertyId,
            leadId: outside.leadId,
            deliveryId: outside.deliveryId,
            workOrderId: recordId,
          },
        })),
      ];
      for (const { input, body } of evidence) {
        const result = await outcome(
          enforceScopedReplay(ctx, op.id, input, body).then(() => ({ status: 200, body: null })),
        );
        if (result.status !== 403) leaks.push(`${op.id} ${JSON.stringify(body)}`);
      }
    }
    expect(leaks).toEqual([]);
  });
});
