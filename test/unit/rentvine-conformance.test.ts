import {
  RentvineConnector,
  type RentvineCredential,
} from "../../src/integrations/pms/connectors/rentvine/connector.js";
import type { MirroredEntity } from "../../src/integrations/pms/types.js";
import { describeConnectorConformance } from "../conformance/pms-connector.js";
import { FakeRentvine, seedFromWorld, serveFakeRentvine } from "../fakes/rentvine.js";

const credential: RentvineCredential = {
  accessKey: "rvkey-conformance-7f3a",
  secret: "rvsecret-conformance-91bd",
};

const LISTS: Record<MirroredEntity, string> = {
  property: "/properties/export",
  unit: "/properties/units/export",
  resident: "/leases/export",
  work_order: "/maintenance/work-orders",
};

const OPEN_STATUS = "1";
const COMPLETED_STATUS = 2;

describeConnectorConformance<RentvineCredential>({
  name: "rentvine",
  secrets: ({ accessKey, secret }) => [
    accessKey,
    secret,
    Buffer.from(`${accessKey}:${secret}`).toString("base64"),
  ],
  async start(world, opts) {
    const fake = new FakeRentvine({ world: seedFromWorld(world), credential });
    const served = await serveFakeRentvine(fake);
    const connector = new RentvineConnector({
      baseUrl: () => served.baseUrl,
      minIntervalMs: 0,
      timeoutMs: opts.timeoutMs,
      ...(opts.pageSize ? { pageSize: opts.pageSize } : {}),
    });
    const leaseTenant = (externalId: string) => {
      const [leaseID, contactID] = externalId.split(":").map(Number);
      const lease = fake.world.leases.find((l) => l.leaseID === leaseID);
      const tenant = lease?.tenants.find((t) => t.contactID === contactID);
      const contact = fake.world.contacts.find((c) => c.contactID === contactID);
      if (!lease || !tenant || !contact) throw new Error(`no lease membership ${externalId}`);
      return { lease, tenant, contact };
    };
    const find = <T>(rows: T[], key: (row: T) => number, externalId: string): T => {
      const row = rows.find((r) => String(key(r)) === externalId);
      if (!row) throw new Error(`no record ${externalId}`);
      return row;
    };
    return {
      connector,
      accountRef: "conformance",
      credential,
      badCredential: { accessKey: credential.accessKey, secret: "rvsecret-wrong-0000" },
      close: served.close,
      fake: {
        requestCount: () => fake.requestCount(),
        pagesRequested: (entity) =>
          fake.requests
            .filter((r) => r.path === LISTS[entity])
            .filter(
              (r) => entity !== "work_order" || r.query.get("workOrderStatusID") === OPEN_STATUS,
            )
            .map((r) => Number(r.query.get("page") ?? 1)),
        advanceClock: (ms) => fake.advance(ms),
        modify(entity, externalId) {
          if (entity === "property") {
            const property = find(fake.world.properties, (p) => p.propertyID, externalId);
            property.name = `${property.name} Annex`;
            fake.touch(property);
          } else if (entity === "unit") {
            const unit = find(fake.world.units, (u) => u.unitID, externalId);
            unit.name = `${unit.name}-R`;
            fake.touch(unit);
          } else if (entity === "resident") {
            const { lease, contact } = leaseTenant(externalId);
            contact.name = `${contact.name} Jr`;
            fake.touch(lease);
          } else {
            const order = find(fake.world.workOrders, (w) => w.workOrderID, externalId);
            order.description = `${order.description}<p>Still broken.</p>`;
            fake.touch(order);
          }
        },
        remove(entity, externalId) {
          if (entity === "property") {
            const property = find(fake.world.properties, (p) => p.propertyID, externalId);
            property.isActive = false;
            fake.touch(property);
          } else if (entity === "unit") {
            const unit = find(fake.world.units, (u) => u.unitID, externalId);
            unit.isActive = false;
            fake.touch(unit);
          } else if (entity === "resident") {
            const { lease, tenant } = leaseTenant(externalId);
            tenant.isActive = false;
            fake.touch(lease);
          } else {
            const order = find(fake.world.workOrders, (w) => w.workOrderID, externalId);
            order.workOrderStatusID = COMPLETED_STATUS;
            fake.touch(order);
          }
        },
        fail: ({ entity, ...fault }) => fake.fail(entity ? LISTS[entity] : "*", fault),
        delay: (ms) => fake.delay(ms),
      },
    };
  },
});
