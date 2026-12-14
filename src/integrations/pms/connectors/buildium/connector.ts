import { z } from "zod";
import { ConnectorHttp } from "../../http.js";
import { normalizePhone } from "../../phone.js";
import {
  type CapabilityManifest,
  type ConnectorContext,
  ConnectorError,
  type MirroredEntity,
  type PmsConnector,
  type PullMode,
  type PullPage,
  type RecordOf,
  type SyncCursor,
} from "../../types.js";
import { paceBuildium } from "./pacing.js";

const id = z.number().int().positive();
const text = z.string().nullish();
const property = z.object({
  Id: id,
  Name: text,
  Address: z
    .object({
      AddressLine1: text,
      AddressLine2: text,
      AddressLine3: text,
      City: text,
      State: text,
      PostalCode: text,
    })
    .nullish(),
});
const unit = z.object({ Id: id, PropertyId: id, UnitNumber: text });
const tenant = z.object({
  Id: id,
  FirstName: text,
  LastName: text,
  Email: text,
  PhoneNumbers: z.array(z.object({ Number: text, Type: z.string() })).nullish(),
});
const leaseSummary = z.object({
  Id: id,
  LeaseStatus: z.enum(["Active", "Past", "Future"]),
  LeaseFromDate: text,
  LeaseToDate: text,
});
const lease = leaseSummary.extend({
  UnitId: id,
  CurrentTenants: z.array(z.object({ Id: id })).nullish(),
});
const tenantWithLeases = z.object({
  Id: id,
  FirstName: text,
  LastName: text,
  Leases: z.array(leaseSummary).nullable(),
});
const credential = z.strictObject({
  clientId: z.string().trim().min(1),
  clientSecret: z.string().trim().min(1),
  experimental: z.literal(true),
});
const BUILDIUM_OPT_IN_ERROR =
  "Buildium requires experimental: true; rotate the credential to include it";
type Credential = z.infer<typeof credential>;
type Context = ConnectorContext<Credential>;
const snapshot = {
  feed: { kind: "snapshot", pollMs: 15 * 60_000 },
  deletes: "absence_in_snapshot",
} as const;
const modifiedSince = {
  feed: { kind: "modified_since", pollMs: 15 * 60_000 },
  deletes: "absence_in_snapshot",
} as const;
const OVERLAP_MS = 24 * 60 * 60_000;
const MAX_LIVE_LEASES = 1_000;

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export class BuildiumConnector implements PmsConnector<Credential> {
  readonly kind = "buildium";
  readonly mappingVersion = 1;
  readonly capabilities: CapabilityManifest = {
    mirror: { property: modifiedSince, unit: modifiedSince, resident: snapshot },
    write: {},
  };
  constructor(
    private readonly options: {
      baseUrl?: (account: string) => string;
      pageSize?: number;
      minIntervalMs?: number;
    } = {},
  ) {}
  parseCredential(input: unknown): Credential {
    if (
      typeof input !== "object" ||
      input === null ||
      !("experimental" in input) ||
      input.experimental !== true
    )
      throw new ConnectorError("auth", BUILDIUM_OPT_IN_ERROR, { code: "buildium_opt_in_required" });
    return credential.parse(input);
  }
  credentialHint(value: Credential): string {
    return value.clientId.slice(-4);
  }
  parseAccountRef(input: string): string {
    if (input !== "production" && input !== "sandbox")
      throw new ConnectorError("invalid", "Buildium account must be production or sandbox");
    return input;
  }
  async verify(ctx: Context): Promise<void> {
    await this.read(this.http(ctx), "/rentals", property, 0, 1);
  }
  async verifyResident(
    ctx: Context,
    input: { residentExternalId: string; unitExternalId: string; name: string },
  ): Promise<boolean> {
    if (!/^[1-9]\d*$/.test(input.residentExternalId) || !/^[1-9]\d*$/.test(input.unitExternalId))
      return false;
    const http = this.http(ctx, true);
    const tenantPath = `/leases/tenants/${input.residentExternalId}`;
    const response = await http.getJson(tenantPath);
    const parsed = tenantWithLeases.safeParse(response.body);
    if (
      !parsed.success ||
      String(parsed.data.Id) !== input.residentExternalId ||
      parsed.data.Leases === null ||
      parsed.data.Leases.length > MAX_LIVE_LEASES ||
      new Set(parsed.data.Leases.map((item) => item.Id)).size !== parsed.data.Leases.length
    )
      return false;
    if (
      [parsed.data.FirstName, parsed.data.LastName]
        .filter(Boolean)
        .join(" ")
        .trim()
        .replace(/\s+/g, " ")
        .toLowerCase() !== input.name.trim().replace(/\s+/g, " ").toLowerCase()
    )
      return false;
    const today = new Date().toISOString().slice(0, 10);
    const active: number[] = [];
    for (const summary of parsed.data.Leases) {
      if (
        (summary.LeaseFromDate != null && !validDate(summary.LeaseFromDate)) ||
        (summary.LeaseToDate != null && !validDate(summary.LeaseToDate))
      )
        return false;
      if (summary.LeaseStatus !== "Active") continue;
      if (!summary.LeaseFromDate) return false;
      if (
        summary.LeaseFromDate > today ||
        (summary.LeaseToDate != null && summary.LeaseToDate < today)
      )
        continue;
      active.push(summary.Id);
    }
    if (active.length !== 1) return false;
    const result = await http.getJson(`/leases/${active[0]}`);
    const detail = lease.safeParse(result.body);
    if (!detail.success || detail.data.Id !== active[0]) return false;
    const row = detail.data;
    return (
      row.LeaseStatus === "Active" &&
      row.LeaseFromDate != null &&
      validDate(row.LeaseFromDate) &&
      row.LeaseFromDate <= today &&
      (row.LeaseToDate == null || (validDate(row.LeaseToDate) && row.LeaseToDate >= today)) &&
      String(row.UnitId) === input.unitExternalId &&
      row.CurrentTenants?.some((member) => String(member.Id) === input.residentExternalId) === true
    );
  }
  async *pull<E extends MirroredEntity>(
    ctx: Context,
    entity: E,
    mode: PullMode,
    cursor: SyncCursor | null,
  ): AsyncGenerator<PullPage<E>> {
    const http = this.http(ctx);
    const startedAt = new Date().toISOString();
    const stored = typeof cursor?.modifiedSince === "string" ? cursor.modifiedSince : null;
    const time = stored === null ? NaN : Date.parse(stored);
    const usable =
      stored !== null &&
      Number.isFinite(time) &&
      new Date(time).toISOString() === stored &&
      time <= Date.parse(startedAt);
    const from =
      mode === "incremental" && usable
        ? new Date(time - OVERLAP_MS).toISOString().replace(/\.\d{3}Z$/, "Z")
        : undefined;
    const query = from ? { lastupdatedfrom: from } : {};
    if (entity === "property") {
      for await (const { rows, last } of this.pages(http, "/rentals", property, query)) {
        const records: RecordOf<"property">[] = rows.map((row) => ({
          entity: "property",
          externalId: String(row.Id),
          name: row.Name?.trim() || `Property ${row.Id}`,
          address: [
            row.Address?.AddressLine1,
            row.Address?.AddressLine2,
            row.Address?.AddressLine3,
            row.Address?.City,
            row.Address?.State,
            row.Address?.PostalCode,
          ]
            .filter(Boolean)
            .join(", "),
        }));
        yield {
          records: records as RecordOf<E>[],
          deleted: [],
          cursor: last ? { modifiedSince: startedAt } : null,
        };
      }
    } else if (entity === "unit") {
      for await (const { rows, last } of this.pages(http, "/rentals/units", unit, query)) {
        if (rows.some((row) => !row.UnitNumber?.trim())) {
          throw new ConnectorError("invalid", "Buildium unit has no unit number");
        }
        const records: RecordOf<"unit">[] = rows.map((row) => ({
          entity: "unit",
          externalId: String(row.Id),
          propertyExternalId: String(row.PropertyId),
          label: row.UnitNumber?.trim() ?? "",
        }));
        yield {
          records: records as RecordOf<E>[],
          deleted: [],
          cursor: last ? { modifiedSince: startedAt } : null,
        };
      }
    } else if (entity === "resident") {
      const memberships = new Map<number, Set<number>>();
      const knownUnits = new Set<number>();
      for await (const { rows } of this.pages(http, "/rentals/units", unit)) {
        if (rows.some((row) => !row.UnitNumber?.trim())) {
          throw new ConnectorError("invalid", "Buildium unit has no unit number");
        }
        for (const row of rows) knownUnits.add(row.Id);
        yield { records: [], deleted: [], cursor: null };
      }
      for await (const { rows } of this.pages(http, "/leases", lease)) {
        for (const row of rows) {
          if (
            (row.LeaseFromDate != null && !validDate(row.LeaseFromDate)) ||
            (row.LeaseToDate != null && !validDate(row.LeaseToDate))
          )
            throw new ConnectorError("invalid", "Buildium lease has invalid dates");
          if (row.LeaseStatus !== "Active") continue;
          if (!row.CurrentTenants)
            throw new ConnectorError("invalid", "Active Buildium lease has no current tenant list");
          const today = new Date().toISOString().slice(0, 10);
          if (!row.LeaseFromDate)
            throw new ConnectorError("invalid", "Active Buildium lease has invalid dates");
          if (row.LeaseFromDate > today || (row.LeaseToDate != null && row.LeaseToDate < today))
            continue;
          for (const member of row.CurrentTenants) {
            const units = memberships.get(member.Id) ?? new Set<number>();
            units.add(row.UnitId);
            memberships.set(member.Id, units);
          }
        }
        yield { records: [], deleted: [], cursor: null };
      }
      if ([...memberships.values()].some((units) => units.size > 1)) {
        throw new ConnectorError("invalid", "Buildium tenant has multiple current units");
      }
      const records: RecordOf<"resident">[] = [];
      const unrepresentedPhones = new Set<string>();
      for await (const { rows } of this.pages(http, "/leases/tenants", tenant)) {
        for (const row of rows) {
          const units = memberships.get(row.Id);
          const name = [row.FirstName, row.LastName].filter(Boolean).join(" ").trim();
          const unitId = units?.size === 1 ? [...units][0] : undefined;
          if (unitId === undefined) {
            for (const phone of row.PhoneNumbers ?? []) {
              const normalized = phone.Number && normalizePhone(phone.Number);
              if (normalized) unrepresentedPhones.add(normalized);
            }
            continue;
          }
          if (!name || !knownUnits.has(unitId))
            throw new ConnectorError(
              "invalid",
              "Buildium tenant cannot be mapped to a current unit",
            );
          memberships.delete(row.Id);
          records.push({
            entity: "resident",
            externalId: String(row.Id),
            name,
            firstName: row.FirstName?.trim() || null,
            email: row.Email?.trim() || null,
            unitExternalId: String(unitId),
            phones: (row.PhoneNumbers ?? []).flatMap((phone) =>
              phone.Number?.trim()
                ? [
                    {
                      raw: phone.Number,
                      type:
                        phone.Type === "Cell"
                          ? ("mobile" as const)
                          : phone.Type === "Home"
                            ? ("home" as const)
                            : phone.Type === "Office"
                              ? ("work" as const)
                              : ("other" as const),
                    },
                  ]
                : [],
            ),
          });
        }
        yield { records: [], deleted: [], cursor: null };
      }
      if (memberships.size > 0)
        throw new ConnectorError(
          "invalid",
          "Current Buildium lease tenant is missing from the tenant feed",
        );
      for (const record of records) {
        record.phones = record.phones.filter((phone) => {
          const normalized = normalizePhone(phone.raw);
          return normalized === null || !unrepresentedPhones.has(normalized);
        });
      }
      yield {
        records: records as RecordOf<E>[],
        deleted: [],
        cursor: null,
      };
    } else throw new ConnectorError("invalid", "Buildium does not support this entity");
  }
  private http(ctx: Context, highPriority = false): ConnectorHttp {
    const account = this.parseAccountRef(ctx.accountRef);
    const fetchImpl = ctx.fetchImpl ?? fetch;
    const pacedFetch: typeof fetch = (url, init) => {
      return paceBuildium(
        account,
        ctx.credential.clientId,
        highPriority,
        this.options.minIntervalMs ?? 150,
        init?.signal,
        () => fetchImpl(url, init),
      );
    };
    return new ConnectorHttp({
      baseUrl:
        this.options.baseUrl?.(account) ??
        (account === "sandbox"
          ? "https://apisandbox.buildium.com/v1"
          : "https://api.buildium.com/v1"),
      headers: {
        "x-buildium-client-id": ctx.credential.clientId,
        "x-buildium-client-secret": ctx.credential.clientSecret,
      },
      signal: ctx.signal,
      fetchImpl: pacedFetch,
      ...(ctx.onHttpResult ? { onResult: ctx.onHttpResult } : {}),
    });
  }
  private async read<T>(
    http: ConnectorHttp,
    path: string,
    schema: z.ZodType<T>,
    offset: number,
    limit: number,
    query: { lastupdatedfrom?: string } = {},
  ): Promise<{ rows: T[]; total: number }> {
    const { body, headers } = await http.getJson(path, { ...query, offset, limit, orderby: "Id" });
    const parsed = z.array(schema).safeParse(body);
    const count = headers.get("x-total-count");
    if (
      !parsed.success ||
      count === null ||
      !/^\d+$/.test(count) ||
      !Number.isSafeInteger(Number(count))
    )
      throw new ConnectorError("invalid", `${path} returned an invalid page`);
    return { rows: parsed.data, total: Number(count) };
  }
  private async *pages<T extends { Id: number }>(
    http: ConnectorHttp,
    path: string,
    schema: z.ZodType<T>,
    query: { lastupdatedfrom?: string } = {},
  ): AsyncGenerator<{ rows: T[]; last: boolean }> {
    const limit = this.options.pageSize ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw new ConnectorError("invalid", "Invalid Buildium page size");
    let total: number | undefined;
    const seen = new Set<number>();
    for (let offset = 0; offset <= 1_000_000; ) {
      const page = await this.read(http, path, schema, offset, limit, query);
      if (
        (total !== undefined && total !== page.total) ||
        page.rows.length > limit ||
        offset + page.rows.length > page.total ||
        (page.rows.length === 0 && offset < page.total)
      )
        throw new ConnectorError("invalid", `${path} returned inconsistent pagination`);
      for (const row of page.rows) {
        if (seen.has(row.Id)) throw new ConnectorError("invalid", `${path} repeated an id`);
        seen.add(row.Id);
      }
      total = page.total;
      offset += page.rows.length;
      yield { rows: page.rows, last: offset === total };
      if (offset === total) return;
    }
    throw new ConnectorError("invalid", `${path} exceeded pagination limit`);
  }
}

export const buildiumConnector: PmsConnector<Credential> = new BuildiumConnector();
