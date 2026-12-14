import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { BuildiumConnector } from "../../src/integrations/pms/connectors/buildium/connector.js";
import { createConnectorRegistry } from "../../src/integrations/pms/registry.js";
import type { ConnectorContext, PullPage } from "../../src/integrations/pms/types.js";

const connector = new BuildiumConnector({ minIntervalMs: 0, pageSize: 1 });
const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`../fixtures/buildium/${name}.json`, import.meta.url), "utf8"));
const data: Record<string, unknown[]> = {
  "/v1/rentals": [{ Id: 1, Name: "House", Address: { AddressLine1: "1 Main" } }],
  "/v1/rentals/units": [{ Id: 2, PropertyId: 1, UnitNumber: "A" }],
  "/v1/leases": [fixture("lease")],
  "/v1/leases/tenants": [fixture("tenant")],
};
function context(
  rows: Record<string, unknown[]> = data,
): ConnectorContext<{ clientId: string; clientSecret: string; experimental: true }> {
  return {
    accountRef: "sandbox",
    credential: { clientId: "id", clientSecret: "secret", experimental: true },
    signal: new AbortController().signal,
    log: {} as ConnectorContext["log"],
    fetchImpl: async (input, init) => {
      expect(new Headers(init?.headers).get("x-buildium-client-id")).toBe("id");
      expect(new Headers(init?.headers).get("x-buildium-client-secret")).toBe("secret");
      const url = new URL(String(input));
      const all = rows[url.pathname] ?? [];
      const offset = Number(url.searchParams.get("offset"));
      const limit = Number(url.searchParams.get("limit"));
      return Response.json(all.slice(offset, offset + limit), {
        headers: { "x-total-count": String(all.length) },
      });
    },
  };
}
async function records(ctx: ReturnType<typeof context>, entity: "property" | "unit" | "resident") {
  const all = [];
  for await (const page of connector.pull(ctx, entity, "full", null)) all.push(...page.records);
  return all;
}
describe("Buildium read connector", () => {
  it("requires explicit experimental opt-in", () => {
    const value = { clientId: "id", clientSecret: "secret" };
    expect(() => connector.parseCredential(value)).toThrow("experimental: true");
    expect(() => connector.parseCredential({ ...value, experimental: false })).toThrow(
      "experimental: true",
    );
    expect(connector.parseCredential({ ...value, experimental: true })).toEqual({
      ...value,
      experimental: true,
    });
  });
  it("prioritizes four simultaneous authorizations over concurrent sync within one credential budget", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-08T00:00:00Z"));
    try {
      const paced = new BuildiumConnector({ pageSize: 1 });
      const ctx = context();
      ctx.credential.clientId = "paced-concurrency-fixture";
      const requests: { path: string; time: number }[] = [];
      ctx.fetchImpl = async (input) => {
        const url = new URL(String(input));
        requests.push({ path: url.pathname, time: Date.now() });
        if (url.pathname === "/v1/rentals") {
          const offset = Number(url.searchParams.get("offset"));
          return Response.json([{ Id: offset + 1, Name: "Home" }], {
            headers: { "x-total-count": "3" },
          });
        }
        const tenantId = Number(url.pathname.split("/").at(-1));
        return Response.json(
          url.pathname.includes("/tenants/")
            ? { ...fixture("tenant"), Id: tenantId }
            : { ...fixture("lease"), CurrentTenants: [4, 5, 6, 7].map((Id) => ({ Id })) },
        );
      };
      const sync = (async () => {
        for await (const _ of paced.pull(ctx, "property", "full", null)) {
        }
      })();
      const auth = [4, 5, 6, 7].map((id) =>
        paced.verifyResident(ctx, {
          residentExternalId: String(id),
          unitExternalId: "2",
          name: "Ada Smith",
        }),
      );
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await Promise.all(auth)).toEqual([true, true, true, true]);
      await sync;
      expect(requests).toHaveLength(11);
      const firstSync = requests.findIndex((item) => item.path === "/v1/rentals");
      const secondSync = requests.findIndex(
        (item, i) => i > firstSync && item.path === "/v1/rentals",
      );
      expect(firstSync).toBe(0);
      expect(secondSync).toBe(9);
      for (let i = 1; i < requests.length; i++)
        expect((requests[i]?.time ?? 0) - (requests[i - 1]?.time ?? 0)).toBeGreaterThanOrEqual(150);
      expect((requests[8]?.time ?? 0) - (requests[0]?.time ?? 0)).toBeLessThan(3_000);
    } finally {
      vi.useRealTimers();
    }
  });
  it("isolates credentials and removes expired authorizations from a busy queue", async () => {
    const paced = new BuildiumConnector({ minIntervalMs: 0 });
    const busy = context();
    busy.credential.clientId = "paced-busy-fixture";
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    busy.fetchImpl = async () => {
      await gate;
      return Response.json([], { headers: { "x-total-count": "0" } });
    };
    const sync = paced.verify(busy);
    const controller = new AbortController();
    const waiting = { ...busy, signal: controller.signal };
    const auth = paced.verifyResident(waiting, {
      residentExternalId: "4",
      unitExternalId: "2",
      name: "Ada Smith",
    });
    const rejected = expect(auth).rejects.toThrow();
    const other = context();
    other.credential.clientId = "paced-other-fixture";
    other.fetchImpl = async () => Response.json([], { headers: { "x-total-count": "0" } });
    await expect(paced.verify(other)).resolves.toBeUndefined();
    controller.abort();
    await rejected;
    release();
    await sync;
  });
  it("bounds queued requests and fails closed under sustained overload", async () => {
    const paced = new BuildiumConnector({ minIntervalMs: 0 });
    const busy = context();
    busy.credential.clientId = "paced-overload-fixture";
    let release: () => void = () => undefined;
    let started = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    busy.fetchImpl = async () => {
      started = true;
      await gate;
      return Response.json([], { headers: { "x-total-count": "0" } });
    };
    const sync = paced.verify(busy);
    await vi.waitFor(() => expect(started).toBe(true));
    const controller = new AbortController();
    const waiting = { ...busy, signal: controller.signal };
    let failed = 0;
    const authorizations = Array.from({ length: 65 }, () =>
      paced
        .verifyResident(waiting, {
          residentExternalId: "4",
          unitExternalId: "2",
          name: "Ada Smith",
        })
        .catch(() => {
          failed++;
          return false;
        }),
    );
    await vi.waitFor(() => expect(failed).toBe(1));
    controller.abort();
    expect(await Promise.all(authorizations)).toEqual(Array.from({ length: 65 }, () => false));
    release();
    await sync;
  });
  it.each([
    { tenant: { Id: 9 }, lease: fixture("lease"), name: "Ada Smith" },
    {
      tenant: { ...fixture("tenant"), FirstName: "Different" },
      lease: fixture("lease"),
      name: "Ada Smith",
    },
    { tenant: { ...fixture("tenant"), Leases: null }, lease: fixture("lease"), name: "Ada Smith" },
    {
      tenant: { ...fixture("tenant"), Leases: [fixture("lease"), fixture("lease")] },
      lease: fixture("lease"),
      name: "Ada Smith",
    },
    {
      tenant: {
        ...fixture("tenant"),
        Leases: Array.from({ length: 1001 }, (_, i) => ({ ...fixture("lease"), Id: i + 1 })),
      },
      lease: fixture("lease"),
      name: "Ada Smith",
    },
    { tenant: fixture("tenant"), lease: { ...fixture("lease"), Id: 8 }, name: "Ada Smith" },
    { tenant: fixture("tenant"), lease: { ...fixture("lease"), UnitId: 7 }, name: "Ada Smith" },
    {
      tenant: fixture("tenant"),
      lease: { ...fixture("lease"), LeaseStatus: "Past" },
      name: "Ada Smith",
    },
    {
      tenant: fixture("tenant"),
      lease: { ...fixture("lease"), LeaseStatus: "unknown" },
      name: "Ada Smith",
    },
    {
      tenant: fixture("tenant"),
      lease: { ...fixture("lease"), CurrentTenants: null },
      name: "Ada Smith",
    },
    {
      tenant: fixture("tenant"),
      lease: { ...fixture("lease"), LeaseFromDate: "2020-02-30" },
      name: "Ada Smith",
    },
    {
      tenant: fixture("tenant"),
      lease: { ...fixture("lease"), LeaseToDate: "2020-01-01" },
      name: "Ada Smith",
    },
    {
      tenant: fixture("tenant"),
      lease: { ...fixture("lease"), LeaseToDate: "" },
      name: "Ada Smith",
    },
    {
      tenant: { ...fixture("tenant"), Leases: [{ ...fixture("lease"), LeaseToDate: "" }] },
      lease: fixture("lease"),
      name: "Ada Smith",
    },
    {
      tenant: { ...fixture("tenant"), Leases: [fixture("lease"), { ...fixture("lease"), Id: 5 }] },
      lease: fixture("lease"),
      name: "Ada Smith",
    },
  ])(
    "fails closed for malformed, stale or ambiguous point reads",
    async ({ tenant, lease, name }) => {
      const ctx = context();
      ctx.fetchImpl = async (input) =>
        Response.json(new URL(String(input)).pathname.endsWith("/tenants/4") ? tenant : lease);
      await expect(
        connector.verifyResident(ctx, { residentExternalId: "4", unitExternalId: "2", name }),
      ).resolves.toBe(false);
    },
  );
  it("rejects incomplete resident snapshots instead of reconciling missing tenants", async () => {
    await expect(
      records(context({ ...data, "/v1/leases/tenants": [] }), "resident"),
    ).rejects.toMatchObject({ kind: "invalid" });
    const row = data["/v1/leases"]?.[0] as Record<string, unknown>;
    await expect(
      records(
        context({ ...data, "/v1/leases": [{ ...row, LeaseFromDate: "2020-02-30" }] }),
        "resident",
      ),
    ).rejects.toMatchObject({ kind: "invalid" });
    for (const LeaseStatus of ["Active", "Past"])
      await expect(
        records(
          context({ ...data, "/v1/leases": [{ ...row, LeaseStatus, LeaseToDate: "" }] }),
          "resident",
        ),
      ).rejects.toMatchObject({ kind: "invalid" });
  });
  it("uses two paced requests despite historical leases and a queued request", async () => {
    const paced = new BuildiumConnector({ minIntervalMs: 500 });
    const ctx = context();
    ctx.credential.clientId = "paced-history-fixture";
    const paths: string[] = [];
    const times: number[] = [];
    const historic = Array.from({ length: 12 }, (_, i) => ({
      Id: i + 10,
      LeaseStatus: "Past",
      LeaseFromDate: "2018-01-01",
      LeaseToDate: "2019-01-01",
    }));
    ctx.fetchImpl = async (input) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      times.push(Date.now());
      if (path === "/v1/rentals") return Response.json([], { headers: { "x-total-count": "0" } });
      return Response.json(
        path.endsWith("/tenants/4")
          ? { ...fixture("tenant"), Leases: [...historic, fixture("lease")] }
          : fixture("lease"),
      );
    };
    ctx.signal = AbortSignal.timeout(3_000);
    const queued = paced.verify(ctx);
    const result = paced.verifyResident(ctx, {
      residentExternalId: "4",
      unitExternalId: "2",
      name: "Ada Smith",
    });
    await queued;
    expect(await result).toBe(true);
    expect(paths).toEqual(["/v1/rentals", "/v1/leases/tenants/4", "/v1/leases/3"]);
    const [first, second, third] = times;
    if (first === undefined || second === undefined || third === undefined)
      throw new Error("missing request times");
    expect(second - first).toBeGreaterThanOrEqual(450);
    expect(third - second).toBeGreaterThanOrEqual(450);
    expect(ctx.signal.aborted).toBe(false);
  });
  it("checks live tenant and lease membership and refuses moved-out tenants", async () => {
    const ctx = context();
    let current = true;
    ctx.fetchImpl = async (input) => {
      const path = new URL(String(input)).pathname;
      return Response.json(
        path === "/v1/leases/tenants/4"
          ? fixture("tenant")
          : {
              Id: 3,
              UnitId: 2,
              LeaseStatus: "Active",
              LeaseFromDate: "2020-01-01",
              LeaseToDate: null,
              CurrentTenants: current ? [{ Id: 4 }] : [],
            },
      );
    };
    await expect(
      connector.verifyResident(ctx, {
        residentExternalId: "4",
        unitExternalId: "2",
        name: "Ada Smith",
      }),
    ).resolves.toBe(true);
    current = false;
    await expect(
      connector.verifyResident(ctx, {
        residentExternalId: "4",
        unitExternalId: "2",
        name: "Ada Smith",
      }),
    ).resolves.toBe(false);
  });
  it("registers and maps rental snapshots and current residents", async () => {
    expect(createConnectorRegistry().get("buildium")).toBeDefined();
    expect(await records(context(), "property")).toMatchObject([
      { externalId: "1", address: "1 Main" },
    ]);
    expect(await records(context(), "unit")).toMatchObject([
      { externalId: "2", propertyExternalId: "1" },
    ]);
    expect(await records(context(), "resident")).toMatchObject([
      { externalId: "4", unitExternalId: "2", firstName: "Ada", phones: [{ type: "mobile" }] },
    ]);
  });
  it("leaves the first name empty when Buildium has none, rather than take it from the full name", async () => {
    const tenant = fixture("tenant");
    expect(
      await records(
        context({ ...data, "/v1/leases/tenants": [{ ...tenant, FirstName: null }] }),
        "resident",
      ),
    ).toMatchObject([{ externalId: "4", name: "Smith", firstName: null }]);
  });
  it("excludes expired and ambiguous occupancy on each pass", async () => {
    const lease = data["/v1/leases"]?.[0] as Record<string, unknown>;
    expect(
      await records(
        context({ ...data, "/v1/leases": [{ ...lease, LeaseToDate: "2020-01-02" }] }),
        "resident",
      ),
    ).toEqual([]);
    await expect(
      records(
        context({ ...data, "/v1/leases": [lease, { ...lease, Id: 5, UnitId: 9 }] }),
        "resident",
      ),
    ).rejects.toMatchObject({ kind: "invalid" });
  });
  it("suppresses shared numbers belonging to an unrepresented historical tenant", async () => {
    const historical = {
      Id: 5,
      FirstName: "Former",
      LastName: "Tenant",
      PhoneNumbers: [{ Number: "202-555-0101", Type: "Cell" }],
    };
    const result = await records(
      context({
        ...data,
        "/v1/leases/tenants": [...(data["/v1/leases/tenants"] ?? []), historical],
      }),
      "resident",
    );
    expect(result).toMatchObject([{ externalId: "4", phones: [] }]);
  });
  it("rejects units with missing labels instead of treating them as deleted", async () => {
    await expect(
      records(
        context({ ...data, "/v1/rentals/units": [{ Id: 2, PropertyId: 1, UnitNumber: null }] }),
        "unit",
      ),
    ).rejects.toMatchObject({ kind: "invalid" });
  });
  it.each([
    {
      Id: 4,
      FirstName: null,
      LastName: null,
      PhoneNumbers: [{ Number: "5555555555", Type: "Cell" }],
    },
  ])("rejects tenants with phones and no usable name", async (row) => {
    await expect(
      records(context({ ...data, "/v1/leases/tenants": [row] }), "resident"),
    ).rejects.toMatchObject({ kind: "invalid" });
  });
  it("rejects a tenant assigned to an unknown unit", async () => {
    const row = data["/v1/leases"]?.[0] as Record<string, unknown>;
    await expect(
      records(context({ ...data, "/v1/leases": [{ ...row, UnitId: 99 }] }), "resident"),
    ).rejects.toMatchObject({ kind: "invalid" });
  });
  it("yields a renewal page while scanning leases", async () => {
    const generator = connector.pull(context(), "resident", "full", null);
    expect(await generator.next()).toMatchObject({
      value: { records: [], cursor: null },
      done: false,
    });
    await generator.return(undefined);
  });
  it("rejects missing current membership rather than completing a partial scan", async () => {
    const lease = data["/v1/leases"]?.[0] as Record<string, unknown>;
    await expect(
      records(context({ ...data, "/v1/leases": [{ ...lease, CurrentTenants: null }] }), "resident"),
    ).rejects.toMatchObject({ kind: "invalid" });
  });
  it("rejects inconsistent pagination", async () => {
    const ctx = context();
    ctx.fetchImpl = async () => Response.json([], { headers: { "x-total-count": "2" } });
    await expect(records(ctx, "property")).rejects.toMatchObject({ kind: "invalid" });
  });
  it("classifies rejected credentials without exposing response content", async () => {
    const ctx = context();
    ctx.fetchImpl = async () => new Response("secret", { status: 403 });
    await expect(connector.verify(ctx)).rejects.toMatchObject({
      kind: "auth",
      message: "GET /v1/rentals -> 403",
    });
  });
  it.each(["property", "unit"] as const)(
    "filters incremental %s and commits the cursor only on the last page",
    async (entity) => {
      const ctx = context();
      const urls: URL[] = [];
      ctx.fetchImpl = async (input) => {
        const url = new URL(String(input));
        urls.push(url);
        const offset = Number(url.searchParams.get("offset"));
        const row =
          entity === "property"
            ? { Id: offset + 1, Name: "Home" }
            : { Id: offset + 1, PropertyId: 1, UnitNumber: "A" };
        return Response.json([row], { headers: { "x-total-count": "2" } });
      };
      const before = Date.now();
      const pages = [];
      for await (const page of connector.pull(ctx, entity, "incremental", {
        modifiedSince: "2026-01-03T00:00:00.000Z",
      }))
        pages.push(page);
      expect(urls.map((url) => url.searchParams.get("lastupdatedfrom"))).toEqual([
        "2026-01-02T00:00:00Z",
        "2026-01-02T00:00:00Z",
      ]);
      expect(pages[0]?.cursor).toBeNull();
      expect(Date.parse(String(pages[1]?.cursor?.modifiedSince))).toBeGreaterThanOrEqual(before);
      urls.length = 0;
      for await (const _page of connector.pull(ctx, entity, "full", {
        modifiedSince: "2026-01-03T00:00:00.000Z",
      })) {
      }
      expect(urls.every((url) => !url.searchParams.has("lastupdatedfrom"))).toBe(true);
    },
  );
  it("retries a rate-limited request after Retry-After", async () => {
    const ctx = context();
    let attempts = 0;
    ctx.fetchImpl = async () => {
      attempts++;
      return attempts === 1
        ? new Response(null, { status: 429, headers: { "retry-after": "0" } })
        : Response.json([], { headers: { "x-total-count": "0" } });
    };
    await expect(records(ctx, "property")).resolves.toEqual([]);
    expect(attempts).toBe(2);
  });
  it("does not advance a cursor when a later page fails", async () => {
    const ctx = context();
    ctx.fetchImpl = async (input) => {
      const offset = Number(new URL(String(input)).searchParams.get("offset"));
      return offset === 0
        ? Response.json([{ Id: 1, Name: "House" }], { headers: { "x-total-count": "2" } })
        : new Response("failure", { status: 500 });
    };
    const pages: PullPage<"property">[] = [];
    await expect(
      (async () => {
        for await (const page of connector.pull(ctx, "property", "incremental", {
          modifiedSince: "2026-01-03T00:00:00.000Z",
        }))
          pages.push(page);
      })(),
    ).rejects.toMatchObject({ kind: "unavailable" });
    expect(pages).toHaveLength(1);
    expect(pages[0]?.cursor).toBeNull();
  });
});
