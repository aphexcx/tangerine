import { randomUUID } from "node:crypto";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT, exitCodeFor, runLocal, runRemote } from "../../src/cli/operations.js";
import { loadConfig } from "../../src/config.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { createMcpHandler } from "../../src/mcp/server.js";
import { buildTools } from "../../src/mcp/tools.js";
import { OPERATIONS } from "../../src/operations/registry.js";
import {
  type Actor,
  mcpToolName,
  type Operation,
  type OperationServices,
} from "../../src/operations/types.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const config = loadConfig({
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://localhost:3000",
  TANGERINE_DB_PATH: TEST_DATABASE_PATH,
  ANTHROPIC_API_KEY: "test-key",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test-token",
});
const log = pino({ level: "silent" });
const services: OperationServices = {
  triage: { run: vi.fn() } as unknown as OperationServices["triage"],
  metrics: {} as OperationServices["metrics"],
  pmsRegistry: new Map() as OperationServices["pmsRegistry"],
};
const deps: Deps = {
  config,
  log,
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
const parsed = { words: [], flags: {}, bare: new Set<string>() };

const unhonored = OPERATIONS.filter((op) => op.notIdempotent !== undefined);

function refusal(op: Operation) {
  return {
    code: "idempotency_key_not_accepted",
    message: expect.stringMatching(
      new RegExp(
        `^${op.id.replace(".", "\\.")} does not accept an Idempotency-Key: it is not idempotent \\(${op.notIdempotent}\\) because .+`,
      ),
    ),
  };
}

describe("writes that do not honor an idempotency key", () => {
  it("refuse an idempotencyKey argument over MCP and never declare one", async () => {
    const org = await seedOrg(db);
    const actor: Actor = {
      surface: "mcp",
      orgId: org.orgId,
      keyId: null,
      scopes: ["read", "write", "admin"],
      propertyIds: null,
    };
    const tools = new Map(buildTools(actor, true).map((tool) => [tool.name, tool]));
    const handler = createMcpHandler({ db, config, log, services });
    const overMcp = unhonored.filter((op) => op.mcp);
    expect(overMcp.length).toBeGreaterThan(0);
    for (const op of overMcp) {
      const tool = tools.get(mcpToolName(op));
      expect(tool, op.id).toBeDefined();
      expect(tool?.inputSchema.properties ?? {}, op.id).not.toHaveProperty("idempotencyKey");
      const response = await handler.handle(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: mcpToolName(op), arguments: { idempotencyKey: "retry" } },
        },
        actor,
      );
      expect(response, op.id).toMatchObject({
        error: { code: -32602, message: "Unexpected idempotencyKey" },
      });
    }
  });

  it("refuse an Idempotency-Key header over HTTP and document the refusal", async () => {
    const org = await seedOrg(db);
    const app = createApp(deps);
    const overHttp = unhonored.filter((op) => op.http);
    expect(overHttp.length).toBeGreaterThan(0);
    const doc = (await (await app.request("/openapi.json")).json()) as {
      paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
    };
    for (const op of overHttp) {
      const http = op.http;
      if (!http) continue;
      expect(doc.paths[`/v1${http.path}`]?.[http.method]?.responses, op.id).toHaveProperty("400");
      const path = `/v1${http.path.replace(/\{[^}]+\}/g, () => randomUUID())}`;
      const send = (headers: Record<string, string>) =>
        app.request(path, {
          method: http.method.toUpperCase(),
          headers: {
            authorization: `Bearer ${org.apiKey}`,
            "content-type": "application/json",
            ...headers,
          },
          ...(http.body ? { body: "{}" } : {}),
        });
      const refused = await send({ "idempotency-key": "retry" });
      expect(refused.status, op.id).toBe(400);
      expect(await refused.json(), op.id).toEqual({
        error: { ...refusal(op), requestId: expect.any(String) },
      });
      const unkeyed = (await (await send({})).json()) as { error?: { code?: string } };
      expect(unkeyed.error?.code, op.id).not.toBe("idempotency_key_not_accepted");
    }
  });

  it("refuse --idempotency-key from the CLI, locally and before a remote request", async () => {
    const org = await seedOrg(db);
    for (const op of unhonored) {
      const local = runLocal(
        op,
        { config, log, services, connect: async () => ({ db, close: () => {} }), orgId: org.orgId },
        { parsed, input: {}, idempotencyKey: "retry", dryRun: false },
      );
      await expect(local, op.id).rejects.toMatchObject({ status: 400, ...refusal(op) });
      expect(exitCodeFor(await local.catch((err: unknown) => err)), op.id).toBe(EXIT.usage);
      if (!op.http) continue;
      const fetchImpl = vi.fn<typeof fetch>();
      await expect(
        runRemote(
          op,
          { baseUrl: "http://tangerine.invalid", apiKey: org.apiKey, orgId: org.orgId },
          { parsed, input: {}, idempotencyKey: "retry", dryRun: false },
          fetchImpl,
        ),
        op.id,
      ).rejects.toMatchObject({ status: 400, ...refusal(op) });
      expect(fetchImpl, op.id).not.toHaveBeenCalled();
    }
  });
});
