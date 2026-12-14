import { z } from "zod";

/**
 * Rentvine's response bodies, as far as the connector reads them, taken from the OpenAPI 3.1 spec
 * embedded in docs.rentvine.com. The spec types the same field as an integer in one schema and a
 * string in another, and flags as booleans, `0`/`1` or `"0"`/`"1"`, so every ID is coerced to a
 * string and every flag to a boolean. Objects strip unknown keys: whatever the connector does not
 * read, including the lease export's `balances` and `unpaidCharges`, never leaves this module.
 */

const id = z.union([z.string().min(1), z.number().int()]).transform(String);
const optionalId = id.nullish().transform((v) => v ?? null);
const flag = z
  .union([z.boolean(), z.literal(0), z.literal(1), z.enum(["0", "1", "true", "false"])])
  .transform((v) => v === true || v === 1 || v === "1" || v === "true");
const text = z
  .string()
  .nullish()
  .transform((v) => v ?? null);

/** Rentvine's timestamp format. It carries no offset, and the API does not say which zone it is in. */
export const RENTVINE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const timestamp = z.string().regex(RENTVINE_TIME);

export const WorkOrderStatusesResponse = z.array(
  z.object({
    workOrderStatus: z.object({
      workOrderStatusID: id,
      primaryWorkOrderStatusID: id,
      name: z.string(),
    }),
  }),
);

export const PropertiesExportResponse = z.array(
  z.object({
    property: z.object({
      propertyID: id,
      isActive: flag,
      name: text,
      address: text,
      address2: text,
      city: text,
      stateID: text,
      postalCode: text,
      dateTimeModified: timestamp,
    }),
  }),
);

export const UnitsExportResponse = z.array(
  z.object({
    property: z.object({ propertyID: id }),
    unit: z.object({
      unitID: id,
      isActive: flag,
      name: text,
      address: text,
      dateTimeModified: timestamp,
    }),
  }),
);

export const LeasesExportResponse = z.array(
  z.object({
    lease: z.object({
      leaseID: id,
      unitID: optionalId,
      primaryLeaseStatusID: id,
      dateTimeModified: timestamp,
      tenants: z
        .array(z.object({ contactID: id, isActive: flag.optional() }))
        .nullish()
        .transform((v) => v ?? []),
    }),
  }),
);

export const LeaseTenantsResponse = z.array(
  z.object({
    leaseTenant: z.object({
      contactID: id,
      isCosigner: flag,
      isActive: flag,
      moveInDate: text,
      moveOutDate: text,
    }),
    contact: z.object({
      contactID: id,
      name: z.string(),
      email: text,
      phone: text,
    }),
  }),
);

const tenantContact = z.object({ contactID: id, firstName: text });

export const TenantsResponse = z.array(z.object({ contact: tenantContact }));

export const TenantResponse = z.object({ contact: tenantContact });
export const TenantOccupancyResponse = z.object({
  contact: tenantContact.extend({ name: z.string() }),
  leases: z.array(
    z.object({
      lease: z.object({
        leaseID: id,
        unitID: optionalId,
        primaryLeaseStatusID: id,
        startDate: text,
        endDate: text,
      }),
    }),
  ),
});

const workOrder = z.object({
  workOrderID: id,
  workOrderNumber: z.union([z.string(), z.number()]).transform(String),
  propertyID: optionalId,
  unitID: optionalId,
  vendorContactID: optionalId,
  primaryWorkOrderStatusID: id,
  priorityID: optionalId,
  isInternal: flag.optional(),
  isSharedWithTenant: flag,
  description: text,
});

export type WireWorkOrder = z.infer<typeof workOrder>;

export const WorkOrdersResponse = z.array(z.object({ workOrder }));

export const WorkOrderResponse = z.object({
  workOrder: workOrder.pick({
    workOrderID: true,
    propertyID: true,
    unitID: true,
    primaryWorkOrderStatusID: true,
    isInternal: true,
    isSharedWithTenant: true,
  }),
});
