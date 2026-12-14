import { readFileSync } from "node:fs";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { AppFolioConnector } from "../../src/integrations/pms/connectors/appfolio/connector.js";
import {
  nextPath,
  parsePage,
  verifyTenant,
} from "../../src/integrations/pms/connectors/appfolio/wire.js";
import { createConnectorRegistry } from "../../src/integrations/pms/registry.js";
import type { MirroredEntity } from "../../src/integrations/pms/types.js";

const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/appfolio/snapshot.json", import.meta.url), "utf8"),
);
const connector = new AppFolioConnector();
const credential = {
  clientId: "test-client",
  clientSecret: "test-secret",
  experimental: true as const,
  grant: "plus" as const,
};

describe("experimental AppFolio connector", () => {
  it("verifies a single current tenant and fails closed for ambiguous occupancy", () => {
    const row = fixture.resident.data[0];
    const input = { residentExternalId: "t1", unitExternalId: "u1", name: "Avery Quinn" };
    const page = (rows: unknown[], next: string | null = null) => ({
      data: rows,
      next_page_path: next,
    });
    expect(verifyTenant(page([row]), input)).toBe(true);
    for (const change of [
      { Id: "different" },
      { UnitId: "other" },
      { OccupancyId: null },
      { Status: "Past" },
      { Status: "Notice" },
      { TenantType: "Co-signer" },
      { HiddenAt: "2025-01-01" },
      { MoveInOn: null },
      { MoveInOn: "2999-01-01" },
      { MoveOutOn: "2000-01-01" },
      { FirstName: "Different" },
      { FirstName: null },
      { LastName: null },
      { MiddleName: "Different" },
      { MiddleName: undefined },
      { Status: undefined },
    ])
      expect(verifyTenant(page([{ ...row, ...change }]), input)).toBe(false);
    expect(verifyTenant(page([]), input)).toBe(false);
    expect(verifyTenant(page([row, row]), input)).toBe(false);
    expect(verifyTenant(page([row], "/next"), input)).toBe(false);
  });
  it("uses an authenticated filtered tenant point lookup", async () => {
    let url = "";
    const fetchImpl = (async (request: URL) => {
      url = String(request);
      return Response.json(fixture.resident);
    }) as typeof fetch;
    const ctx = {
      accountRef: "dev-123",
      credential,
      log: pino({ level: "silent" }),
      signal: new AbortController().signal,
      fetchImpl,
    };
    expect(
      await connector.verifyResident(ctx, {
        residentExternalId: "t1",
        unitExternalId: "u1",
        name: "Avery Quinn",
      }),
    ).toBe(true);
    expect(new URL(url).searchParams.get("filters[Id]")).toBe("t1");
    const unauthorized = {
      ...ctx,
      fetchImpl: (async () => Response.json({}, { status: 401 })) as typeof fetch,
    };
    await expect(
      connector.verifyResident(unauthorized, {
        residentExternalId: "t1",
        unitExternalId: "u1",
        name: "Avery Quinn",
      }),
    ).rejects.toMatchObject({ kind: "auth" });
  });
  it("registers only snapshots and no writes, with explicit opt-in", () => {
    expect(createConnectorRegistry().get("appfolio")).toBeDefined();
    expect(connector.capabilities.write).toEqual({});
    expect(connector.capabilities.mirror.work_order).toBeUndefined();
    expect(
      Object.values(connector.capabilities.mirror).every((c) => c.feed.kind === "snapshot"),
    ).toBe(true);
    expect(() => connector.parseCredential({ clientId: "a", clientSecret: "b" })).toThrow();
    expect(connector.parseCredential(credential)).toEqual(credential);
    expect(connector.parseCredential({ ...credential, grant: "max" }).grant).toBe("max");
    expect(() => connector.parseCredential({ ...credential, grant: "core" })).toThrow();
  });
  it("maps synthetic fixtures for every entity", () => {
    for (const entity of ["property", "unit", "resident"] as MirroredEntity[]) {
      expect(parsePage(entity, fixture[entity]).records).toHaveLength(1);
    }
    expect(parsePage("resident", fixture.resident).records[0]).toMatchObject({
      externalId: "t1",
      unitExternalId: "u1",
      firstName: "Avery",
    });
    expect(() => parsePage("work_order", {})).toThrow();
  });
  it("leaves the first name empty when AppFolio has none, rather than take it from the full name", () => {
    const row = fixture.resident.data[0];
    expect(
      parsePage("resident", { data: [{ ...row, FirstName: null }], next_page_path: null })
        .records[0],
    ).toMatchObject({ externalId: "t1", firstName: null });
  });
  it("keeps tenant identity stable across occupancy changes without composite collisions", () => {
    const row = fixture.resident.data[0];
    const first = parsePage("resident", {
      data: [{ ...row, Id: "b:c", OccupancyId: "a" }],
      next_page_path: null,
    }).records[0];
    const renewed = parsePage("resident", {
      data: [{ ...row, Id: "b:c", OccupancyId: "a:b", UnitId: "u2" }],
      next_page_path: null,
    }).records[0];
    const other = parsePage("resident", {
      data: [{ ...row, Id: "c", OccupancyId: "a:b" }],
      next_page_path: null,
    }).records[0];
    expect(first?.externalId).toBe(renewed?.externalId);
    expect(renewed?.externalId).not.toBe(other?.externalId);
    expect(renewed).toMatchObject({ unitExternalId: "u2" });
  });
  it("fails closed for missing and unknown occupancy and ignores past tenants", () => {
    const row = fixture.resident.data[0];
    for (const change of [
      { Status: "Mystery" },
      { Status: null },
      { Status: "Notice" },
      { Status: "Evict" },
      { TenantType: undefined },
      { TenantType: "Unknown" },
      { OccupancyId: null },
      { UnitId: null },
      { HiddenAt: undefined },
      { MoveOutOn: undefined },
      { MoveOutOn: "2025-02-30" },
    ]) {
      expect(() =>
        parsePage("resident", { data: [{ ...row, ...change }], next_page_path: null }),
      ).toThrow();
    }
    expect(
      parsePage("resident", { data: [{ ...row, Status: "Past" }], next_page_path: null }).records,
    ).toEqual([]);
    expect(
      parsePage("resident", { data: [{ ...row, TenantType: "Co-signer" }], next_page_path: null })
        .records,
    ).toEqual([]);
  });
  it("omits a past resident on the next complete snapshot for reconciliation", async () => {
    let status = "Current";
    const fetchImpl = (async () =>
      Response.json({
        data: [{ ...fixture.resident.data[0], Status: status }],
        next_page_path: null,
      })) as typeof fetch;
    const ctx = {
      accountRef: "dev-123",
      credential,
      log: pino({ level: "silent" }),
      signal: new AbortController().signal,
      fetchImpl,
    };
    const snapshot = async () => {
      const pages = [];
      for await (const page of connector.pull(ctx, "resident")) pages.push(page);
      return pages;
    };
    expect((await snapshot())[0]?.records).toHaveLength(1);
    status = "Past";
    expect((await snapshot())[0]).toEqual({ records: [], deleted: [], cursor: null });
    expect(connector.capabilities.mirror.resident?.deletes).toBe("absence_in_snapshot");
  });
  it.each([401, 429])("classifies HTTP %s without leaking credentials", async (status) => {
    const fetchImpl = (async () =>
      Response.json({}, { status, headers: { "retry-after": "0" } })) as typeof fetch;
    const ctx = {
      accountRef: "dev-123",
      credential,
      log: pino({ level: "silent" }),
      signal: new AbortController().signal,
      fetchImpl,
    };
    const consume = async () => {
      for await (const _page of connector.pull(ctx, "property")) {
      }
    };
    await expect(consume()).rejects.toMatchObject({
      kind: status === 401 ? "auth" : "rate_limited",
    });
  });
  it("uses fixed host and Basic auth, refuses malicious pagination", async () => {
    const calls: { url: string; headers: Headers }[] = [];
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      calls.push({ url: String(url), headers: new Headers(init.headers) });
      return Response.json({ ...fixture.property, next_page_path: "https://evil.example/steal" });
    }) as typeof fetch;
    const ctx = {
      accountRef: "dev-123",
      credential,
      log: pino({ level: "silent" }),
      signal: new AbortController().signal,
      fetchImpl,
    };
    const consume = async () => {
      for await (const _page of connector.pull(ctx, "property")) {
      }
    };
    await expect(consume()).rejects.toThrow("unsafe pagination");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain("https://api.appfolio.com/api/v0/properties?");
    expect(calls[0]?.headers.get("x-appfolio-developer-id")).toBe("dev-123");
    expect(calls[0]?.headers.get("authorization")).toBe(
      `Basic ${Buffer.from("test-client:test-secret").toString("base64")}`,
    );
  });
  it("rejects continuations that omit, duplicate, or narrow the snapshot filter", () => {
    for (const next of [
      "/api/v0/tenants?page%5Bnumber%5D=2",
      "/api/v0/tenants?filters%5BLastUpdatedAtFrom%5D=2025-01-01T00%3A00%3A00Z&page%5Bnumber%5D=2",
      "/api/v0/tenants?filters%5BLastUpdatedAtFrom%5D=1900-01-01T00%3A00%3A00Z&filters%5BStatus%5D=Past&page%5Bnumber%5D=2",
      "/api/v0/tenants?filters%5BLastUpdatedAtFrom%5D=1900-01-01T00%3A00%3A00Z&filters%5BLastUpdatedAtFrom%5D=1900-01-01T00%3A00%3A00Z&page%5Bnumber%5D=2",
    ]) {
      expect(() => nextPath("/tenants", next)).toThrow("snapshot filter");
    }
  });

  it("walks a relative next path and propagates later failures without completing the pull", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: URL) => {
      urls.push(String(url));
      if (urls.length === 1)
        return Response.json({
          ...fixture.property,
          next_page_path:
            "/api/v0/properties?filters%5BLastUpdatedAtFrom%5D=1900-01-01T00%3A00%3A00Z&page%5Bnumber%5D=2",
        });
      return Response.json({}, { status: 403 });
    }) as typeof fetch;
    const ctx = {
      accountRef: "dev-123",
      credential,
      log: pino({ level: "silent" }),
      signal: new AbortController().signal,
      fetchImpl,
    };
    const consume = async () => {
      for await (const _page of connector.pull(ctx, "property")) {
      }
    };
    await expect(consume()).rejects.toMatchObject({ kind: "auth" });
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("page%5Bnumber%5D=2");
  });
  it("completes a two-page snapshot and rejects a pagination cycle", async () => {
    let calls = 0;
    let cycle = false;
    const fetchImpl = (async () => {
      calls++;
      return Response.json({
        data: [{ ...fixture.property.data[0], Id: `p${calls}` }],
        next_page_path:
          calls % 2 === 1 || cycle
            ? "/api/v0/properties?filters%5BLastUpdatedAtFrom%5D=1900-01-01T00%3A00%3A00Z&page%5Bnumber%5D=2"
            : null,
      });
    }) as typeof fetch;
    const ctx = {
      accountRef: "dev-123",
      credential,
      log: pino({ level: "silent" }),
      signal: new AbortController().signal,
      fetchImpl,
    };
    const consume = async () => {
      const pages = [];
      for await (const page of connector.pull(ctx, "property")) pages.push(page);
      return pages;
    };
    expect(await consume()).toHaveLength(2);
    calls = 0;
    cycle = true;
    await expect(consume()).rejects.toThrow("snapshot filter");
  });
  it("rejects duplicate resident IDs across pages", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return Response.json({
        data: [
          {
            ...fixture.resident.data[0],
            OccupancyId: `occupancy-${calls}`,
            Status: calls === 2 ? "Past" : "Current",
          },
        ],
        next_page_path:
          calls === 1
            ? "/api/v0/tenants?filters%5BLastUpdatedAtFrom%5D=1900-01-01T00%3A00%3A00Z&page%5Bnumber%5D=2"
            : null,
      });
    }) as typeof fetch;
    const ctx = {
      accountRef: "dev-123",
      credential,
      log: pino({ level: "silent" }),
      signal: new AbortController().signal,
      fetchImpl,
    };
    const consume = async () => {
      for await (const _page of connector.pull(ctx, "resident")) {
      }
    };
    await expect(consume()).rejects.toThrow("duplicate record ID");
  });
});
