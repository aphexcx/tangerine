import pino from "pino";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { createMcpApp } from "../../src/mcp/http.js";
import type { OperationServices } from "../../src/operations/types.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const config = loadConfig({
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://localhost:3000",
  TANGERINE_DB_PATH: TEST_DATABASE_PATH,
  ANTHROPIC_API_KEY: "test-key",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test-token",
});
const enabled = {
  ...config,
  CONTROL_PLANE_BRIDGE_URL: "https://control.example/api/cell/lines",
  CONTROL_PLANE_BRIDGE_CREDENTIAL: `11111111-1111-4111-8111-111111111111.${Buffer.alloc(32, 1).toString("base64url")}`,
};
const services: OperationServices = {
  triage: { run: vi.fn() } as unknown as OperationServices["triage"],
  metrics: {} as OperationServices["metrics"],
  pmsRegistry: new Map() as OperationServices["pmsRegistry"],
};
const log = pino({ level: "silent" });
function deps(selected = enabled): Deps {
  return {
    config: selected,
    db,
    log,
    metrics: services.metrics,
    telemetry: null,
    anthropic: {} as Deps["anthropic"],
    twilio: null,
    callStore: {} as Deps["callStore"],
    voiceAgentFactory: {} as Deps["voiceAgentFactory"],
    triage: services.triage,
    pmsRegistry: services.pmsRegistry,
  };
}
beforeEach(async () => truncateAll(db));
afterAll(() => sqlite.close());

it("shares quote and confirmation responses across HTTP and MCP", async () => {
  const org = await seedOrg(db);
  const id = "11111111-1111-4111-8111-111111111111";
  const quote = {
    operationId: id,
    expiresAt: "2030-01-01T00:00:00.000Z",
    amountToday: 100,
    monthlyTotal: 7800,
    perNumber: 3900,
    currency: "usd",
    chargeToday: "prorated",
    currentNumbers: 1,
    resultingNumbers: 2,
    internal: "hidden",
  };
  const removalQuote = {
    operationId: id,
    expiresAt: "2030-01-01T00:00:00.000Z",
    phoneNumber: "+15555550100",
    effective: "now",
    refund: false,
    recoverable: false,
    monthlyTotal: 3900,
    currency: "usd",
    message: "Removal is permanent",
    currentNumbers: 2,
    resultingNumbers: 1,
  };
  const reasons = [
    "protected",
    "locked",
    "last_number",
    "no_removal_permission",
    "not_bought_by_key",
    "not_active",
    null,
  ];
  const numbers = reasons.map((removalReason) => ({
    id,
    phoneNumber: "+15555550100",
    status: "active",
    propertyId: id,
    removable: removalReason === null,
    removalReason,
  }));
  const status = {
    action: "purchase",
    operationId: id,
    state: "admitted",
    errorCode: null,
    propertyId: id,
    phoneNumber: null,
    createdAt: "2030-01-01T00:00:00.000Z",
    updatedAt: "2030-01-01T00:00:00.000Z",
    internal: "hidden",
  };
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (target, init) => {
    const url = new URL(String(target));
    if (url.pathname.endsWith("/capabilities")) return Response.json({ available: true });
    const assertion = new Headers(init?.headers).get("x-cell-assertion")?.split(".");
    if (!assertion?.[2]) throw new Error("Missing assertion");
    expect(JSON.parse(Buffer.from(assertion[2], "base64url").toString())).toMatchObject({
      aud: "tangerine-control-plane-numbers-v1",
      path: url.pathname,
    });
    if (url.pathname.endsWith("/numbers")) return Response.json({ numbers });
    if (url.pathname.endsWith("/removal/quote")) return Response.json(removalQuote);
    return Response.json(url.pathname.endsWith("/quote") ? quote : status);
  });
  try {
    const quoteHeaders = {
      authorization: `Bearer ${org.apiKey}`,
      "content-type": "application/json",
    };
    const headers = { ...quoteHeaders, "idempotency-key": "retry" };
    const api = createApp(deps());
    const mcp = createMcpApp({ db, config: enabled, log, services, path: "/mcp" });
    const rpc = async (name: string, args: object) =>
      (
        await mcp.request("/mcp", {
          method: "POST",
          headers: {
            ...headers,
            host: "localhost:3000",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        })
      ).json() as Promise<{ result: { structuredContent: unknown } }>;
    const httpQuote = await api.request("/v1/numbers/purchase/quote", {
      method: "POST",
      headers: quoteHeaders,
      body: JSON.stringify({ propertyId: id }),
    });
    expect(httpQuote.status).toBe(200);
    const quoteBody = await httpQuote.json();
    expect(quoteBody).toMatchObject({ currentNumbers: 1, resultingNumbers: 2 });
    expect(quoteBody).not.toHaveProperty("internal");
    expect(
      (await rpc("numbers_quote_purchase", { propertyId: id })).result.structuredContent,
    ).toEqual(quoteBody);
    const httpList = await api.request("/v1/numbers", { headers });
    expect(await httpList.json()).toEqual({ numbers });
    expect((await rpc("numbers_list", {})).result.structuredContent).toEqual({ numbers });
    const httpRemoval = await api.request("/v1/numbers/removal/quote", {
      method: "POST",
      headers: quoteHeaders,
      body: JSON.stringify({ resourceId: id }),
    });
    expect(await httpRemoval.json()).toEqual(removalQuote);
    expect(
      (await rpc("numbers_quote_removal", { resourceId: id })).result.structuredContent,
    ).toEqual(removalQuote);
    const invalid = await mcp.request("/mcp", {
      method: "POST",
      headers: {
        ...headers,
        host: "localhost:3000",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "numbers_quote_purchase", arguments: { propertyId: id, extra: true } },
      }),
    });
    expect(await invalid.json()).toHaveProperty("error");
    const unexpectedKey = await mcp.request("/mcp", {
      method: "POST",
      headers: {
        ...headers,
        host: "localhost:3000",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "numbers_quote_purchase",
          arguments: { propertyId: id, idempotencyKey: 1 },
        },
      }),
    });
    expect(await unexpectedKey.json()).toHaveProperty("error");
    const dryRun = await api.request("/v1/numbers/purchase/quote?dry_run=true", {
      method: "POST",
      headers: quoteHeaders,
      body: JSON.stringify({ propertyId: id }),
    });
    expect(dryRun.status).toBe(400);
    const httpConfirm = await api.request("/v1/numbers/purchase/confirm", {
      method: "POST",
      headers,
      body: JSON.stringify({ operationId: id }),
    });
    expect(httpConfirm.status).toBe(200);
    const confirmation = await httpConfirm.json();
    expect(confirmation).not.toHaveProperty("internal");
    expect(
      (await rpc("numbers_confirm_purchase", { operationId: id, idempotencyKey: "retry" })).result
        .structuredContent,
    ).toEqual(confirmation);
    expect(
      (
        await api.request("/v1/numbers/purchase/confirm", {
          method: "POST",
          headers: { ...headers, "idempotency-key": "" },
          body: JSON.stringify({ operationId: id }),
        })
      ).status,
    ).toBe(400);
  } finally {
    fetchMock.mockRestore();
  }
});

it("returns not supported on self-hosted installs", async () => {
  const org = await seedOrg(db);
  const response = await createApp(deps(config)).request("/v1/numbers", {
    headers: { authorization: `Bearer ${org.apiKey}` },
  });
  expect(response.status).toBe(501);
  expect(await response.json()).toMatchObject({ error: { code: "not_supported_here" } });
});

it("preserves number confirmation refusals on HTTP and MCP", async () => {
  const org = await seedOrg(db);
  const id = "11111111-1111-4111-8111-111111111111";
  const quoteHeaders = {
    authorization: `Bearer ${org.apiKey}`,
    "content-type": "application/json",
  };
  const headers = { ...quoteHeaders, "idempotency-key": "retry" };
  const api = createApp(deps());
  const mcp = createMcpApp({ db, config: enabled, log, services, path: "/mcp" });
  let status = 403;
  let code = "forbidden";
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (target) =>
      new URL(String(target)).pathname.endsWith("/capabilities")
        ? Response.json({ available: true })
        : Response.json({ error: { code, message: "refused" } }, { status }),
    );
  try {
    const cases: Array<[number, string]> = [
      [403, "forbidden"],
      [429, "rate_limited"],
      ...[
        "conflict",
        "idempotency_conflict",
        "quote_used",
        "quote_expired",
        "number_limit",
        "number_protected",
        "number_locked",
        "property_not_found",
        "number_not_found",
        "last_number",
        "purchase_in_progress",
        "operation_in_progress",
        "quantity_drift",
        "subscription_unavailable",
        "settle_balance",
        "portal_drift",
        "agent_unavailable",
        "tax_unsupported",
      ].map((value): [number, string] => [409, value]),
    ];
    for ([status, code] of cases) {
      const response = await api.request("/v1/numbers/purchase/confirm", {
        method: "POST",
        headers,
        body: JSON.stringify({ operationId: id }),
      });
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: { code } });
      const rpc = await mcp.request("/mcp", {
        method: "POST",
        headers: {
          ...headers,
          host: "localhost:3000",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "numbers_confirm_purchase",
            arguments: { operationId: id, idempotencyKey: "retry" },
          },
        }),
      });
      expect(await rpc.json()).toMatchObject({ error: { data: { status, code } } });
    }
    status = 409;
    code = "number_locked";
    const removal = await api.request("/v1/numbers/removal/quote", {
      method: "POST",
      headers: quoteHeaders,
      body: JSON.stringify({ resourceId: id }),
    });
    expect(removal.status).toBe(409);
    expect(await removal.json()).toMatchObject({ error: { code } });
    const removalRpc = await mcp.request("/mcp", {
      method: "POST",
      headers: {
        ...headers,
        host: "localhost:3000",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "numbers_quote_removal", arguments: { resourceId: id } },
      }),
    });
    expect(await removalRpc.json()).toMatchObject({ error: { data: { status, code } } });
  } finally {
    fetchMock.mockRestore();
  }
});
