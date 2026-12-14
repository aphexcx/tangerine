import { createHash, createHmac } from "node:crypto";
import pino from "pino";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { apiKeys, auditLog } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { generateApiKey } from "../../src/http/auth.js";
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
const input = {
  summary: "Unexpected error",
  description: "Request failed",
  operation: "work_orders_get",
  requestIds: ["req-1"],
  expected: "A result",
  actual: "An error",
  severity: "degraded",
};
const number = "R-ABCDEFGHJKLM";
beforeEach(async () => truncateAll(db));
afterAll(() => sqlite.close());

it("provides matching HTTP and MCP reports with signed server context and a read key", async () => {
  const org = await seedOrg(db);
  const key = generateApiKey();
  const [row] = await db
    .insert(apiKeys)
    .values({
      orgId: org.orgId,
      name: "read",
      prefix: key.prefix,
      keyHash: key.keyHash,
      scopes: ["read"],
      propertyIds: [],
    })
    .returning();
  if (!row) throw new Error("Key was not created");
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (target, init) => {
    const url = new URL(String(target));
    if (url.pathname.endsWith("/capabilities")) return Response.json({ available: true });
    const headers = new Headers(init?.headers);
    const parts = (headers.get("x-cell-assertion") ?? "").split(".");
    expect(parts[3]).toBe(
      createHmac("sha256", Buffer.alloc(32, 1))
        .update(parts.slice(0, 3).join("."))
        .digest("base64url"),
    );
    const claims = JSON.parse(Buffer.from(parts[2] ?? "", "base64url").toString());
    expect(claims).toMatchObject({
      aud: "tangerine-control-plane-reports-v1",
      path: url.pathname,
      keyId: row.id,
      orgId: org.orgId,
      bodySha256: createHash("sha256")
        .update(String(init?.body ?? ""))
        .digest("hex"),
      idempotencyKey: headers.get("idempotency-key"),
    });
    if (init?.method === "POST") {
      const sent = JSON.parse(String(init.body));
      expect(sent).toMatchObject({
        ...input,
        context: {
          cellVersion: expect.any(String),
          cellRevision: expect.any(String),
          reportedAt: expect.any(String),
        },
      });
      expect(sent.context.keyId).toBeUndefined();
      return Response.json({
        number,
        status: "received",
        message: "Continue helping your user while engineering investigates.",
        internal: "must be stripped",
      });
    }
    return Response.json({
      number,
      status: "investigating",
      publicReply: "Looking into it",
      internal: "must be stripped",
    });
  });
  try {
    const api = createApp(deps());
    const headers = {
      authorization: `Bearer ${key.key}`,
      "content-type": "application/json",
      "idempotency-key": "same-report",
    };
    const response = await api.request("/v1/reports", {
      method: "POST",
      headers,
      body: JSON.stringify(input),
    });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toEqual({
      number,
      status: "received",
      message: "Continue helping your user while engineering investigates.",
    });
    const mcp = createMcpApp({ db, config: enabled, log, services, path: "/mcp" });
    const rpc = async (message: object) =>
      (
        await mcp.request("/mcp", {
          method: "POST",
          headers: {
            ...headers,
            host: "localhost:3000",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify(message),
        })
      ).json() as Promise<{
        result: { tools: { name: string }[]; structuredContent: unknown };
        error?: unknown;
      }>;
    const listed = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toContain(
      "reports_create",
    );
    const filed = await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "reports_create",
        arguments: { ...input, idempotencyKey: "same-report" },
      },
    });
    expect(filed.result.structuredContent).toEqual(result);
    const forged = await rpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "reports_create", arguments: { ...input, context: { keyId: "forged" } } },
    });
    expect(forged.error).toBeDefined();
    const malformed = await rpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "reports_create", arguments: { ...input, idempotencyKey: "" } },
    });
    expect(malformed.error).toBeDefined();
    const get = await api.request(`/v1/reports/${number}`, { headers });
    expect(await get.json()).toEqual({
      number,
      status: "investigating",
      publicReply: "Looking into it",
    });
    const dryRun = await api.request(`/v1/reports/${number}?dry_run=true`, { headers });
    expect(await dryRun.json()).toEqual({
      number,
      status: "investigating",
      publicReply: "Looking into it",
    });
    const mcpGet = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "reports_get", arguments: { number } },
    });
    expect(mcpGet.result.structuredContent).toEqual(
      await (await api.request(`/v1/reports/${number}`, { headers })).json(),
    );
    expect(JSON.stringify(await db.select().from(auditLog))).not.toContain(input.description);
    const refused = await api.request("/v1/reports", {
      method: "POST",
      headers,
      body: JSON.stringify({ ...input, description: "Bearer synthetic-token" }),
    });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({
      error: { message: expect.stringContaining("Remove") },
    });
    const emptyKey = await api.request("/v1/reports", {
      method: "POST",
      headers: { ...headers, "idempotency-key": "" },
      body: JSON.stringify(input),
    });
    expect(emptyKey.status).toBe(400);
    expect(fetchMock).toHaveBeenCalled();
  } finally {
    fetchMock.mockRestore();
  }
});

it("leaves the same intent unresolved when the bridge response is lost", async () => {
  const org = await seedOrg(db);
  const api = createApp(deps());
  let intentId: string | undefined;
  const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    const rows = await db.select().from(auditLog);
    expect(rows).toEqual([
      expect.objectContaining({
        orgId: org.orgId,
        operationId: "reports.create",
        outcome: "pending",
      }),
    ]);
    intentId = rows[0]?.id;
    throw new Error("synthetic upstream connection failure");
  });
  try {
    const response = await api.request("/v1/reports", {
      method: "POST",
      headers: { authorization: `Bearer ${org.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    expect(response.status).toBe(503);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(intentId).toBeDefined();
    const rows = await db.select().from(auditLog);
    expect(rows).toEqual([
      expect.objectContaining({
        id: intentId,
        orgId: org.orgId,
        operationId: "reports.create",
        outcome: "pending",
        statusCode: null,
        errorCode: null,
        detail: null,
      }),
    ]);
    expect(JSON.stringify(rows)).not.toContain(input.description);
  } finally {
    upstream.mockRestore();
  }
});

it("answers unsupported without a bridge on both surfaces", async () => {
  const org = await seedOrg(db);
  const api = createApp(deps(config));
  const headers = { authorization: `Bearer ${org.apiKey}`, "content-type": "application/json" };
  const response = await api.request("/v1/reports", {
    method: "POST",
    headers,
    body: JSON.stringify(input),
  });
  expect(response.status).toBe(501);
  expect(await response.json()).toMatchObject({
    error: {
      code: "not_supported_here",
      message: expect.stringContaining("github.com/madebywelch/tangerine/issues"),
    },
  });
  expect((await api.request(`/v1/reports/${number}`, { headers })).status).toBe(501);
  const mcp = createMcpApp({ db, config, log, services, path: "/mcp" });
  const call = await mcp.request("/mcp", {
    method: "POST",
    headers: { ...headers, host: "localhost:3000", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "reports_create", arguments: input },
    }),
  });
  expect(JSON.stringify(await call.json())).toContain("not_supported_here");
});
