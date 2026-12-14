import { spawn } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { z } from "@hono/zod-openapi";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq } from "drizzle-orm";
import { getExampleNumber } from "libphonenumber-js/max";
import examples from "libphonenumber-js/mobile/examples";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebChatAdapter } from "../../src/channels/web/adapter.js";
import { main } from "../../src/cli.js";
import { loadConfig } from "../../src/config.js";
import { apiKeys, auditLog, organizations, workOrders } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { generateApiKey } from "../../src/http/auth.js";
import { builtinWorkflow } from "../../src/lines/config.js";
import { createMcpApp } from "../../src/mcp/http.js";
import { createMcpHandler } from "../../src/mcp/server.js";
import { runStdio } from "../../src/mcp/stdio.js";
import { OPERATIONS, operationById } from "../../src/operations/registry.js";
import type { Actor, OperationServices } from "../../src/operations/types.js";
import { mcpToolName } from "../../src/operations/types.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());

const config = loadConfig({
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://localhost:3000",
  TANGERINE_DB_PATH: TEST_DATABASE_PATH,
  ANTHROPIC_API_KEY: "test-key",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test-token",
});

const services: OperationServices = {
  triage: { run: vi.fn() } as unknown as OperationServices["triage"],
  metrics: {} as OperationServices["metrics"],
  pmsRegistry: new Map() as OperationServices["pmsRegistry"],
};

type McpApp = ReturnType<typeof createMcpApp>;

function mcpOptions() {
  return { db, config, log: pino({ level: "silent" }), services };
}

function stdioActor(orgId: string): Actor {
  return {
    surface: "mcp",
    orgId,
    keyId: null,
    scopes: ["read", "write", "admin"],
    propertyIds: null,
  };
}

async function mintKey(orgId: string, scopes: ("read" | "write" | "admin")[]): Promise<string> {
  const key = generateApiKey();
  await db.insert(apiKeys).values({
    orgId,
    name: `mcp-${randomUUID()}`,
    prefix: key.prefix,
    keyHash: key.keyHash,
    scopes,
  });
  return key.key;
}

async function rpc(
  app: McpApp,
  key: string | null,
  message: unknown,
): Promise<{ status: number; headers: Headers; body: Record<string, unknown> | null }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    host: "localhost:3000",
  };
  if (key !== null) headers.authorization = `Bearer ${key}`;
  const response = await app.request("/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(message),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

function toolsOf(response: unknown): string[] {
  const result = (response as { result?: { tools?: { name?: string }[] } }).result;
  return (result?.tools ?? []).flatMap((tool) => (tool.name ? [tool.name] : []));
}

function toolText(response: unknown): string {
  const result = (response as { result?: { content?: { type?: string; text?: string }[] } }).result;
  const text = result?.content?.find((item) => item.type === "text")?.text;
  if (typeof text !== "string") throw new Error("tool result has no text content");
  return text;
}

function errorOf(response: unknown): {
  code: number;
  message: string;
  data?: Record<string, unknown>;
} {
  const error = (
    response as { error?: { code: number; message: string; data?: Record<string, unknown> } }
  ).error;
  if (!error) throw new Error("response is not an error");
  return error;
}

async function runCli(
  argv: string[],
  fetchImpl: typeof fetch,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const capture = (sink: string[]) =>
    ((chunk: string | Uint8Array) => {
      sink.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capture(out));
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(capture(err));
  try {
    const code = await main(argv, { fetchImpl });
    return { code, stdout: out.join(""), stderr: err.join("") };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

function fullDeps(): Deps {
  return {
    config,
    log: pino({ level: "silent" }),
    db,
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

beforeEach(async () => {
  await truncateAll(db);
});

describe("tangerine mcp", () => {
  it("shares the bridge operations across HTTP and MCP and hides them when unavailable", async () => {
    const seeded = await seedOrg(db);
    const enabled = {
      ...config,
      CONTROL_PLANE_BRIDGE_URL: "https://control.example/api/cell/lines",
      CONTROL_PLANE_BRIDGE_CREDENTIAL: `11111111-1111-4111-8111-111111111111.${Buffer.alloc(32, 1).toString("base64url")}`,
    };
    let savedRevision: unknown = null;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (target, init) => {
      await db.select({ id: organizations.id }).from(organizations).limit(1);
      const url = new URL(String(target));
      const headers = new Headers(init?.headers);
      const parts = (headers.get("x-cell-assertion") ?? "").split(".");
      const signed = parts.slice(0, 3).join(".");
      expect(parts[3]).toBe(
        createHmac("sha256", Buffer.alloc(32, 1)).update(signed).digest("base64url"),
      );
      const claims = JSON.parse(Buffer.from(parts[2] ?? "", "base64url").toString()) as Record<
        string,
        unknown
      >;
      expect(claims).toMatchObject({
        aud: "tangerine-control-plane-lines-v1",
        method: init?.method,
        path: `${url.pathname}${url.search}`,
        orgId: seeded.orgId,
        bodySha256: createHash("sha256")
          .update(String(init?.body ?? ""))
          .digest("hex"),
        idempotencyKey: headers.get("idempotency-key"),
      });
      if (url.pathname.endsWith("/capabilities")) return Response.json({ available: true });
      const runtime = { state: "unknown", line: null, unavailableDocuments: false };
      const resourceId = "11111111-1111-4111-8111-111111111111";
      if (url.pathname.endsWith("/lines")) return Response.json({ lines: [], nextCursor: null });
      if (url.pathname.endsWith("/applied"))
        return Response.json({
          resourceId,
          publishedRevision: null,
          applied: null,
          appliedStatus: "unknown",
          runtime,
        });
      if (url.pathname.endsWith("/draft")) {
        savedRevision = (JSON.parse(String(init?.body)) as { line: unknown }).line;
      }
      return Response.json({
        resourceId,
        version: 0,
        draft: savedRevision,
        published: url.pathname.endsWith("/publish") ? savedRevision : null,
        applied: null,
        appliedStatus: "unknown",
        runtime,
      });
    });
    try {
      const api = createApp({ ...fullDeps(), config: enabled });
      const mcp = createMcpApp({ ...mcpOptions(), config: enabled, path: "/mcp" });
      const listed = toolsOf(
        (await rpc(mcp, seeded.apiKey, { jsonrpc: "2.0", id: 1, method: "tools/list" })).body,
      );
      expect(listed.filter((name) => name.startsWith("lines_"))).toHaveLength(5);
      const discover = (
        await rpc(mcp, seeded.apiKey, { jsonrpc: "2.0", id: 8, method: "tools/list" })
      ).body as {
        result: {
          tools: {
            name: string;
            inputSchema: { required?: string[]; properties?: Record<string, unknown> };
          }[];
        };
      };
      const draftTool = discover.result.tools.find((tool) => tool.name === "lines_save_draft");
      expect(draftTool?.inputSchema.required).toContain("idempotencyKey");
      expect(draftTool?.inputSchema.properties).toHaveProperty("line");
      const openapi = (await (await api.request("/openapi.json")).json()) as {
        paths: Record<string, unknown>;
      };
      expect(openapi.paths).toHaveProperty("/v1/lines/{id}/draft");
      expect(await (await api.request("/llms.txt")).text()).toContain("lines_get_applied");
      expect(await (await createApp(fullDeps()).request("/llms.txt")).text()).not.toContain(
        "lines_get_applied",
      );
      const restrictedKey = generateApiKey();
      await db.insert(apiKeys).values({
        orgId: seeded.orgId,
        name: "restricted-line-key",
        prefix: restrictedKey.prefix,
        keyHash: restrictedKey.keyHash,
        scopes: ["read"],
        propertyIds: [seeded.propertyId],
      });
      const restricted = await api.request("/v1/lines", {
        headers: { authorization: `Bearer ${restrictedKey.key}` },
      });
      expect(restricted.status).toBe(200);
      expect(
        (
          await api.request("/v1/lines/11111111-1111-4111-8111-111111111111", {
            headers: { authorization: `Bearer ${restrictedKey.key}` },
          })
        ).status,
      ).toBe(200);
      const denied = await api.request("/v1/lines/11111111-1111-4111-8111-111111111111/publish", {
        method: "POST",
        headers: {
          authorization: `Bearer ${restrictedKey.key}`,
          "content-type": "application/json",
          "idempotency-key": "read-only",
        },
        body: JSON.stringify({ expectedVersion: 0 }),
      });
      expect(denied.status).toBe(403);
      const id = "11111111-1111-4111-8111-111111111111";
      const line = {
        schemaVersion: 1,
        lineId: "front-desk",
        propertyId: seeded.propertyId,
        revision: 1,
        name: "Front desk",
        routing: {
          departments: [
            {
              id: "leasing",
              label: "Leasing office",
              number: getExampleNumber("US", examples)?.number,
              showCallerNumber: false,
            },
          ],
        },
        workflows: [
          {
            id: "emergency",
            kind: "builtin",
            builtinId: "emergencies",
            version: 1,
            enabled: true,
            identification: "not_needed",
            collectionIds: [],
          },
          {
            id: "tours",
            kind: "builtin",
            builtinId: "tours",
            version: 1,
            enabled: true,
            identification: "not_needed",
            collectionIds: [],
          },
          {
            id: "leasing-route",
            kind: "custom",
            enabled: true,
            name: "Leasing",
            appliesWhen: "Caller asks for leasing",
            collectionIds: [],
            details: [],
            identification: "not_needed",
            outcome: "transfer",
            departmentId: "leasing",
          },
        ],
      };
      const noKey = await api.request(`/v1/lines/${id}/publish`, {
        method: "POST",
        headers: { authorization: `Bearer ${seeded.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 0 }),
      });
      expect(noKey.status).toBe(400);
      const noMcpKey = await rpc(mcp, seeded.apiKey, {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "lines_publish", arguments: { id, expectedVersion: 0 } },
      });
      expect(errorOf(noMcpKey.body).data?.status).toBe(400);
      const malformed = await api.request(`/v1/lines/${id}/publish`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${seeded.apiKey}`,
          "content-type": "application/json",
          "idempotency-key": "bad-json",
        },
        body: "{",
      });
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toMatchObject({
        error: { code: "invalid_request", requestId: expect.any(String) },
      });
      const cases = [
        { name: "lines_list", method: "GET", path: "/v1/lines?limit=2", args: { limit: 2 } },
        { name: "lines_get", method: "GET", path: `/v1/lines/${id}`, args: { id } },
        { name: "lines_get_applied", method: "GET", path: `/v1/lines/${id}/applied`, args: { id } },
        {
          name: "lines_save_draft",
          method: "PUT",
          path: `/v1/lines/${id}/draft`,
          args: { id, expectedVersion: 0, line, idempotencyKey: "same-key" },
          body: { expectedVersion: 0, line },
        },
        {
          name: "lines_publish",
          method: "POST",
          path: `/v1/lines/${id}/publish`,
          args: { id, expectedVersion: 1, idempotencyKey: "same-key" },
          body: { expectedVersion: 1 },
        },
      ];
      for (const item of cases) {
        const http = await api.request(item.path, {
          method: item.method,
          headers: {
            authorization: `Bearer ${seeded.apiKey}`,
            "content-type": "application/json",
            "idempotency-key": "same-key",
          },
          ...(item.body ? { body: JSON.stringify(item.body) } : {}),
        });
        expect(http.status, item.name).toBe(200);
        const tool = await rpc(mcp, seeded.apiKey, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: item.name, arguments: item.args },
        });
        expect(JSON.parse(toolText(tool.body)), item.name).toEqual(await http.json());
      }
      for (const builtinId of builtinWorkflow.shape.builtinId.options) {
        const workflow = {
          id: builtinId,
          kind: "builtin",
          builtinId,
          version: 1,
          enabled: true,
          identification:
            builtinId === "report_repair"
              ? "try_then_continue"
              : builtinId === "request_status"
                ? "required"
                : "not_needed",
          collectionIds: [],
          ...(builtinId === "leasing_inquiry"
            ? {
                leasingSettings: {
                  questions: [{ field: "email", required: true }],
                  askTextConsent: true,
                },
              }
            : {}),
        };
        const revision = {
          ...line,
          template: { id: "front_desk", version: 1 },
          workflows: builtinId === "emergencies" ? [workflow] : [line.workflows[0], workflow],
        };
        for (const surface of ["http", "mcp"] as const) {
          if (surface === "http") {
            const draft = await api.request(`/v1/lines/${id}/draft`, {
              method: "PUT",
              headers: {
                authorization: `Bearer ${seeded.apiKey}`,
                "content-type": "application/json",
                "idempotency-key": `draft-${builtinId}`,
              },
              body: JSON.stringify({ expectedVersion: 0, line: revision }),
            });
            expect(draft.status, `${builtinId} HTTP draft`).toBe(200);
            expect(await draft.json()).toMatchObject({ draft: revision });
            const published = await api.request(`/v1/lines/${id}/publish`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${seeded.apiKey}`,
                "content-type": "application/json",
                "idempotency-key": `publish-${builtinId}`,
              },
              body: JSON.stringify({ expectedVersion: 1 }),
            });
            expect(published.status, `${builtinId} HTTP publish`).toBe(200);
            expect(await published.json()).toMatchObject({ published: revision });
          } else {
            for (const [name, args] of [
              [
                "lines_save_draft",
                { id, expectedVersion: 0, line: revision, idempotencyKey: `draft-${builtinId}` },
              ],
              ["lines_publish", { id, expectedVersion: 1, idempotencyKey: `publish-${builtinId}` }],
            ] as const) {
              const result = await rpc(mcp, seeded.apiKey, {
                jsonrpc: "2.0",
                id: 9,
                method: "tools/call",
                params: { name, arguments: args },
              });
              expect(result.body, `${builtinId} ${name}`).not.toHaveProperty("error");
              expect(JSON.parse(toolText(result.body))).toMatchObject({
                resourceId: id,
                [name === "lines_save_draft" ? "draft" : "published"]: revision,
              });
            }
          }
        }
      }
      const invalidRevisions = [
        { ...line, workflows: [{ ...line.workflows[0], enabled: false }] },
        {
          ...line,
          workflows: [
            line.workflows[0],
            { ...line.workflows[1], leasingSettings: { questions: [], askTextConsent: false } },
          ],
        },
        {
          ...line,
          workflows: [line.workflows[0], { ...line.workflows[2], departmentId: "missing" }],
        },
      ];
      for (const revision of invalidRevisions) {
        const draft = await api.request(`/v1/lines/${id}/draft`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${seeded.apiKey}`,
            "content-type": "application/json",
            "idempotency-key": "invalid-draft",
          },
          body: JSON.stringify({ expectedVersion: 0, line: revision }),
        });
        expect(draft.status).toBe(422);
        const result = await rpc(mcp, seeded.apiKey, {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "lines_save_draft",
            arguments: { id, expectedVersion: 0, line: revision, idempotencyKey: "invalid-draft" },
          },
        });
        expect(errorOf(result.body).data?.status).toBe(422);
      }
      fetchMock.mockImplementation(async () =>
        Response.json({
          resourceId: id,
          version: 1,
          draft: {
            ...line,
            privateField: "hidden",
            workflows: line.workflows.map((workflow) => ({ ...workflow, privateField: "hidden" })),
          },
          published: null,
          applied: null,
          appliedStatus: "unknown",
          runtime: {
            state: "unknown",
            line: null,
            unavailableDocuments: false,
            privateField: "hidden",
          },
          privateField: "hidden",
        }),
      );
      const sanitized = await api.request(`/v1/lines/${id}`, {
        headers: { authorization: `Bearer ${seeded.apiKey}` },
      });
      expect(sanitized.status).toBe(200);
      expect(await sanitized.text()).not.toContain("privateField");
      const sanitizedTool = await rpc(mcp, seeded.apiKey, {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "lines_get", arguments: { id } },
      });
      expect(toolText(sanitizedTool.body)).not.toContain("privateField");
      fetchMock.mockImplementation(async () => Response.json({}));
      expect(
        (await api.request("/v1/lines", { headers: { authorization: `Bearer ${seeded.apiKey}` } }))
          .status,
      ).toBe(503);
      const invalidTool = await rpc(mcp, seeded.apiKey, {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "lines_list", arguments: {} },
      });
      expect(errorOf(invalidTool.body).data?.status).toBe(503);
      fetchMock.mockImplementation(async () =>
        Response.json({ error: { code: "sensitive", message: "private detail" } }, { status: 503 }),
      );
      const upstream = await api.request("/v1/lines", {
        headers: { authorization: `Bearer ${seeded.apiKey}` },
      });
      expect(upstream.status).toBe(503);
      expect(await upstream.text()).not.toContain("private detail");
      fetchMock.mockImplementation(async () =>
        Response.json({ error: { code: "private", message: "hidden detail" } }, { status: 500 }),
      );
      const internal = await api.request("/v1/lines", {
        headers: { authorization: `Bearer ${seeded.apiKey}` },
      });
      expect(internal.status).toBe(503);
      expect(await internal.text()).not.toContain("hidden detail");
      const hiddenTool = await rpc(mcp, seeded.apiKey, {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "lines_list", arguments: {} },
      });
      expect(JSON.stringify(hiddenTool.body)).not.toContain("hidden detail");
      expect(errorOf(hiddenTool.body).data?.status).toBe(503);
      fetchMock.mockRejectedValue(new Error("unavailable"));
      expect(
        toolsOf(
          (await rpc(mcp, seeded.apiKey, { jsonrpc: "2.0", id: 3, method: "tools/list" })).body,
        ).filter((name) => name.startsWith("lines_")),
      ).toHaveLength(0);
      expect(
        (await api.request("/v1/lines", { headers: { authorization: `Bearer ${seeded.apiKey}` } }))
          .status,
      ).toBe(503);
      expect(
        (
          await createApp(fullDeps()).request("/v1/lines", {
            headers: { authorization: `Bearer ${seeded.apiKey}` },
          })
        ).status,
      ).toBe(501);
    } finally {
      fetchMock.mockRestore();
    }
  });
  it("refuses a malformed idempotencyKey on a tool that advertises one", async () => {
    const seeded = await seedOrg(db);
    const handler = createMcpHandler(mcpOptions());
    const answers = [];
    for (const idempotencyKey of ["", "k".repeat(129), "retry\u0001", "has space", 7]) {
      answers.push(
        await handler.handle(
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "document_visibility",
              arguments: { id: randomUUID(), isPublic: true, idempotencyKey },
            },
          },
          stdioActor(seeded.orgId),
        ),
      );
    }
    expect(answers).toEqual(
      Array.from({ length: 5 }, () => ({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32602, message: "Invalid idempotencyKey" },
      })),
    );
  });

  it("does not start standalone triage for a stdio operator with no organization", async () => {
    const run = vi.fn().mockRejectedValue(new Error("unexpected model invocation"));
    const local = createMcpHandler({ ...mcpOptions(), services: { ...services, triage: { run } } });
    const reply = await local.handle(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "triage_create", arguments: { text: "Synthetic request" } },
      },
      stdioActor(""),
    );
    expect(run).not.toHaveBeenCalled();
    expect(reply).toMatchObject({ error: { data: { code: "organization_required" } } });
    expect(await db.select().from(auditLog)).not.toContainEqual(
      expect.objectContaining({ outcome: "pending" }),
    );
  });

  it("includes pending audit outcomes in local MCP and never exposes audit_list over HTTP", async () => {
    const a = await seedOrg(db);
    const b = await seedOrg(db, { phoneNumber: null });
    const base = {
      surface: "http",
      principal: "test",
      operationId: "triage.create",
      risk: "write",
    };
    await db.insert(auditLog).values([
      { ...base, orgId: a.orgId, outcome: "pending" },
      { ...base, orgId: a.orgId, outcome: "ok", statusCode: 200 },
      { ...base, orgId: a.orgId, outcome: "error", statusCode: 422, errorCode: "validation_error" },
      { ...base, orgId: b.orgId, outcome: "pending" },
    ]);
    const local = createMcpHandler(mcpOptions());
    const actor = stdioActor(a.orgId);
    const manifest = (await local.handle(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      actor,
    )) as {
      result: { tools: { name: string }[] };
    };
    expect(manifest.result.tools.find(({ name }) => name === "audit_list")).toMatchObject({
      inputSchema: { properties: { outcome: { enum: ["ok", "error", "pending"] } } },
      outputSchema: {
        properties: {
          items: {
            items: {
              properties: {
                outcome: { enum: ["ok", "error", "pending"] },
              },
            },
          },
        },
      },
    });
    const callAudit = (outcome?: string) => ({
      jsonrpc: "2.0" as const,
      id: 1,
      method: "tools/call",
      params: {
        name: "audit_list",
        arguments: { operation: "triage.create", ...(outcome ? { outcome } : {}) },
      },
    });
    for (const [filter, expected] of [
      [undefined, ["error", "ok", "pending"]],
      ["pending", ["pending"]],
      ["ok", ["ok"]],
      ["error", ["error"]],
    ] as const) {
      const reply = await local.handle(callAudit(filter), actor);
      const { items } = JSON.parse(toolText(reply)) as {
        items: { orgId: string; outcome: string }[];
      };
      expect(items.map(({ outcome }) => outcome).sort()).toEqual(expected);
      expect(items.every(({ orgId }) => orgId === a.orgId)).toBe(true);
    }
    const http = createMcpApp({ ...mcpOptions(), path: "/mcp" });
    const denied = await rpc(http, a.apiKey, callAudit("pending"));
    expect(errorOf(denied.body).code).toBe(-32602);
  });

  it("lists the registry over stdio, keeps backup status local, and hides it over HTTP", async () => {
    const seeded = await seedOrg(db);
    const handler = createMcpHandler(mcpOptions());

    const init = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      },
      stdioActor(seeded.orgId),
    );
    expect(
      (init as { result?: { protocolVersion?: string; serverInfo?: { name?: string } } }).result,
    ).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "tangerine" } });

    const stdioList = await handler.handle(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      stdioActor(seeded.orgId),
    );
    const stdioNames = toolsOf(stdioList);
    expect(stdioNames).toContain("organization_get");
    expect(stdioNames).toContain("backup_status");
    expect(stdioNames).not.toContain("pms_connect");

    const app = createMcpApp({ ...mcpOptions(), path: "/mcp" });
    const httpList = await rpc(app, seeded.apiKey, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
    });
    expect(httpList.status).toBe(200);
    const httpNames = toolsOf(httpList.body);
    expect(httpNames).toContain("organization_get");
    expect(httpNames).not.toContain("backup_status");

    const refused = await rpc(app, seeded.apiKey, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "backup.status", arguments: {} },
    });
    expect(errorOf(refused.body).code).toBe(-32602);

    const stdioCall = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "backup_status", arguments: {} },
      },
      stdioActor(seeded.orgId),
    );
    const report = JSON.parse(toolText(stdioCall)) as { databasePath?: string };
    expect(report.databasePath).toBe(TEST_DATABASE_PATH);

    const aliased = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "organization.get", arguments: {} },
      },
      stdioActor(seeded.orgId),
    );
    expect((JSON.parse(toolText(aliased)) as { id?: string }).id).toBe(seeded.orgId);
  });

  it("filters tools/list by key scope and refuses a write from a read key", async () => {
    const seeded = await seedOrg(db);
    const readKey = await mintKey(seeded.orgId, ["read"]);
    const writeKey = await mintKey(seeded.orgId, ["read", "write"]);
    const adminKey = await mintKey(seeded.orgId, ["read", "write", "admin"]);
    const app = createMcpApp({ ...mcpOptions(), path: "/mcp" });

    const read = toolsOf(
      (await rpc(app, readKey, { jsonrpc: "2.0", id: 1, method: "tools/list" })).body,
    );
    const write = toolsOf(
      (await rpc(app, writeKey, { jsonrpc: "2.0", id: 2, method: "tools/list" })).body,
    );
    const admin = toolsOf(
      (await rpc(app, adminKey, { jsonrpc: "2.0", id: 3, method: "tools/list" })).body,
    );

    expect(read).toContain("organization_get");
    expect(read).not.toContain("organization_update");
    expect(read).not.toContain("document_delete");
    expect(write).toContain("organization_get");
    expect(write).toContain("organization_update");
    expect(write).not.toContain("document_delete");
    expect(admin).toContain("organization_get");
    expect(admin).toContain("organization_update");
    expect(admin).toContain("document_delete");
    expect(admin).not.toContain("pms_connect");

    const refused = await rpc(app, readKey, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "organization_update", arguments: { callerRecognition: "off" } },
    });
    const error = errorOf(refused.body);
    expect(error.code).toBe(-32000);
    expect(error.data?.code).toBe("scope_denied");
    expect(error.data?.status).toBe(403);
    expect(error.message).toContain("write scope");
  });

  it("updates and validates disclosure settings through MCP", async () => {
    const seeded = await seedOrg(db);
    const handler = createMcpHandler(mcpOptions());
    const call = (args: object) =>
      handler.handle(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "organization_update", arguments: args },
        },
        stdioActor(seeded.orgId),
      );
    expect(JSON.parse(toolText(await call({ recordingDisclosureEnabled: false })))).toMatchObject({
      recordingDisclosureEnabled: false,
      recordingDisclosureText: null,
    });
    const invalid = await call({ recordingDisclosureText: "  " });
    expect(JSON.stringify(invalid)).toContain("validation_error");
    for (const args of [{}, { idempotencyKey: "retry-1" }, { unrelated: true }]) {
      expect(JSON.stringify(await call(args))).toContain("validation_error");
    }
    expect(
      JSON.parse(
        toolText(
          await call({ recordingDisclosureEnabled: true, recordingDisclosureText: "Custom." }),
        ),
      ),
    ).toMatchObject({
      recordingDisclosureEnabled: true,
      recordingDisclosureText: "Custom.",
    });
  });

  it("answers a handler's validation failure with the message HTTP gives", async () => {
    const a = await seedOrg(db);
    const b = await seedOrg(db, { name: "Other", phoneNumber: null });
    const app = createApp(fullDeps());
    const http = async (method: string, path: string, body?: unknown) => {
      const response = await app.request(`/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${a.apiKey}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const created = async (method: string, path: string, body: unknown) =>
      (await http(method, path, body)).body as { id: string };
    const unit = await created("POST", `/properties/${a.propertyId}/units`, { label: "1A" });
    const foreignUnit = (
      (await (
        await app.request(`/v1/properties/${b.propertyId}/units`, {
          method: "POST",
          headers: { authorization: `Bearer ${b.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ label: "9A" }),
        })
      ).json()) as { id: string }
    ).id;
    const resident = await created("POST", "/residents", {
      name: "Jo Lin",
      phone: "+15550100601",
      unitId: unit.id,
    });
    const document = await created("POST", "/documents", { title: "Pets", content: "Two pets." });
    const handler = createMcpHandler(mcpOptions());
    const cases = [
      {
        tool: "document_create",
        args: { propertyId: b.propertyId, title: "Pets", content: "Two pets." },
        request: [
          "POST",
          "/documents",
          { propertyId: b.propertyId, title: "Pets", content: "Two pets." },
        ],
        message: "property not found in this organization",
      },
      {
        tool: "document_update",
        args: { id: document.id, propertyId: b.propertyId, title: "Pets", content: "Two pets." },
        request: [
          "PUT",
          `/documents/${document.id}`,
          { propertyId: b.propertyId, title: "Pets", content: "Two pets." },
        ],
        message: "property not found in this organization",
      },
      {
        tool: "work_order_create",
        args: { propertyId: b.propertyId, title: "Leak" },
        request: ["POST", "/work-orders", { propertyId: b.propertyId, title: "Leak" }],
        message: "property not found in this organization",
      },
      {
        tool: "resident_update",
        args: { id: resident.id, unitId: foreignUnit },
        request: ["PATCH", `/residents/${resident.id}`, { unitId: foreignUnit }],
        message: "unit not found in this organization",
      },
      {
        tool: "webhook_create",
        args: { url: "https://user:secret@example.com/hook", events: ["call.completed"] },
        request: [
          "POST",
          "/webhook-endpoints",
          { url: "https://user:secret@example.com/hook", events: ["call.completed"] },
        ],
        message: "url must not include credentials",
      },
      {
        tool: "tour_slots",
        args: {
          propertyId: a.propertyId,
          from: "2030-01-07",
          through: "2030-01-08",
          earliest: "15:00",
          latest: "09:00",
        },
        request: [
          "GET",
          `/properties/${a.propertyId}/tour-slots?from=2030-01-07&through=2030-01-08&earliest=15:00&latest=09:00`,
        ],
        message: "earliest must not be later than latest",
      },
    ] as const;
    const replies: {
      tool: string;
      http: unknown[];
      mcp: unknown[];
      issues: unknown[];
    }[] = [];
    for (const item of cases) {
      const [method, path, body] = item.request as readonly [string, string, unknown?];
      const viaHttp = await http(method, path, body);
      const viaMcp = errorOf(
        await handler.handle(
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: item.tool, arguments: item.args },
          },
          stdioActor(a.orgId),
        ),
      );
      const httpError = viaHttp.body.error as { code: string; message: string; details?: unknown };
      replies.push({
        tool: item.tool,
        http: [viaHttp.status, httpError.code, httpError.message],
        mcp: [viaMcp.code, viaMcp.data?.code, viaMcp.message],
        issues: [viaMcp.data?.issues, httpError.details],
      });
    }
    expect(replies).toEqual(
      cases.map((item) => {
        const issue = replies.find((reply) => reply.tool === item.tool)?.issues[1];
        return {
          tool: item.tool,
          http: [422, "validation_error", item.message],
          mcp: [-32602, "validation_error", item.message],
          issues: [issue, issue],
        };
      }),
    );
  });

  it("returns the same body over MCP stdio and the remote CLI", async () => {
    const seeded = await seedOrg(db);
    const handler = createMcpHandler(mcpOptions());
    const mcp = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "property_list", arguments: {} },
      },
      stdioActor(seeded.orgId),
    );
    const mcpBody = JSON.parse(toolText(mcp)) as unknown;

    const app = createApp(fullDeps());
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? new URL(input)
          : input instanceof URL
            ? input
            : new URL(input.url);
      return app.request(`${url.pathname}${url.search}`, init);
    }) as typeof fetch;
    const cli = await runCli(
      [
        "--mode",
        "remote",
        "--api-url",
        "http://localhost:3000",
        "--api-key",
        seeded.apiKey,
        "property",
        "list",
      ],
      fetchImpl,
    );
    expect(cli.code, cli.stderr).toBe(0);
    expect(JSON.parse(cli.stdout)).toEqual(mcpBody);
  });

  it("never lists an operation the registry marks mcp:false", async () => {
    const seeded = await seedOrg(db);
    const handler = createMcpHandler(mcpOptions());
    const stdioNames = toolsOf(
      await handler.handle(
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        stdioActor(seeded.orgId),
      ),
    );
    expect(stdioNames).not.toContain("pms_connect");
    expect(stdioNames).not.toContain("pms_rotate");

    const app = createMcpApp({ ...mcpOptions(), path: "/mcp" });
    const adminKey = await mintKey(seeded.orgId, ["read", "write", "admin"]);
    const httpNames = toolsOf(
      (await rpc(app, adminKey, { jsonrpc: "2.0", id: 2, method: "tools/list" })).body,
    );
    expect(httpNames).not.toContain("pms_connect");
    expect(httpNames).not.toContain("pms_rotate");
  });

  it("generates the tool contract from the registry", async () => {
    const seeded = await seedOrg(db);
    const handler = createMcpHandler(mcpOptions());
    const response = await handler.handle(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      stdioActor(seeded.orgId),
    );
    const tools = (
      response as {
        result: {
          tools: {
            name: string;
            description: string;
            inputSchema: unknown;
            annotations: Record<string, unknown>;
          }[];
        };
      }
    ).result.tools;

    const read = tools.find((tool) => tool.name === "organization_get");
    expect(read?.description).toBe("Read the organization");
    expect(read?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });

    const write = tools.find((tool) => tool.name === "organization_update");
    expect(write?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: true });
    expect(write?.inputSchema).toMatchObject({
      anyOf: [
        { required: ["callerRecognition"] },
        { required: ["recordingDisclosureEnabled"] },
        { required: ["recordingDisclosureText"] },
      ],
    });

    const destructive = tools.find((tool) => tool.name === "property_delete");
    expect(destructive?.annotations).toMatchObject({ destructiveHint: true });

    const propertyGet = operationById("property.get");
    if (!propertyGet) throw new Error("property.get is missing");
    const schema = tools.find((tool) => tool.name === "property_get")?.inputSchema as {
      type?: string;
      properties?: Record<string, { type?: string }>;
      required?: string[];
    };
    expect(schema.type).toBe("object");
    expect(schema.properties?.id?.type).toBe("string");
    expect(schema.required).toContain("id");

    const expected = OPERATIONS.filter((op) => op.mcp && !op.id.startsWith("lines.")).map((op) =>
      mcpToolName(op),
    );
    expect([...tools.map((tool) => tool.name)].sort()).toEqual([...expected].sort());
  });

  it("answers bad arguments with -32602 and an operation error with its ApiError code", async () => {
    const seeded = await seedOrg(db);
    const handler = createMcpHandler(mcpOptions());

    const invalid = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "property_get", arguments: { id: "not-a-uuid" } },
      },
      stdioActor(seeded.orgId),
    );
    const invalidError = errorOf(invalid);
    expect(invalidError.code).toBe(-32602);
    expect(Array.isArray((invalidError.data as { issues?: unknown } | undefined)?.issues)).toBe(
      true,
    );

    const refinement = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "property_update", arguments: { id: randomUUID() } },
      },
      stdioActor(seeded.orgId),
    );
    const refinementError = errorOf(refinement);
    expect(refinementError.code).toBe(-32602);
    expect(Array.isArray((refinementError.data as { issues?: unknown } | undefined)?.issues)).toBe(
      true,
    );

    const missing = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "property_get", arguments: { id: randomUUID() } },
      },
      stdioActor(seeded.orgId),
    );
    const missingError = errorOf(missing);
    expect(missingError.data?.code).toBe("not_found");
    expect(missingError.message).toContain("property not found");
  });

  it("honours an idempotencyKey argument and writes the mcp audit row", async () => {
    const seeded = await seedOrg(db);
    const handler = createMcpHandler(mcpOptions());
    const actor = stdioActor(seeded.orgId);
    const call = () =>
      handler.handle(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "organization_update",
            arguments: { callerRecognition: "off", idempotencyKey: "mcp-idempotency-1" },
          },
        },
        actor,
      );

    const first = await call();
    const second = await call();
    expect(toolText(second)).toEqual(toolText(first));

    const rows = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.operationId, "organization.update"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.surface).toBe("mcp");
    expect(rows[0]?.idempotencyKey).toBe("mcp-idempotency-1");

    const [org] = await db.select().from(organizations).where(eq(organizations.id, seeded.orgId));
    expect(org?.callerRecognition).toBe("off");
  });

  it("keeps its verbose diagnostics on stderr, so stdout carries only JSON-RPC", async () => {
    const seeded = await seedOrg(db);
    const [order] = await db
      .insert(workOrders)
      .values({
        orgId: seeded.orgId,
        propertyId: seeded.propertyId,
        title: "Dripping faucet",
        description: "Kitchen tap drips",
      })
      .returning();
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", "mcp", "--verbose", "--org", seeded.orgId],
      {
        cwd: fileURLToPath(new URL("../..", import.meta.url)),
        env: {
          ...process.env,
          NODE_ENV: "test",
          TANGERINE_MODE: "local",
          TANGERINE_DB_PATH: TEST_DATABASE_PATH,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(String(chunk)));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(String(chunk)));
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      })}\n`,
    );
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "work_order_update", arguments: { id: order?.id, status: "assigned" } },
      })}\n`,
    );
    child.stdin.end();
    const [code] = await once(child, "exit");
    expect(code).toBe(0);

    const lines = stdout
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { jsonrpc?: string; id?: number; error?: unknown });
    expect(lines.map((line) => [line.jsonrpc, line.id])).toEqual([
      ["2.0", 1],
      ["2.0", 2],
    ]);
    expect(lines[1]?.error).toBeUndefined();
    expect(stderr.join("")).toContain("work order updated");
  }, 30_000);

  it("answers an unparseable stdio line with a JSON-RPC parse error, never a bare diagnostic", async () => {
    const seeded = await seedOrg(db);
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer | string) => chunks.push(String(chunk)));

    const done = runStdio(createMcpHandler(mcpOptions()), stdioActor(seeded.orgId), input, output);
    input.write("this is not json\n");
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    input.end();
    await done;

    const lines = chunks
      .join("")
      .trim()
      .split("\n")
      .map(
        (line) => JSON.parse(line) as { jsonrpc?: string; id?: unknown; error?: { code: number } },
      );
    expect(lines.map((line) => line.jsonrpc)).toEqual(["2.0", "2.0"]);
    expect(lines[0]).toMatchObject({ id: null, error: { code: -32700 } });
    expect(lines[1]?.id).toBe(1);
  });

  it("frames JSON-RPC messages by newline on stdio", async () => {
    const seeded = await seedOrg(db);
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer | string) => chunks.push(String(chunk)));

    const done = runStdio(createMcpHandler(mcpOptions()), stdioActor(seeded.orgId), input, output);
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      })}\n`,
    );
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    input.end();
    await done;

    const lines = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    expect(lines[0]?.id).toBe(1);
    const second = lines[1] as { result?: { tools?: unknown[] } };
    expect(second.result?.tools?.length ?? 0).toBeGreaterThan(0);
  });

  it("handles a message split across writes", async () => {
    const seeded = await seedOrg(db);
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer | string) => chunks.push(String(chunk)));

    const done = runStdio(createMcpHandler(mcpOptions()), stdioActor(seeded.orgId), input, output);
    const message = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" });
    input.write(message.slice(0, 12));
    input.write(message.slice(12, 30));
    input.write(`${message.slice(30)}\n`);
    input.end();
    await done;

    const parsed = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id?: number });
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.id).toBe(7);
  });

  it("dispatches the mcp command and validates its transport flags", async () => {
    const help = await runCli(["--help"], fetch);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("tangerine mcp");

    const badTransport = await runCli(["mcp", "--transport", "sse"], fetch);
    expect(badTransport.code).toBe(2);
    expect(badTransport.stderr).toContain("--transport");

    const unknown = await runCli(["mcp", "--unknown", "value"], fetch);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("unknown flag --unknown");
  });

  it("refuses work on a suspended cell", async () => {
    const app = createMcpApp({
      ...mcpOptions(),
      config: { ...config, SERVICE_STATE: "suspended" },
      path: "/mcp",
    });
    const response = await app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", host: "localhost:3000" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(503);
    expect((await response.json()) as { error?: { code?: string } }).toMatchObject({
      error: { code: "service_suspended" },
    });
  });

  it("requires an API key over HTTP", async () => {
    const app = createMcpApp({ ...mcpOptions(), path: "/mcp" });
    const response = await app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", host: "localhost:3000" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("exposes exactly eligible public registry routes and their input schemas", async () => {
    const seeded = await seedOrg(db);
    const key = await mintKey(seeded.orgId, ["read", "write", "admin"]);
    const app = createMcpApp({ ...mcpOptions(), path: "/mcp" });
    const response = await rpc(app, key, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (
      response.body as {
        result: { tools: { name: string; inputSchema: unknown; outputSchema?: unknown }[] };
      }
    ).result.tools;
    const eligible = OPERATIONS.filter(
      (op) =>
        op.http &&
        op.mcp &&
        !op.localOnly &&
        op.risk !== "credential" &&
        !op.id.startsWith("lines."),
    );
    const excludedPublicOperations: Record<string, string> = {
      "pms.connect": "Vendor credentials must not enter model context",
      "pms.rotate": "Vendor credentials must not enter model context",
      "lines.list": "The control plane bridge is not configured",
      "lines.get": "The control plane bridge is not configured",
      "lines.get-applied": "The control plane bridge is not configured",
      "lines.save-draft": "The control plane bridge is not configured",
      "lines.publish": "The control plane bridge is not configured",
    };
    const excluded = OPERATIONS.filter((op) => op.http && !eligible.includes(op));
    expect(excluded.map((op) => op.id).sort()).toEqual(
      Object.keys(excludedPublicOperations).sort(),
    );
    expect(Object.values(excludedPublicOperations).every((reason) => reason.length > 0)).toBe(true);
    expect(tools.map((tool) => tool.name).sort()).toEqual(eligible.map(mcpToolName).sort());
    for (const op of eligible) {
      const expected = z.toJSONSchema(op.input, { io: "input", unrepresentable: "any" });
      if (op.idempotencyKey || op.idempotent) {
        expected.properties = {
          ...expected.properties,
          idempotencyKey: { type: "string", minLength: 1, maxLength: 128 },
        };
        if (op.idempotencyKey === "required")
          expected.required = [...(expected.required ?? []), "idempotencyKey"];
      }
      expect(tools.find((tool) => tool.name === mcpToolName(op))?.inputSchema).toEqual(expected);
      if (op.output)
        expect(tools.find((tool) => tool.name === mcpToolName(op))?.outputSchema).toEqual(
          z.toJSONSchema(op.output, { io: "output", unrepresentable: "any" }),
        );
    }
    const document = (await (await createApp(fullDeps()).request("/openapi.json")).json()) as {
      paths: Record<string, Record<string, unknown>>;
    };
    const routes = Object.entries(document.paths)
      .flatMap(([path, methods]) => Object.keys(methods).map((method) => `${method} ${path}`))
      .sort();
    expect(routes).toEqual(
      OPERATIONS.filter((op) => op.http && !op.id.startsWith("lines."))
        .map((op) => `${op.http?.method} /v1${op.http?.path}`)
        .sort(),
    );
    const deps = fullDeps();
    const composed = createApp(deps);
    createWebChatAdapter(deps).mount(composed);
    const mounted = new Set(
      composed.routes
        .filter(
          (route) =>
            route.path.startsWith("/v1/") && (route.method !== "ALL" || !route.path.includes("*")),
        )
        .map((route) => `${route.method.toLowerCase()} ${route.path.replace(/:([^/]+)/g, "{$1}")}`),
    );
    const exclusions: Record<string, string> = {
      "get /v1/events/stream": "Long-lived event stream has no bounded tool response",
      "get /v1/widget-keys": "Widget administration is not yet a registry operation",
      "post /v1/widget-keys": "Widget administration is not yet a registry operation",
      "patch /v1/widget-keys/{id}": "Widget administration is not yet a registry operation",
      "delete /v1/widget-keys/{id}": "Widget administration is not yet a registry operation",
      ...Object.fromEntries(
        OPERATIONS.filter(
          (op) => op.idempotencyKey === "required" && !op.id.startsWith("lines."),
        ).map((op) => [`all /v1${op.http?.path}`, "Validates the required idempotency key"]),
      ),
      ...Object.fromEntries(
        OPERATIONS.filter((op) => op.id.startsWith("lines.")).map((op) => [
          `${op.http?.method} /v1${op.http?.path}`,
          "Line setup is unsupported without the bridge",
        ]),
      ),
    };
    expect([...mounted].sort()).toEqual([...routes, ...Object.keys(exclusions)].sort());
    expect(Object.values(exclusions).every((reason) => reason.length > 0)).toBe(true);
    for (const op of OPERATIONS.filter((item) => !eligible.includes(item))) {
      for (const name of new Set([op.id, mcpToolName(op)])) {
        const refused = await rpc(app, key, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name, arguments: {} },
        });
        expect(errorOf(refused.body).code, name).toBe(-32602);
      }
    }
  });

  it("shares the mounted API budget across SDK MCP and REST, isolated by key", async () => {
    const seeded = await seedOrg(db);
    const otherKey = await mintKey(seeded.orgId, ["read"]);
    const deps = fullDeps();
    deps.config = { ...config, API_RATE_LIMIT_REQUESTS: 6, API_RATE_LIMIT_WINDOW_SECONDS: 60 };
    const app = createApp(deps);
    const client = new Client({ name: "integration-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL("http://localhost:3000/mcp"), {
      requestInit: {
        headers: { host: "localhost:3000", authorization: `Bearer ${seeded.apiKey}` },
      },
      fetch: async (input, init) => app.fetch(new Request(input, init)),
    });
    await client.connect(transport);
    const listed = await client.listTools();
    expect(listed.tools.some((tool) => tool.name === "organization_get")).toBe(true);
    expect(listed.tools.some((tool) => tool.name === "backup_status")).toBe(false);
    await expect(client.callTool({ name: "backup_status", arguments: {} })).rejects.toThrow();
    const rest = await app.request("/v1/organization", {
      headers: { authorization: `Bearer ${seeded.apiKey}` },
    });
    expect(rest.status).toBe(200);
    const limited = await app.request("/v1/organization", {
      headers: { authorization: `Bearer ${seeded.apiKey}` },
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(
      (await app.request("/v1/organization", { headers: { authorization: `Bearer ${otherKey}` } }))
        .status,
    ).toBe(200);
    await client.close();
  });

  it("limits the standalone HTTP transport by key", async () => {
    const seeded = await seedOrg(db);
    const app = createMcpApp({
      ...mcpOptions(),
      config: { ...config, API_RATE_LIMIT_REQUESTS: 1 },
      path: "/mcp",
    });
    const message = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await rpc(app, seeded.apiKey, message)).status).toBe(200);
    const limited = await rpc(app, seeded.apiKey, message);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("validates host, origin and request size before dispatch", async () => {
    const seeded = await seedOrg(db);
    const app = createMcpApp({ ...mcpOptions(), path: "/mcp" });
    const headers = {
      host: "localhost:3000",
      authorization: `Bearer ${seeded.apiKey}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const request = (overrides: Record<string, string>, body = "{}") =>
      app.request("/mcp", { method: "POST", headers: { ...headers, ...overrides }, body });
    expect((await request({ host: "attacker.test" })).status).toBe(403);
    expect((await request({ origin: "https://attacker.test" })).status).toBe(403);
    expect((await request({ "content-length": "2097153" })).status).toBe(413);
    expect((await request({}, "x".repeat(2097153))).status).toBe(413);
  });

  it("aborts a stalled request body", async () => {
    const seeded = await seedOrg(db);
    const app = createMcpApp({ ...mcpOptions(), path: "/mcp" });
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel: () => {
        cancelled = true;
      },
    });
    const request = new Request("http://localhost:3000/mcp", {
      method: "POST",
      headers: {
        host: "localhost:3000",
        authorization: `Bearer ${seeded.apiKey}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const response = await app.fetch(request);
    expect(response.status).toBe(408);
    expect(cancelled).toBe(true);
  });

  it("enforces property restrictions and audits an HTTP MCP call", async () => {
    const seeded = await seedOrg(db);
    const key = generateApiKey();
    await db.insert(apiKeys).values({
      orgId: seeded.orgId,
      name: "restricted",
      prefix: key.prefix,
      keyHash: key.keyHash,
      scopes: ["read"],
      propertyIds: [],
    });
    const app = createMcpApp({ ...mcpOptions(), path: "/mcp" });
    const call = (token: string) =>
      rpc(app, token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "property_get", arguments: { id: seeded.propertyId } },
      });
    expect(errorOf((await call(key.key)).body).data?.status).toBe(403);
    expect(JSON.parse(toolText((await call(seeded.apiKey)).body))).toMatchObject({
      id: seeded.propertyId,
    });
    const rows = await db.select().from(auditLog).where(eq(auditLog.operationId, "property.get"));
    expect(rows.some((row) => row.surface === "mcp" && row.keyId !== null)).toBe(true);
  });
});
