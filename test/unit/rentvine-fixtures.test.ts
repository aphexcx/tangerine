import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { workOrderRecord } from "../../src/integrations/pms/connectors/rentvine/mapping.js";
import {
  LeasesExportResponse,
  LeaseTenantsResponse,
  PropertiesExportResponse,
  TenantResponse,
  TenantsResponse,
  UnitsExportResponse,
  WorkOrderResponse,
  WorkOrderStatusesResponse,
  WorkOrdersResponse,
} from "../../src/integrations/pms/connectors/rentvine/wire.js";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../fixtures/rentvine/${name}`, import.meta.url), "utf8"));

describe("Rentvine fixtures", () => {
  it.each([
    ["work-order-statuses.json", WorkOrderStatusesResponse],
    ["properties-export.json", PropertiesExportResponse],
    ["units-export.json", UnitsExportResponse],
    ["leases-export.json", LeasesExportResponse],
    ["lease-tenants.json", LeaseTenantsResponse],
    ["tenants.json", TenantsResponse],
    ["tenant.json", TenantResponse],
    ["work-orders.json", WorkOrdersResponse],
    ["work-order.json", WorkOrderResponse],
  ] as const)("%s parses with its wire schema", (name, schema) => {
    expect(schema.safeParse(fixture(name)).success).toBe(true);
  });

  it("coerces integer and string IDs to strings, and every flag style to booleans", () => {
    const [property] = PropertiesExportResponse.parse(fixture("properties-export.json"));
    expect(property?.property).toMatchObject({ propertyID: "84", isActive: true });
    const [tenant] = LeaseTenantsResponse.parse(fixture("lease-tenants.json"));
    expect(tenant?.leaseTenant).toMatchObject({
      contactID: "338",
      isActive: true,
      isCosigner: false,
    });
    const orders = WorkOrdersResponse.parse(fixture("work-orders.json"));
    expect(orders.map((o) => o.workOrder.workOrderID)).toEqual(["5954", "2314"]);
    expect(orders.map((o) => o.workOrder.isInternal)).toEqual([true, false]);
  });

  it("drops ledger data and the export's contact details at parse time", () => {
    const parsed = JSON.stringify(LeasesExportResponse.parse(fixture("leases-export.json")));
    for (const field of ["balances", "unpaidCharges", "Amount", "email", "phone", "name"]) {
      expect(parsed).not.toContain(field);
    }
  });

  it("maps the work order examples: the internal one is skipped", () => {
    const records = WorkOrdersResponse.parse(fixture("work-orders.json")).map((o) =>
      workOrderRecord(o.workOrder),
    );
    expect(records[0]).toBeNull();
    expect(records[1]).toEqual({
      entity: "work_order",
      externalId: "2314",
      propertyExternalId: "84",
      unitExternalId: "96",
      status: "assigned",
      priority: "urgent",
      title: "Kitchen faucet drips & won't shut off",
      description:
        "Kitchen faucet drips & won't shut off. Started on Monday.\nTenant says it’s getting worse.",
    });
  });
});
