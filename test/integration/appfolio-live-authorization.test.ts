import { randomBytes } from "node:crypto";
import pino from "pino";
import { afterAll, beforeEach, expect, it } from "vitest";
import {
  externalIds,
  pmsConnections,
  pmsCredentials,
  residents,
  units,
} from "../../src/db/schema.js";
import { AppFolioConnector } from "../../src/integrations/pms/connectors/appfolio/connector.js";
import { parseCredentialKeys, sealCredential } from "../../src/integrations/pms/credentials.js";
import { verifyLiveResident } from "../../src/integrations/pms/live-identity.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

it("authorizes only a live current AppFolio tenant in the mapped unit", async () => {
  const { orgId, propertyId } = await seedOrg(db);
  const [unit] = await db.insert(units).values({ propertyId, label: "4B" }).returning();
  if (!unit) throw new Error("unit missing");
  const [resident] = await db
    .insert(residents)
    .values({ orgId, unitId: unit.id, name: "Avery Quinn" })
    .returning();
  const [connection] = await db
    .insert(pmsConnections)
    .values({
      orgId,
      kind: "appfolio",
      accountRef: "dev-123",
      status: "active",
      lastSyncedAt: new Date(),
    })
    .returning();
  if (!resident || !connection) throw new Error("fixture missing");
  const keyring = parseCredentialKeys(`k1:${randomBytes(32).toString("base64")}`);
  await db.insert(pmsCredentials).values({
    orgId,
    connectionId: connection.id,
    ...sealCredential(
      keyring,
      { orgId, connectionId: connection.id },
      { clientId: "synthetic", clientSecret: "synthetic", grant: "plus", experimental: true },
    ),
    hint: "test",
  });
  await db.insert(externalIds).values([
    {
      orgId,
      connectionId: connection.id,
      entity: "resident",
      localId: resident.id,
      externalId: "tenant1",
      contentHash: "x",
    },
    {
      orgId,
      connectionId: connection.id,
      entity: "unit",
      localId: unit.id,
      externalId: "unit1",
      contentHash: "x",
    },
  ]);
  let status = "Current";
  const fetchImpl: typeof fetch = async () =>
    Response.json({
      data: [
        {
          Id: "tenant1",
          OccupancyId: "occupancy1",
          UnitId: "unit1",
          FirstName: "Avery",
          MiddleName: null,
          LastName: "Quinn",
          TenantType: "Financially Responsible",
          Status: status,
          MoveInOn: "2020-01-01",
          MoveOutOn: null,
          HiddenAt: null,
        },
      ],
      next_page_path: null,
    });
  const deps = {
    db,
    keyring,
    registry: new Map([["appfolio", new AppFolioConnector()]]),
    log: pino({ level: "silent" }),
    fetchImpl,
  };
  const input = { orgId, residentId: resident.id, unitId: unit.id };
  expect(await verifyLiveResident(deps, input)).toBe(true);
  status = "Past";
  expect(await verifyLiveResident(deps, input)).toBe(false);
});
