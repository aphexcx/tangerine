import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { buildTools } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import {
  externalIds,
  pmsConnections,
  pmsCredentials,
  properties,
  residents,
  units,
} from "../../src/db/schema.js";
import { BuildiumConnector } from "../../src/integrations/pms/connectors/buildium/connector.js";
import { RentvineConnector } from "../../src/integrations/pms/connectors/rentvine/connector.js";
import { parseCredentialKeys, sealCredential } from "../../src/integrations/pms/credentials.js";
import { verifyLiveResident } from "../../src/integrations/pms/live-identity.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const log = pino({ level: "silent" });
const keyring = parseCredentialKeys(`test:${randomBytes(32).toString("base64")}`);
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

async function setup() {
  const { orgId, propertyId } = await seedOrg(db);
  const [property] = await db.select().from(properties).where(eq(properties.id, propertyId));
  const [unit] = await db.insert(units).values({ propertyId, label: "4B" }).returning();
  if (!property || !unit) throw new Error("missing fixture");
  const [resident] = await db
    .insert(residents)
    .values({ orgId, unitId: unit.id, name: "Avery Quinn" })
    .returning();
  const [connection] = await db
    .insert(pmsConnections)
    .values({
      orgId,
      kind: "rentvine",
      accountRef: "acme",
      status: "active",
      lastSyncedAt: new Date(Date.now() - 10_000),
    })
    .returning();
  if (!resident || !connection) throw new Error("missing fixture");
  await db.insert(pmsCredentials).values({
    orgId,
    connectionId: connection.id,
    ...sealCredential(
      keyring,
      { orgId, connectionId: connection.id },
      { accessKey: "synthetic", secret: "synthetic" },
    ),
    hint: "etic",
  });
  await db.insert(externalIds).values([
    {
      orgId,
      connectionId: connection.id,
      entity: "unit",
      localId: unit.id,
      externalId: "96",
      contentHash: "x",
    },
    {
      orgId,
      connectionId: connection.id,
      entity: "resident",
      localId: resident.id,
      externalId: "2213:338",
      contentHash: "x",
    },
  ]);
  const call = await new CallStore(db).createRetellInbound({
    orgId,
    propertyId,
    providerCallId: "synthetic",
    fromNumber: "+15550002000",
    toNumber: "+15550001000",
    startedAt: new Date(),
  });
  if (!call) throw new Error("missing call");
  let available = true;
  const fetchImpl: typeof fetch = async (input) => {
    if (!available) return new Response(null, { status: 503 });
    const path = new URL(String(input)).pathname;
    return Response.json(
      path.endsWith("/tenants/338")
        ? {
            contact: { contactID: "338", firstName: "Avery", name: "Avery Quinn" },
            leases: [
              {
                lease: {
                  leaseID: "2213",
                  unitID: "96",
                  primaryLeaseStatusID: "2",
                  startDate: "2020-01-01",
                  endDate: null,
                },
              },
            ],
          }
        : [
            {
              leaseTenant: {
                contactID: "338",
                isCosigner: false,
                isActive: true,
                moveInDate: "2020-01-01",
                moveOutDate: null,
              },
              contact: { contactID: "338", name: "Avery Quinn", email: null, phone: null },
            },
          ],
    );
  };
  const connector = new RentvineConnector({ minIntervalMs: 0 });
  const registry = new Map([["rentvine", connector]]);
  const store = new CallStore(db, undefined, (input) =>
    verifyLiveResident({ db, keyring, registry, log, fetchImpl }, input),
  );
  const ctx: CallContext = {
    callId: call.id,
    identityEpoch: call.identityEpoch ?? undefined,
    orgId,
    property,
    resident: null,
    unit: null,
    openWorkOrders: [],
    recognition: { tier: "anonymous", reason: "disabled" },
    channel: "voice",
    profile: profileFor("voice"),
    callerVerified: false,
    priorTurns: [],
    fromNumber: call.fromNumber,
    startedAt: call.startedAt,
  };
  return {
    orgId,
    unit,
    resident,
    connection,
    call,
    store,
    ctx,
    tools: buildTools({ db, callStore: store, ctx, log }),
    outage: () => {
      available = false;
    },
  };
}

describe("Buildium live authorization", () => {
  it("uses the generic authorization contract and fails closed on changed membership", async () => {
    const f = await setup();
    await db
      .update(pmsConnections)
      .set({ kind: "buildium", accountRef: "sandbox" })
      .where(eq(pmsConnections.id, f.connection.id));
    await db
      .update(pmsCredentials)
      .set(
        sealCredential(
          keyring,
          { orgId: f.orgId, connectionId: f.connection.id },
          { clientId: "synthetic", clientSecret: "synthetic", experimental: true },
        ),
      )
      .where(eq(pmsCredentials.connectionId, f.connection.id));
    await db.update(externalIds).set({ externalId: "2" }).where(eq(externalIds.localId, f.unit.id));
    await db
      .update(externalIds)
      .set({ externalId: "4" })
      .where(eq(externalIds.localId, f.resident.id));
    let member = true;
    const fetchImpl: typeof fetch = async (input) =>
      Response.json(
        new URL(String(input)).pathname.endsWith("/tenants/4")
          ? {
              Id: 4,
              FirstName: "Avery",
              LastName: "Quinn",
              Leases: [
                { Id: 3, LeaseStatus: "Active", LeaseFromDate: "2020-01-01", LeaseToDate: null },
              ],
            }
          : {
              Id: 3,
              UnitId: 2,
              LeaseStatus: "Active",
              LeaseFromDate: "2020-01-01",
              LeaseToDate: null,
              CurrentTenants: member ? [{ Id: 4 }] : [],
            },
      );
    const registry = new Map([["buildium", new BuildiumConnector({ minIntervalMs: 0 })]]);
    const input = { orgId: f.orgId, residentId: f.resident.id, unitId: f.unit.id };
    await expect(
      verifyLiveResident({ db, keyring, registry, log, fetchImpl }, input),
    ).resolves.toBe(true);
    await db
      .update(pmsCredentials)
      .set(
        sealCredential(
          keyring,
          { orgId: f.orgId, connectionId: f.connection.id },
          { clientId: "synthetic", clientSecret: "synthetic" },
        ),
      )
      .where(eq(pmsCredentials.connectionId, f.connection.id));
    let requested = false;
    await expect(
      verifyLiveResident(
        {
          db,
          keyring,
          registry,
          log,
          fetchImpl: async () => {
            requested = true;
            throw new Error("unexpected request");
          },
        },
        input,
      ),
    ).resolves.toBe(false);
    expect(requested).toBe(false);
    await db
      .update(pmsCredentials)
      .set(
        sealCredential(
          keyring,
          { orgId: f.orgId, connectionId: f.connection.id },
          { clientId: "synthetic", clientSecret: "synthetic", experimental: true },
        ),
      )
      .where(eq(pmsCredentials.connectionId, f.connection.id));
    member = false;
    await expect(
      verifyLiveResident({ db, keyring, registry, log, fetchImpl }, input),
    ).resolves.toBe(false);
  });
});

describe("Rentvine live authorization", () => {
  it("checks a candidate and fails closed after an outage", async () => {
    const f = await setup();
    expect(
      (await f.tools.run("lookup_resident", { name: "Avery Quinn", unit_label: "4B" })).output,
    ).toContain("Caller confirmed");
    expect(f.ctx.callerVerified).toBe(true);
    f.outage();
    expect((await f.tools.run("get_open_work_orders", {})).isError).toBe(true);
    expect(f.ctx.callerVerified).toBe(false);
  });
  it("rejects a restored authorization after a sync generation changes", async () => {
    const f = await setup();
    await f.tools.run("lookup_resident", { name: "Avery Quinn", unit_label: "4B" });
    const saved = await f.store.findById(f.call.id);
    expect(saved?.pmsIdentityStamp).toBeTruthy();
    await db
      .update(pmsConnections)
      .set({ identityGeneration: 1 })
      .where(eq(pmsConnections.id, f.connection.id));
    expect(
      await f.store.authorizeIdentity(
        f.orgId,
        f.resident.id,
        f.unit.id,
        undefined,
        saved?.pmsIdentityStamp ?? null,
      ),
    ).toBe(false);
  });
  it("fails closed if a sync completes while a point lookup runs", async () => {
    const f = await setup();
    const racing = new CallStore(db, undefined, async () => {
      await db
        .update(pmsConnections)
        .set({ identityGeneration: 1 })
        .where(eq(pmsConnections.id, f.connection.id));
      return true;
    });
    const result = await buildTools({ db, callStore: racing, ctx: f.ctx, log }).run(
      "lookup_resident",
      { name: "Avery Quinn", unit_label: "4B" },
    );
    expect(result.output).toContain("No single resident matched");
    expect(f.ctx.callerVerified).toBe(false);
  });
});
