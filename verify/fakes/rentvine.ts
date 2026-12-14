import { timingSafeEqual } from "node:crypto";
import type { Json } from "./server.js";

export const RENTVINE_ACCOUNT = "verify-maple-court";
export const RENTVINE_HOST = `${RENTVINE_ACCOUNT}.rentvine.com`;
export const RENTVINE_CREDENTIAL = {
  accessKey: "verify-rentvine-access-1170",
  secret: "verify-rentvine-secret",
};
export const RENTVINE_ROTATED = {
  accessKey: "verify-rentvine-access-2270",
  secret: "verify-rentvine-rotated-secret",
};

const authorization = ({ accessKey, secret }: typeof RENTVINE_CREDENTIAL) =>
  Buffer.from(`Basic ${Buffer.from(`${accessKey}:${secret}`).toString("base64")}`);
const initialAuth = authorization(RENTVINE_CREDENTIAL);
const rotatedAuth = authorization(RENTVINE_ROTATED);
const unexpectedPath = "/unrecognized-rentvine-request";
const manager = "/api/manager";
const statuses = "/maintenance/work-order/statuses";
const paginatedFeeds = new Set([
  "/properties/export",
  "/properties/units/export",
  "/tenants",
  "/leases/export",
  "/maintenance/work-orders",
]);
const memberRoute = "/leases/501/tenants";
const tenantRoute = "/tenants/601";
const modified = "2026-03-02 12:00:00";
const contact = { contactID: "601", firstName: "Mara", name: "Mara Ellis" };

function lifecycleFeed(route: string, rotated: boolean): Json {
  switch (route) {
    case "/properties/export":
      return [
        {
          property: {
            propertyID: "301",
            isActive: "1",
            name: rotated ? "Lakeview West" : "Lakeview Court",
            address: "340 Cedar Avenue",
            city: "Springfield",
            stateID: "IL",
            postalCode: "62701",
            dateTimeModified: modified,
          },
        },
      ];
    case "/properties/units/export":
      return [
        {
          property: { propertyID: "301" },
          unit: {
            unitID: "401",
            isActive: "1",
            name: "7A",
            dateTimeModified: modified,
          },
        },
      ];
    case "/tenants":
      return [{ contact }];
    case "/leases/export":
      return [
        {
          lease: {
            leaseID: "501",
            unitID: "401",
            primaryLeaseStatusID: "2",
            dateTimeModified: modified,
            tenants: [{ contactID: "601", isActive: "1" }],
          },
        },
      ];
    case memberRoute:
      return [{ leaseTenant: { contactID: "601", isCosigner: "0", isActive: "1" }, contact }];
    case tenantRoute:
      return { contact };
    case "/maintenance/work-orders": {
      const shared = {
        propertyID: "301",
        unitID: "401",
        primaryWorkOrderStatusID: "1",
        isSharedWithTenant: "1",
      };
      return [
        {
          workOrder: {
            ...shared,
            workOrderID: "701",
            workOrderNumber: "123",
            isInternal: "0",
            description: "Replace a hall light",
          },
        },
        {
          workOrder: {
            ...shared,
            workOrderID: "702",
            workOrderNumber: "124",
            description: "Repair a stair light",
          },
        },
      ];
    }
    default:
      return [];
  }
}

export function rentvineResponse(
  method: string,
  host: string | undefined,
  target: string,
  supplied: string | undefined,
  lifecycle = false,
): { status: number; body: Json; path: string; unexpected?: true; rotated?: true } {
  if (!target.startsWith("/") || target.startsWith("//") || target.includes("#"))
    return {
      status: 404,
      body: { error: "unexpected fake request" },
      path: unexpectedPath,
      unexpected: true,
    };
  const path = target.split("?", 1)[0] ?? "";
  const route = path.slice(manager.length);
  const single = lifecycle && (route === memberRoute || route === tenantRoute);
  const paginated = paginatedFeeds.has(route);
  if (
    method !== "GET" ||
    host !== RENTVINE_HOST ||
    !path.startsWith(`${manager}/`) ||
    (route !== statuses && !paginated && !single)
  )
    return {
      status: 404,
      body: { error: "unexpected fake request" },
      path: unexpectedPath,
      unexpected: true,
    };
  const header = Buffer.from(supplied ?? "");
  const matches = (candidate: Buffer) =>
    header.length === candidate.length && timingSafeEqual(header, candidate);
  const rotated = lifecycle && matches(rotatedAuth);
  const query = new URLSearchParams(target.slice(path.length));
  const page = lifecycle && query.get("page") === "2" ? "2" : "1";
  const expectedQuery = new URLSearchParams(paginated ? { page, pageSize: "100" } : {});
  if (route === memberRoute) expectedQuery.set("isActive", "1");
  if (route === "/maintenance/work-orders") expectedQuery.set("workOrderStatusID", "31");
  if (route === "/leases/export" && !rotated) expectedQuery.set("primaryLeaseStatusIDs[]", "2");
  if (
    rotated &&
    ["/leases/export", "/properties/export", "/properties/units/export"].includes(route)
  )
    expectedQuery.set("dateTimeModifiedMin", "2026-03-01 12:00:00");
  expectedQuery.sort();
  query.sort();
  if (query.toString() !== expectedQuery.toString())
    return { status: 400, body: { error: "unexpected fake query" }, path, unexpected: true };
  if (!rotated && !matches(initialAuth))
    return { status: 401, body: { error: "fixture rejected credentials" }, path };
  if (route === statuses)
    return {
      status: 200,
      path,
      ...(rotated && { rotated: true }),
      body: [
        {
          workOrderStatus: { workOrderStatusID: "31", primaryWorkOrderStatusID: "1", name: "Open" },
        },
      ],
    };
  return {
    status: 200,
    body: lifecycle && page === "1" ? lifecycleFeed(route, rotated) : [],
    path,
    ...(rotated && { rotated: true }),
  };
}
