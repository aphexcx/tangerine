import { z } from "zod";
import { ConnectorHttp, type QueryValue } from "../../http.js";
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
  type WorkOrderOutcome,
} from "../../types.js";
import { OPEN_WORK_ORDER, overlapStart, workOrderRecord } from "./mapping.js";
import {
  LeasesExportResponse,
  LeaseTenantsResponse,
  PropertiesExportResponse,
  RENTVINE_TIME,
  TenantOccupancyResponse,
  TenantResponse,
  TenantsResponse,
  UnitsExportResponse,
  WorkOrderResponse,
  WorkOrderStatusesResponse,
  WorkOrdersResponse,
} from "./wire.js";

export const RentvineCredential = z.strictObject({
  accessKey: z.string().trim().min(1),
  secret: z.string().trim().min(1),
});
export type RentvineCredential = z.infer<typeof RentvineCredential>;

export type RentvineConnectorOptions = {
  baseUrl?: (accountRef: string) => string;
  /** Minimum gap between requests; Rentvine publishes no limit, so the default stays polite. */
  minIntervalMs?: number;
  pageSize?: number;
  timeoutMs?: number;
};

type Ctx = ConnectorContext<RentvineCredential>;

const ACCOUNT_REF = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const POLL_MS = 15 * 60_000;
const MAX_PAGES = 10_000;
const ACTIVE_LEASE = "2";
const validDate = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(`${value}T00:00:00Z`)) &&
  new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const CLOSED_WORK_ORDER = "3";
/** Outside the documented 1 to 4 enum, but the status list example shows Cancelled with it. */
const CANCELLED_WORK_ORDER = "5";

/**
 * Read-only Rentvine connector (RFC section 5.5). Properties, units and lease memberships are
 * polled with `dateTimeModifiedMin`; open work orders, which have no modified-since filter, are a
 * snapshot of every open status on each pass.
 */
export class RentvineConnector implements PmsConnector<RentvineCredential> {
  readonly kind = "rentvine";
  readonly mappingVersion = 1;
  readonly capabilities: CapabilityManifest = {
    mirror: {
      property: {
        feed: { kind: "modified_since", pollMs: POLL_MS },
        deletes: "absence_in_snapshot",
      },
      unit: { feed: { kind: "modified_since", pollMs: POLL_MS }, deletes: "absence_in_snapshot" },
      resident: {
        feed: { kind: "modified_since", pollMs: POLL_MS },
        deletes: "absence_in_snapshot",
      },
      work_order: { feed: { kind: "snapshot", pollMs: POLL_MS }, deletes: "absence_in_snapshot" },
    },
    write: {},
  };
  private readonly baseUrl: (accountRef: string) => string;
  private readonly minIntervalMs: number;
  private readonly pageSize: number;
  private readonly timeoutMs: number;

  constructor(opts: RentvineConnectorOptions = {}) {
    this.baseUrl = opts.baseUrl ?? ((account) => `https://${account}.rentvine.com/api/manager`);
    this.minIntervalMs = opts.minIntervalMs ?? 500;
    this.pageSize = opts.pageSize ?? 100;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  parseCredential(input: unknown): RentvineCredential {
    return RentvineCredential.parse(input);
  }

  credentialHint(credential: RentvineCredential): string {
    return credential.accessKey.slice(-4);
  }

  parseAccountRef(input: string): string {
    if (!ACCOUNT_REF.test(input)) {
      throw new ConnectorError(
        "invalid",
        "Rentvine account must be the lowercase subdomain of {account}.rentvine.com",
      );
    }
    return input;
  }

  async verify(ctx: Ctx): Promise<void> {
    await this.get(this.http(ctx), "/maintenance/work-order/statuses", WorkOrderStatusesResponse);
  }

  async verifyResident(
    ctx: Ctx,
    input: { residentExternalId: string; unitExternalId: string; name: string },
  ): Promise<boolean> {
    const parts = /^(\d+):(\d+)$/.exec(input.residentExternalId);
    if (!parts) return false;
    const [, leaseId, contactId] = parts;
    const http = this.http(ctx);
    const { data: tenant } = await this.get(http, `/tenants/${contactId}`, TenantOccupancyResponse);
    if (tenant.contact.contactID !== contactId) return false;
    if (
      tenant.contact.name.trim().replace(/\s+/g, " ").toLowerCase() !==
      input.name.trim().replace(/\s+/g, " ").toLowerCase()
    )
      return false;
    const today = new Date().toISOString().slice(0, 10);
    const active = tenant.leases.filter(
      ({ lease }) =>
        lease.primaryLeaseStatusID === ACTIVE_LEASE &&
        lease.startDate !== null &&
        validDate(lease.startDate) &&
        lease.startDate <= today &&
        (lease.endDate === null || (validDate(lease.endDate) && lease.endDate >= today)),
    );
    if (
      active.length !== 1 ||
      active[0]?.lease.leaseID !== leaseId ||
      active[0]?.lease.unitID !== input.unitExternalId
    )
      return false;
    const { data: members } = await this.get(
      http,
      `/leases/${leaseId}/tenants`,
      LeaseTenantsResponse,
      { isActive: 1 },
    );
    const matching = members.filter(
      ({ leaseTenant, contact }) =>
        leaseTenant.contactID === contactId &&
        contact.contactID === contactId &&
        leaseTenant.isActive &&
        !leaseTenant.isCosigner &&
        leaseTenant.moveInDate !== null &&
        validDate(leaseTenant.moveInDate) &&
        leaseTenant.moveInDate <= today &&
        (leaseTenant.moveOutDate === null ||
          (validDate(leaseTenant.moveOutDate) && leaseTenant.moveOutDate > today)),
    );
    return matching.length === 1;
  }

  pull<E extends MirroredEntity>(
    ctx: Ctx,
    entity: E,
    mode: PullMode,
    cursor: SyncCursor | null,
  ): AsyncIterable<PullPage<E>> {
    const pages = {
      property: () => this.properties(ctx, mode, cursor),
      unit: () => this.units(ctx, mode, cursor),
      resident: () => this.residents(ctx, mode, cursor),
      work_order: () => this.workOrders(ctx),
    }[entity]();
    return pages as unknown as AsyncIterable<PullPage<E>>;
  }

  /**
   * Where an order went after it left the open snapshot. Rentvine documents a missing order as a
   * 400 ("Work Order 99999 not found") and an order in a portfolio the key's role cannot see as a
   * 403, so those read as not found and hidden instead of failing the connection.
   */
  async workOrderOutcome(ctx: Ctx, externalId: string): Promise<WorkOrderOutcome> {
    const path = `/maintenance/work-orders/${encodeURIComponent(externalId)}`;
    try {
      const { data } = await this.get(this.http(ctx), path, WorkOrderResponse);
      const order = data.workOrder;
      if (order.primaryWorkOrderStatusID === CLOSED_WORK_ORDER) return "resolved";
      if (order.primaryWorkOrderStatusID === CANCELLED_WORK_ORDER) return "canceled";
      if (!OPEN_WORK_ORDER.has(order.primaryWorkOrderStatusID)) return "hidden";
      if (order.isInternal !== false || !order.isSharedWithTenant) return "hidden";
      if (order.propertyID === null || order.unitID === null) return "hidden";
      return "open";
    } catch (err) {
      if (!(err instanceof ConnectorError)) throw err;
      if (err.kind === "not_found" || err.opts.statusCode === 400) return "not_found";
      if (err.opts.statusCode === 403) return "hidden";
      throw err;
    }
  }

  private properties(ctx: Ctx, mode: PullMode, cursor: SyncCursor | null) {
    return this.modifiedSince(
      ctx,
      this.http(ctx),
      { entity: "property", path: "/properties/export", schema: PropertiesExportResponse },
      mode,
      cursor,
      {},
      (row) => row.property.dateTimeModified,
      async (rows) => {
        const records: RecordOf<"property">[] = [];
        const deleted: string[] = [];
        for (const { property } of rows) {
          if (!property.isActive) {
            deleted.push(property.propertyID);
            continue;
          }
          const locality = [property.stateID, property.postalCode].filter(Boolean).join(" ");
          const address = [property.address, property.address2, property.city, locality]
            .map((part) => part?.trim())
            .filter(Boolean)
            .join(", ");
          records.push({
            entity: "property",
            externalId: property.propertyID,
            name:
              property.name?.trim() ||
              property.address?.trim() ||
              `Property ${property.propertyID}`,
            address,
          });
        }
        return { records, deleted };
      },
    );
  }

  private units(ctx: Ctx, mode: PullMode, cursor: SyncCursor | null) {
    return this.modifiedSince(
      ctx,
      this.http(ctx),
      { entity: "unit", path: "/properties/units/export", schema: UnitsExportResponse },
      mode,
      cursor,
      {},
      (row) => row.unit.dateTimeModified,
      async (rows) => {
        const records: RecordOf<"unit">[] = [];
        const deleted: string[] = [];
        for (const { property, unit } of rows) {
          if (!unit.isActive) {
            deleted.push(unit.unitID);
            continue;
          }
          records.push({
            entity: "unit",
            externalId: unit.unitID,
            propertyExternalId: property.propertyID,
            label: unit.name?.trim() || unit.address?.trim() || unit.unitID,
          });
        }
        return { records, deleted };
      },
    );
  }

  /**
   * One resident per current lease membership, keyed `{leaseID}:{contactID}`. The lease export
   * only finds the leases: its `tenants` list can still hold former co-tenants and cosigners, so
   * the members of an active lease come from `/leases/{leaseID}/tenants`. A full pass reads every
   * active lease and takes first names from one walk of `/tenants`; an incremental pass reads
   * leases of any status changed since the cursor and fetches first names per contact.
   */
  private async *residents(
    ctx: Ctx,
    mode: PullMode,
    cursor: SyncCursor | null,
  ): AsyncGenerator<PullPage<"resident">> {
    const http = this.http(ctx);
    const firstNames = new Map<string, string | null>();
    if (mode === "full") {
      for await (const { items } of this.pages(http, "/tenants", TenantsResponse, {})) {
        for (const { contact } of items) {
          firstNames.set(contact.contactID, contact.firstName?.trim() || null);
        }
      }
    }
    const today = new Date().toISOString().slice(0, 10);
    yield* this.modifiedSince(
      ctx,
      http,
      { entity: "resident", path: "/leases/export", schema: LeasesExportResponse },
      mode,
      cursor,
      mode === "full" ? { "primaryLeaseStatusIDs[]": [ACTIVE_LEASE] } : {},
      (row) => row.lease.dateTimeModified,
      async (rows) => {
        const records: RecordOf<"resident">[] = [];
        const deleted: string[] = [];
        for (const { lease } of rows) {
          if (lease.unitID === null) continue;
          const listed = lease.tenants.map((t) => `${lease.leaseID}:${t.contactID}`);
          if (lease.primaryLeaseStatusID !== ACTIVE_LEASE) {
            deleted.push(...listed);
            continue;
          }
          const inactive = new Set(
            lease.tenants.filter((t) => t.isActive === false).map((t) => t.contactID),
          );
          const { data: members } = await this.get(
            http,
            `/leases/${lease.leaseID}/tenants`,
            LeaseTenantsResponse,
            { isActive: 1 },
          );
          const current = new Set<string>();
          for (const { leaseTenant, contact } of members) {
            if (!leaseTenant.isActive || leaseTenant.isCosigner) continue;
            if (leaseTenant.moveOutDate !== null && leaseTenant.moveOutDate <= today) continue;
            if (inactive.has(contact.contactID)) continue;
            if (mode === "incremental" && !firstNames.has(contact.contactID)) {
              firstNames.set(
                contact.contactID,
                await this.tenantFirstName(http, contact.contactID),
              );
            }
            const externalId = `${lease.leaseID}:${contact.contactID}`;
            current.add(externalId);
            records.push({
              entity: "resident",
              externalId,
              name: contact.name.trim(),
              firstName: firstNames.get(contact.contactID) ?? null,
              email: contact.email?.trim() || null,
              phones: contact.phone?.trim() ? [{ raw: contact.phone, type: "other" }] : [],
              unitExternalId: lease.unitID,
            });
          }
          deleted.push(...listed.filter((externalId) => !current.has(externalId)));
        }
        return { records, deleted };
      },
    );
  }

  private async tenantFirstName(http: ConnectorHttp, contactID: string): Promise<string | null> {
    try {
      const { data } = await this.get(
        http,
        `/tenants/${encodeURIComponent(contactID)}`,
        TenantResponse,
      );
      return data.contact.firstName?.trim() || null;
    } catch (err) {
      if (
        err instanceof ConnectorError &&
        (err.kind === "not_found" || err.opts.statusCode === 400)
      ) {
        return null;
      }
      throw err;
    }
  }

  private async *workOrders(ctx: Ctx): AsyncGenerator<PullPage<"work_order">> {
    const http = this.http(ctx);
    const { data: statuses } = await this.get(
      http,
      "/maintenance/work-order/statuses",
      WorkOrderStatusesResponse,
    );
    for (const { workOrderStatus } of statuses) {
      if (!OPEN_WORK_ORDER.has(workOrderStatus.primaryWorkOrderStatusID)) continue;
      const query = { workOrderStatusID: workOrderStatus.workOrderStatusID };
      for await (const { page, items } of this.pages(
        http,
        "/maintenance/work-orders",
        WorkOrdersResponse,
        query,
      )) {
        const records = items.flatMap(({ workOrder }) => workOrderRecord(workOrder) ?? []);
        ctx.log.debug(
          {
            entity: "work_order",
            status: workOrderStatus.workOrderStatusID,
            page,
            records: records.length,
            skipped: items.length - records.length,
          },
          "rentvine page pulled",
        );
        yield { records, deleted: [], cursor: null };
      }
    }
  }

  /**
   * Pages of a modified-since export. The cursor is the largest `dateTimeModified` seen, kept in
   * Rentvine's own format and emitted with the last page; an incremental request starts
   * `CURSOR_OVERLAP_MS` before it (see `overlapStart`).
   */
  private async *modifiedSince<E extends "property" | "unit" | "resident", T>(
    ctx: Ctx,
    http: ConnectorHttp,
    source: { entity: E; path: string; schema: z.ZodType<T[]> },
    mode: PullMode,
    cursor: SyncCursor | null,
    query: Record<string, QueryValue>,
    modifiedAt: (row: T) => string,
    map: (rows: T[]) => Promise<{ records: RecordOf<E>[]; deleted: string[] }>,
  ): AsyncGenerator<PullPage<E>> {
    const stored = typeof cursor?.modifiedSince === "string" ? cursor.modifiedSince : null;
    let latest = stored !== null && RENTVINE_TIME.test(stored) ? stored : null;
    const since = mode === "incremental" && latest !== null ? overlapStart(latest) : null;
    for await (const { page, items, last } of this.pages(http, source.path, source.schema, {
      ...query,
      ...(since === null ? {} : { dateTimeModifiedMin: since }),
    })) {
      for (const row of items) {
        const at = modifiedAt(row);
        if (latest === null || at > latest) latest = at;
      }
      const { records, deleted } = await map(items);
      ctx.log.debug(
        { entity: source.entity, mode, page, records: records.length, deleted: deleted.length },
        "rentvine page pulled",
      );
      yield {
        records,
        deleted,
        cursor: last && latest !== null ? { modifiedSince: latest } : null,
      };
    }
  }

  /**
   * Walks `page`/`pageSize`. Lists that document `pagination-next-page` end when it is null. The
   * exports document no pagination headers, and a short page cannot prove the end of one, since
   * Rentvine may cap the page size below the one asked for, so they end only on an empty page. A
   * feed that never ends or repeats a page fails the pull rather than end it early: a full pass
   * marks every record it did not see as gone, so it must reach the true end of every feed.
   */
  private async *pages<T>(
    http: ConnectorHttp,
    path: string,
    schema: z.ZodType<T[]>,
    query: Record<string, QueryValue>,
  ): AsyncGenerator<{ page: number; items: T[]; last: boolean }> {
    let previous: string | null = null;
    for (let page = 1; ; ) {
      if (page > MAX_PAGES) {
        throw new ConnectorError("invalid", `${path} did not end within ${MAX_PAGES} pages`);
      }
      const { data: items, headers } = await this.get(http, path, schema, {
        ...query,
        page,
        pageSize: this.pageSize,
      });
      const body = JSON.stringify(items);
      if (items.length > 0 && body === previous) {
        throw new ConnectorError("invalid", `${path} returned page ${page} twice`);
      }
      previous = body;
      const header = headers.get("pagination-next-page");
      const end = header === "null";
      const absent = header === null;
      const advertised = end || absent ? null : Number(header);
      if (!end && !absent && (!Number.isInteger(advertised) || (advertised ?? 0) <= page)) {
        throw new ConnectorError("invalid", `${path} returned an unusable pagination-next-page`);
      }
      const next = end ? null : absent ? (items.length === 0 ? null : page + 1) : advertised;
      yield { page, items, last: next === null };
      if (next === null) return;
      page = next;
    }
  }

  private async get<T>(
    http: ConnectorHttp,
    path: string,
    schema: z.ZodType<T>,
    query: Record<string, QueryValue> = {},
  ): Promise<{ data: T; headers: Headers }> {
    const { body, headers } = await http.getJson(path, query);
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new ConnectorError("invalid", `${path} response did not match the expected shape`);
    }
    return { data: parsed.data, headers };
  }

  private http(ctx: Ctx): ConnectorHttp {
    const { accessKey, secret } = ctx.credential;
    return new ConnectorHttp({
      baseUrl: this.baseUrl(this.parseAccountRef(ctx.accountRef)),
      headers: {
        authorization: `Basic ${Buffer.from(`${accessKey}:${secret}`).toString("base64")}`,
      },
      signal: ctx.signal,
      timeoutMs: this.timeoutMs,
      minIntervalMs: this.minIntervalMs,
      ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
      ...(ctx.onHttpResult ? { onResult: ctx.onHttpResult } : {}),
    });
  }
}

export const rentvineConnector: PmsConnector<RentvineCredential> = new RentvineConnector();
