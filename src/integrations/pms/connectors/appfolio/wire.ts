import { z } from "zod";
import { ConnectorError, type MirroredEntity, type RecordOf } from "../../types.js";

// Experimental Database API assumptions based on third-party catalog and observations, not a
// vendor contract. The historical filter is assumed to return a complete, paginated snapshot.
export const BASE_URL = "https://api.appfolio.com/api/v0";
export const Credential = z.strictObject({
  clientId: z
    .string()
    .trim()
    .min(1)
    .refine((v) => !v.includes(":")),
  clientSecret: z.string().trim().min(1),
  experimental: z.literal(true),
  grant: z.enum(["plus", "max"]),
});
export type Credential = z.infer<typeof Credential>;
export const paths: Record<Exclude<MirroredEntity, "work_order">, string> = {
  property: "/properties",
  unit: "/units",
  resident: "/tenants",
};
export const initialQuery = { "filters[LastUpdatedAtFrom]": "1900-01-01T00:00:00Z" };
export const tenantPointQuery = (id: string) => ({ "filters[Id]": id });
export function headers(developerId: string, credential: Credential): Record<string, string> {
  return {
    authorization: `Basic ${Buffer.from(`${credential.clientId}:${credential.clientSecret}`).toString("base64")}`,
    "x-appfolio-developer-id": developerId,
  };
}
const text = z.string().trim().min(1);
const optional = z.string().nullable().optional();
const common = { Id: text };
const schemas = {
  property: z.object({
    ...common,
    Name: text,
    Address1: text,
    Address2: optional,
    HiddenAt: text.nullable(),
  }),
  unit: z.object({ ...common, PropertyId: text, Name: text, HiddenAt: text.nullable() }),
  resident: z.object({
    ...common,
    OccupancyId: text.nullable(),
    UnitId: text.nullable(),
    FirstName: optional,
    MiddleName: z.string().nullable(),
    LastName: optional,
    CompanyName: optional,
    TenantType: z.enum(["Financially Responsible", "Other Occupant", "Co-signer"]),
    Status: text.nullable(),
    MoveInOn: z.string().nullable(),
    MoveOutOn: z.string().nullable(),
    HiddenAt: text.nullable(),
    PhoneNumber: optional,
    Email: optional,
  }),
};
const envelope = z.object({ data: z.array(z.unknown()), next_page_path: z.string().nullable() });

export function verifyTenant(
  body: unknown,
  input: { residentExternalId: string; unitExternalId: string; name: string },
): boolean {
  const page = envelope.safeParse(body);
  if (!page.success || page.data.next_page_path !== null || page.data.data.length !== 1)
    return false;
  const parsed = schemas.resident.safeParse(page.data.data[0]);
  if (!parsed.success) return false;
  const tenant = parsed.data;
  const today = new Date().toISOString().slice(0, 10);
  const validDate = (date: string) =>
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    Number.isFinite(Date.parse(`${date}T00:00:00Z`)) &&
    new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
  const name = [tenant.FirstName, tenant.MiddleName, tenant.LastName].filter(Boolean).join(" ");
  const normalize = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
  return (
    tenant.Id === input.residentExternalId &&
    tenant.UnitId === input.unitExternalId &&
    tenant.OccupancyId !== null &&
    tenant.Status === "Current" &&
    tenant.TenantType !== "Co-signer" &&
    tenant.HiddenAt === null &&
    tenant.MoveInOn !== null &&
    validDate(tenant.MoveInOn) &&
    tenant.MoveInOn <= today &&
    (tenant.MoveOutOn === null || (validDate(tenant.MoveOutOn) && tenant.MoveOutOn > today)) &&
    !!tenant.FirstName?.trim() &&
    !!tenant.LastName?.trim() &&
    normalize(name) === normalize(input.name)
  );
}

export function parsePage<E extends MirroredEntity>(
  entity: E,
  body: unknown,
): { records: RecordOf<E>[]; ids: string[]; next: string | null } {
  if (entity === "work_order")
    throw new ConnectorError("invalid", "AppFolio work order reads are not supported");
  const result = envelope.safeParse(body);
  if (!result.success)
    throw new ConnectorError(
      "invalid",
      "AppFolio response envelope did not match the experimental contract",
    );
  const records: RecordOf<E>[] = [];
  const ids: string[] = [];
  for (const item of result.data.data) {
    const parsed = schemas[entity as Exclude<MirroredEntity, "work_order">].safeParse(item);
    if (!parsed.success)
      throw new ConnectorError(
        "invalid",
        `AppFolio ${entity} response did not match the experimental contract`,
      );
    const row = parsed.data;
    ids.push(row.Id);
    let record: RecordOf<MirroredEntity> | null = null;
    if (entity === "property" && "Address1" in row && !row.HiddenAt)
      record = {
        entity,
        externalId: row.Id,
        name: row.Name,
        address: [row.Address1, row.Address2].filter(Boolean).join(", "),
      };
    if (
      entity === "unit" &&
      "PropertyId" in row &&
      "Name" in row &&
      row.PropertyId &&
      !row.HiddenAt
    )
      record = { entity, externalId: row.Id, propertyExternalId: row.PropertyId, label: row.Name };
    if (entity === "resident" && "OccupancyId" in row) {
      if (
        !row.Status ||
        !["Current", "Past", "Future"].includes(row.Status) ||
        (row.Status === "Current" && (!row.OccupancyId || !row.UnitId))
      )
        throw new ConnectorError("invalid", "AppFolio tenant occupancy is unknown");
      const today = new Date().toISOString().slice(0, 10);
      const validDate = (date: string | null) =>
        date === null ||
        (/^\d{4}-\d{2}-\d{2}$/.test(date) &&
          !Number.isNaN(Date.parse(`${date}T00:00:00Z`)) &&
          new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date);
      const name =
        [row.FirstName, row.MiddleName, row.LastName].filter(Boolean).join(" ") ||
        row.CompanyName?.trim();
      if (
        !validDate(row.MoveInOn) ||
        !validDate(row.MoveOutOn) ||
        (row.Status === "Current" && !name)
      )
        throw new ConnectorError("invalid", "AppFolio tenant occupancy is unknown");
      if (
        row.Status === "Current" &&
        row.TenantType !== "Co-signer" &&
        row.OccupancyId &&
        row.UnitId &&
        !row.HiddenAt &&
        validDate(row.MoveInOn) &&
        validDate(row.MoveOutOn) &&
        (!row.MoveInOn || row.MoveInOn <= today) &&
        (!row.MoveOutOn || row.MoveOutOn > today) &&
        name
      )
        record = {
          entity,
          externalId: row.Id,
          name,
          firstName: row.FirstName?.trim() || null,
          email: row.Email?.trim() || null,
          phones: row.PhoneNumber?.trim() ? [{ raw: row.PhoneNumber, type: "other" }] : [],
          unitExternalId: row.UnitId,
        };
    }
    if (record) records.push(record as RecordOf<E>);
  }
  return { records, ids, next: result.data.next_page_path };
}

export function nextPath(path: string, next: string, expectedPage = 2): string {
  if (!next.startsWith(`/api/v0${path}?`) || next.includes("#") || next.includes("\\"))
    throw new ConnectorError("invalid", "AppFolio returned an unsafe pagination path");
  const url = new URL(next, "https://api.appfolio.com");
  if (url.origin !== "https://api.appfolio.com" || url.pathname !== `/api/v0${path}`)
    throw new ConnectorError("invalid", "AppFolio returned an unsafe pagination path");
  const filters = [...url.searchParams.entries()].filter(([key]) => key.startsWith("filters["));
  if (
    filters.length !== 1 ||
    filters[0]?.[0] !== "filters[LastUpdatedAtFrom]" ||
    filters[0]?.[1] !== initialQuery["filters[LastUpdatedAtFrom]"] ||
    [...url.searchParams.keys()].some(
      (key) => !["filters[LastUpdatedAtFrom]", "page[number]", "page[size]"].includes(key),
    ) ||
    url.searchParams.getAll("page[number]").length !== 1 ||
    url.searchParams.get("page[number]") !== String(expectedPage) ||
    url.searchParams.getAll("page[size]").length > 1 ||
    (url.searchParams.has("page[size]") &&
      !/^[1-9]\d*$/.test(url.searchParams.get("page[size]") ?? ""))
  )
    throw new ConnectorError("invalid", "AppFolio pagination changed the snapshot filter");
  return `${path}${url.search}`;
}
