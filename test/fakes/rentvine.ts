import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import type { NeutralWorld } from "./world.js";

/**
 * A fake Rentvine manager API over a mutable in-memory world. It serves the endpoints the
 * connector reads in the wire format of Rentvine's OpenAPI spec, including its inconsistent
 * typing: the exports use integer IDs and boolean flags, while work orders, lease tenants and
 * tenants use string IDs and "0"/"1" flags. Tests mutate `world` directly, stamp what they
 * change with `touch`, and inject faults with `fail` and `delay`.
 */

export type FakeProperty = {
  propertyID: number;
  name: string | null;
  address: string;
  address2: string | null;
  city: string;
  stateID: string;
  postalCode: string;
  isActive: boolean;
  dateTimeModified: string;
};

export type FakeUnit = {
  unitID: number;
  propertyID: number;
  name: string | null;
  isActive: boolean;
  dateTimeModified: string;
};

export type FakeContact = {
  contactID: number;
  name: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  isActive: boolean;
};

export type FakeLeaseTenant = {
  leaseTenantID: number;
  contactID: number;
  isPrimary: boolean;
  isCosigner: boolean;
  isActive: boolean;
  moveInDate: string | null;
  moveOutDate: string | null;
};

export type FakeLease = {
  leaseID: number;
  propertyID: number;
  unitID: number | null;
  /** 1 Pending, 2 Active, 3 Closed. */
  primaryLeaseStatusID: number;
  tenants: FakeLeaseTenant[];
  dateTimeModified: string;
};

export type FakeWorkOrderStatus = {
  workOrderStatusID: number;
  /** 1 Pending, 2 Open, 3 Closed, 4 On Hold, and 5 for Cancelled as the spec's example shows. */
  primaryWorkOrderStatusID: number;
  name: string;
  isSystemStatus: boolean;
};

export type FakeWorkOrder = {
  workOrderID: number;
  workOrderNumber: string;
  propertyID: number | null;
  unitID: number | null;
  workOrderStatusID: number;
  priorityID: number;
  description: string;
  isInternal: boolean;
  isSharedWithTenant: boolean;
  vendorContactID: number | null;
  dateTimeModified: string;
};

export type RentvineWorld = {
  properties: FakeProperty[];
  units: FakeUnit[];
  contacts: FakeContact[];
  leases: FakeLease[];
  statuses: FakeWorkOrderStatus[];
  workOrders: FakeWorkOrder[];
};

export type FakeRequest = { path: string; query: URLSearchParams; status: number };

type Fault = {
  path: string;
  status: number;
  times: number;
  retryAfter?: string;
  body?: unknown;
};

/** The account's statuses: the spec's example list plus a Pending one. */
export const DEFAULT_STATUSES: FakeWorkOrderStatus[] = [
  { workOrderStatusID: 1, primaryWorkOrderStatusID: 2, name: "Open", isSystemStatus: true },
  {
    workOrderStatusID: 9,
    primaryWorkOrderStatusID: 2,
    name: "Tech Completed",
    isSystemStatus: false,
  },
  { workOrderStatusID: 2, primaryWorkOrderStatusID: 3, name: "Completed", isSystemStatus: true },
  { workOrderStatusID: 3, primaryWorkOrderStatusID: 5, name: "Cancelled", isSystemStatus: true },
  { workOrderStatusID: 4, primaryWorkOrderStatusID: 1, name: "Requested", isSystemStatus: true },
  { workOrderStatusID: 5, primaryWorkOrderStatusID: 4, name: "On Hold", isSystemStatus: true },
];

export const FAKE_EPOCH = "2026-11-01 12:00:00";

/** Adds milliseconds to a Rentvine "YYYY-MM-DD HH:MM:SS" time. */
export function addToRentvineTime(time: string, ms: number): string {
  const at = Date.parse(`${time.replace(" ", "T")}Z`) + ms;
  return new Date(at).toISOString().slice(0, 19).replace("T", " ");
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function seedFromWorld(world: NeutralWorld, modifiedAt = FAKE_EPOCH): RentvineWorld {
  const properties: FakeProperty[] = [];
  const units: FakeUnit[] = [];
  const unitIds = new Map<string, { propertyID: number; unitID: number }>();
  const firstProperty = world.properties[0]?.name ?? "";
  world.properties.forEach((property, p) => {
    const propertyID = 100 + p;
    properties.push({
      propertyID,
      name: property.name,
      address: property.address,
      address2: null,
      city: "Springfield",
      stateID: "IL",
      postalCode: "62701",
      isActive: true,
      dateTimeModified: modifiedAt,
    });
    for (const label of property.units) {
      const unitID = 1000 + units.length;
      units.push({ unitID, propertyID, name: label, isActive: true, dateTimeModified: modifiedAt });
      unitIds.set(`${property.name}\n${label}`, { propertyID, unitID });
    }
  });
  const unitOf = (property: string | undefined, unit: string) => {
    const found = unitIds.get(`${property ?? firstProperty}\n${unit}`);
    if (!found) throw new Error(`fake Rentvine world has no unit ${unit}`);
    return found;
  };
  const contacts: FakeContact[] = [];
  const leases = new Map<number, FakeLease>();
  world.residents.forEach((resident, r) => {
    const contactID = 5000 + r;
    const words = resident.name.split(" ");
    contacts.push({
      contactID,
      name: resident.name,
      firstName: resident.firstName === undefined ? (words[0] ?? null) : resident.firstName,
      lastName: words.length > 1 ? (words.at(-1) ?? null) : null,
      email: resident.email ?? null,
      phone: resident.phone,
      isActive: true,
    });
    const { propertyID, unitID } = unitOf(resident.property, resident.unit);
    const lease = leases.get(unitID) ?? {
      leaseID: 7000 + leases.size,
      propertyID,
      unitID,
      primaryLeaseStatusID: 2,
      tenants: [],
      dateTimeModified: modifiedAt,
    };
    lease.tenants.push({
      leaseTenantID: 9000 + r,
      contactID,
      isPrimary: lease.tenants.length === 0,
      isCosigner: false,
      isActive: true,
      moveInDate: "2025-01-01",
      moveOutDate: null,
    });
    leases.set(unitID, lease);
  });
  const workOrders = world.openWorkOrders.map((order, w): FakeWorkOrder => {
    const { propertyID, unitID } = unitOf(order.property, order.unit);
    return {
      workOrderID: 20000 + w,
      workOrderNumber: String(105000 + w),
      propertyID,
      unitID,
      workOrderStatusID: 1,
      priorityID: order.priority === "emergency" ? 4 : order.priority === "urgent" ? 3 : 2,
      description: `<p>${escapeHtml(order.title)}</p><p>${escapeHtml(order.description)}</p>`,
      isInternal: false,
      isSharedWithTenant: true,
      vendorContactID: order.vendorAssigned ? 300 : null,
      dateTimeModified: modifiedAt,
    };
  });
  return {
    properties,
    units,
    contacts,
    leases: [...leases.values()],
    statuses: structuredClone(DEFAULT_STATUSES),
    workOrders,
  };
}

const flag = (value: boolean) => (value ? "1" : "0");

export class FakeRentvine {
  readonly app = new Hono();
  readonly requests: FakeRequest[] = [];
  world: RentvineWorld;
  credential: { accessKey: string; secret: string };
  now: string;
  /** The largest page Rentvine serves, whatever `pageSize` asks for. */
  pageSizeCap: number | null = null;
  ignorePage = false;
  nextPageHeader: string | null | undefined = undefined;
  private faults: Fault[] = [];
  private latencyMs = 0;

  constructor(opts: {
    world: RentvineWorld;
    credential: { accessKey: string; secret: string };
    now?: string;
  }) {
    this.world = opts.world;
    this.credential = opts.credential;
    this.now = opts.now ?? FAKE_EPOCH;
    this.routes();
  }

  fail(
    path: string,
    opts: { status: number; times?: number; retryAfter?: string; body?: unknown },
  ): void {
    this.faults.push({ path, times: 1, ...opts });
  }

  delay(ms: number): void {
    this.latencyMs = ms;
  }

  advance(ms: number): void {
    this.now = addToRentvineTime(this.now, ms);
  }

  touch(record: { dateTimeModified: string }): void {
    record.dateTimeModified = this.now;
  }

  requestCount(path?: string): number {
    return path === undefined
      ? this.requests.length
      : this.requests.filter((r) => r.path === path).length;
  }

  private routes(): void {
    const api = new Hono();
    api.use(async (c, next) => {
      const url = new URL(c.req.url);
      const path = url.pathname.replace(/^\/api\/manager/, "");
      const record: FakeRequest = { path, query: url.searchParams, status: 200 };
      this.requests.push(record);
      if (this.latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
      const expected = `Basic ${Buffer.from(`${this.credential.accessKey}:${this.credential.secret}`).toString("base64")}`;
      if (c.req.header("authorization") !== expected) {
        record.status = 401;
        return c.json({ error: "Unauthorized" }, 401);
      }
      const fault = this.faults.find((f) => f.path === path || f.path === "*");
      if (fault) {
        fault.times -= 1;
        if (fault.times <= 0) this.faults.splice(this.faults.indexOf(fault), 1);
        record.status = fault.status;
        const headers: Record<string, string> = fault.retryAfter
          ? { "retry-after": fault.retryAfter }
          : {};
        if (typeof fault.body === "string") {
          return new Response(fault.body, { status: fault.status, headers });
        }
        return new Response(JSON.stringify(fault.body ?? { error: "Injected failure" }), {
          status: fault.status,
          headers: { "content-type": "application/json", ...headers },
        });
      }
      await next();
      record.status = c.res.status;
    });

    api.get("/maintenance/work-order/statuses", (c) =>
      c.json(
        this.world.statuses.map((s, i) => ({
          workOrderStatus: {
            workOrderStatusID: String(s.workOrderStatusID),
            primaryWorkOrderStatusID: String(s.primaryWorkOrderStatusID),
            isSystemStatus: flag(s.isSystemStatus),
            name: s.name,
            orderIndex: String(i),
          },
        })),
      ),
    );

    api.get("/properties/export", (c) => {
      const rows = this.world.properties
        .filter((p) => this.matchesExport(c.req.query(), p.isActive, p.dateTimeModified))
        .map((p) => ({ property: this.exportProperty(p), portfolio: this.portfolio() }));
      return c.json(this.page(c.req.query(), rows, 25).items);
    });

    api.get("/properties/units/export", (c) => {
      const rows = this.world.units
        .filter((u) => this.matchesExport(c.req.query(), u.isActive, u.dateTimeModified))
        .map((u) => ({
          property: this.exportPropertyById(u.propertyID),
          unit: this.exportUnit(u),
        }));
      return c.json(this.page(c.req.query(), rows, 25).items);
    });

    api.get("/leases/export", (c) => {
      const query = c.req.query();
      const statuses = c.req.queries("primaryLeaseStatusIDs[]")?.map(Number);
      const ids = c.req.queries("leaseIDs[]")?.map(Number);
      const rows = this.world.leases
        .filter((l) => !statuses || statuses.includes(l.primaryLeaseStatusID))
        .filter((l) => !ids || ids.includes(l.leaseID))
        .filter((l) => this.matchesExport(query, undefined, l.dateTimeModified))
        .map((l) => this.exportLease(l));
      return c.json(this.page(query, rows, 25).items);
    });

    api.get("/leases/:leaseID/tenants", (c) => {
      const lease = this.world.leases.find((l) => String(l.leaseID) === c.req.param("leaseID"));
      if (!lease) return c.json({ error: `Lease ${c.req.param("leaseID")}: Access Denied` }, 400);
      const isActive = c.req.query("isActive");
      return c.json(
        lease.tenants
          .filter((t) => isActive === undefined || flag(t.isActive) === isActive)
          .map((t) => ({
            leaseTenant: {
              leaseTenantID: String(t.leaseTenantID),
              leaseID: String(lease.leaseID),
              contactID: String(t.contactID),
              isPrimary: flag(t.isPrimary),
              isCosigner: flag(t.isCosigner),
              isActive: flag(t.isActive),
              moveInDate: t.moveInDate,
              moveOutDate: t.moveOutDate,
              leaseTenantCashCardID: null,
            },
            contact: this.leaseTenantContact(this.contact(t.contactID)),
          })),
      );
    });

    api.get("/tenants", (c) => {
      const isActive = c.req.query("isActive") ?? "1";
      const rows = this.world.contacts
        .filter((t) => flag(t.isActive) === isActive)
        .map((t) => ({ contact: this.tenantContact(t) }));
      const { items, headers } = this.page(c.req.query(), rows, 15);
      return c.json(items, 200, headers);
    });

    api.get("/tenants/:contactID", (c) => {
      const contact = this.world.contacts.find(
        (t) => String(t.contactID) === c.req.param("contactID"),
      );
      if (!contact) return c.json({ error: `Tenant ${c.req.param("contactID")} not found` }, 400);
      return c.json({ contact: this.tenantContact(contact) });
    });

    api.get("/maintenance/work-orders", (c) => {
      const statusID = c.req.query("workOrderStatusID");
      const rows = this.world.workOrders
        .filter((w) => statusID === undefined || String(w.workOrderStatusID) === statusID)
        .map((w) => ({ workOrder: this.workOrder(w), contact: this.vendor(w.vendorContactID) }));
      const { items, headers } = this.page(c.req.query(), rows, 15);
      return c.json(items, 200, headers);
    });

    api.get("/maintenance/work-orders/:workOrderID", (c) => {
      const id = c.req.param("workOrderID");
      const order = this.world.workOrders.find((w) => String(w.workOrderID) === id);
      if (!order) return c.json({ error: `Work Order ${id} not found` }, 400);
      return c.json({ workOrder: this.workOrder(order), schedulingStatusID: 1 });
    });

    this.app.route("/api/manager", api);
  }

  private matchesExport(
    query: Record<string, string>,
    isActive: boolean | undefined,
    modified: string,
  ): boolean {
    if (query.isActive !== undefined && isActive !== undefined) {
      if ((query.isActive === "1" || query.isActive === "true") !== isActive) return false;
    }
    if (query.dateTimeModifiedMin !== undefined && modified < query.dateTimeModifiedMin) {
      return false;
    }
    if (query.dateTimeModifiedMax !== undefined && modified > query.dateTimeModifiedMax) {
      return false;
    }
    return true;
  }

  private page<T>(
    query: Record<string, string>,
    rows: T[],
    defaultSize: number,
  ): { items: T[]; headers: Record<string, string> } {
    const page = this.ignorePage ? 1 : Math.max(1, Number(query.page ?? 1) || 1);
    const asked = Math.max(1, Number(query.pageSize ?? defaultSize) || defaultSize);
    const size = Math.min(asked, this.pageSizeCap ?? asked);
    const totalPages = Math.max(1, Math.ceil(rows.length / size));
    const headers: Record<string, string> = {
      "pagination-page-size": String(size),
      "pagination-total-items": String(rows.length),
      "pagination-total-pages": String(totalPages),
      "pagination-current-page": String(page),
      "pagination-next-page": page < totalPages ? String(page + 1) : "null",
      "pagination-before-page": page > 1 ? String(page - 1) : "null",
      "pagination-first-page": "1",
      "pagination-last-page": String(totalPages),
    };
    if (this.nextPageHeader === null) delete headers["pagination-next-page"];
    else if (this.nextPageHeader !== undefined) {
      headers["pagination-next-page"] = this.nextPageHeader;
    }
    return { items: rows.slice((page - 1) * size, page * size), headers };
  }

  private contact(contactID: number): FakeContact {
    const contact = this.world.contacts.find((t) => t.contactID === contactID);
    if (!contact) throw new Error(`fake Rentvine world has no contact ${contactID}`);
    return contact;
  }

  private portfolio() {
    return {
      portfolioID: 59,
      name: "Fake Portfolio",
      isActive: true,
      reserveAmount: 0,
      owners: [],
    };
  }

  private exportProperty(p: FakeProperty) {
    return {
      propertyID: p.propertyID,
      propertyTypeID: 2,
      isMultiUnit: true,
      isActive: p.isActive,
      name: p.name,
      countryID: "US",
      address: p.address,
      address2: p.address2,
      city: p.city,
      stateID: p.stateID,
      postalCode: p.postalCode,
      groups: [],
      dateTimeCreated: FAKE_EPOCH,
      dateTimeModified: p.dateTimeModified,
    };
  }

  private exportPropertyById(propertyID: number) {
    const property = this.world.properties.find((p) => p.propertyID === propertyID);
    if (!property) throw new Error(`fake Rentvine world has no property ${propertyID}`);
    return this.exportProperty(property);
  }

  private exportUnit(u: FakeUnit) {
    const property = this.world.properties.find((p) => p.propertyID === u.propertyID);
    return {
      unitID: u.unitID,
      isActive: u.isActive,
      name: u.name,
      address: property?.address ?? null,
      address2: null,
      city: property?.city ?? null,
      stateID: property?.stateID ?? null,
      postalCode: property?.postalCode ?? null,
      rent: 1450,
      beds: 2,
      dateTimeCreated: FAKE_EPOCH,
      dateTimeModified: u.dateTimeModified,
    };
  }

  private exportLease(l: FakeLease) {
    const unit = this.world.units.find((u) => u.unitID === l.unitID);
    return {
      lease: {
        leaseID: l.leaseID,
        code: `L-${l.leaseID}`,
        propertyID: l.propertyID,
        unitID: l.unitID,
        primaryLeaseStatusID: l.primaryLeaseStatusID,
        leaseStatusID: l.primaryLeaseStatusID,
        moveInDate: "2025-01-01",
        tenants: l.tenants.map((t) => {
          const contact = this.contact(t.contactID);
          return {
            name: contact.name,
            email: contact.email,
            phone: contact.phone,
            isActive: contact.isActive,
            contactID: contact.contactID,
          };
        }),
        dateTimeCreated: FAKE_EPOCH,
        dateTimeModified: l.dateTimeModified,
      },
      balances: {
        unpaidTotalAmount: 1450,
        unpaidRentAmount: 1450,
        pastDueTotalAmount: 0,
        pastDueRentAmount: 0,
      },
      unpaidCharges: {
        amount: 1450,
        isRent: true,
        amountPaid: 0,
        accountName: "Rent",
        isOverdue: false,
      },
      property: this.exportPropertyById(l.propertyID),
      unit: unit ? this.exportUnit(unit) : null,
      portfolio: this.portfolio(),
    };
  }

  private leaseTenantContact(t: FakeContact) {
    return {
      contactID: String(t.contactID),
      contactTypeID: "2",
      name: t.name,
      email: t.email,
      phone: t.phone,
      birthDate: null,
      hasPortalAccess: 0,
      hasPortalInvitation: 0,
      hasApplicantUser: 0,
    };
  }

  private tenantContact(t: FakeContact) {
    return {
      contactID: String(t.contactID),
      contactTypeID: "2",
      name: t.name,
      firstName: t.firstName,
      middleName: null,
      lastName: t.lastName,
      email: t.email,
      phone: t.phone,
      isActive: flag(t.isActive),
      payoutTypeID: "2",
      achIsCorporateAccount: "0",
      holdPayments: "0",
      preventConsolidatedPayments: "0",
      isFromImport: "0",
      dateTimeCreated: FAKE_EPOCH,
      dateTimeModified: FAKE_EPOCH,
      contactType: "Tenant",
    };
  }

  private workOrder(w: FakeWorkOrder) {
    const status = this.world.statuses.find((s) => s.workOrderStatusID === w.workOrderStatusID);
    return {
      workOrderID: String(w.workOrderID),
      workOrderNumber: w.workOrderNumber,
      isInternal: flag(w.isInternal),
      propertyID: w.propertyID === null ? null : String(w.propertyID),
      unitID: w.unitID === null ? null : String(w.unitID),
      leaseID: null,
      vendorContactID: w.vendorContactID === null ? null : String(w.vendorContactID),
      primaryWorkOrderStatusID: String(status?.primaryWorkOrderStatusID ?? 2),
      workOrderStatusID: String(w.workOrderStatusID),
      priorityID: String(w.priorityID),
      sourceTypeID: "5",
      isOwnerApproved: "0",
      isVacant: "0",
      description: w.description,
      isSharedWithTenant: flag(w.isSharedWithTenant),
      isSharedWithOwner: "0",
      isNew: "1",
      portfolioID: "59",
      createdByUserID: "1",
      dateTimeCreated: FAKE_EPOCH,
      modifiedByUserID: "1",
      dateTimeModified: w.dateTimeModified,
      orderIndex: "0",
    };
  }

  private vendor(vendorContactID: number | null) {
    if (vendorContactID === null) {
      return {
        contactID: null,
        name: null,
        firstName: null,
        lastName: null,
        email: null,
        phone: null,
        isActive: null,
      };
    }
    return {
      contactID: String(vendorContactID),
      name: "Fake Plumbing Co",
      firstName: null,
      lastName: null,
      email: "vendor@example.com",
      phone: "+18435550190",
      isActive: "1",
    };
  }
}

export async function serveFakeRentvine(
  fake: FakeRentvine,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = serve({ fetch: fake.app.fetch, port: 0, hostname: "127.0.0.1" });
  if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/api/manager`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if ("closeAllConnections" in server) server.closeAllConnections();
      }),
  };
}
