import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createMcpHandler } from "../../src/mcp/server.js";
import { createMetrics } from "../../src/metrics.js";
import type { OperationServices } from "../../src/operations/types.js";

const config = loadConfig({
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://localhost:3000",
  ANTHROPIC_API_KEY: "test",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test",
});

const services: OperationServices = {
  triage: { run: vi.fn() } as unknown as OperationServices["triage"],
  metrics: createMetrics(),
  pmsRegistry: new Map() as OperationServices["pmsRegistry"],
};

describe("MCP operation errors", () => {
  it("answers a raw driver error with a generic internal error, never its message or stack", async () => {
    const driverError = new Error(
      "Failed query: insert into residents values (?) params: Dana Reyes,555-0101",
    );
    const db = new Proxy(
      {},
      {
        get() {
          throw driverError;
        },
      },
    );
    const handler = createMcpHandler({
      db: db as never,
      config,
      log: pino({ level: "silent" }),
      services,
    });
    const response = await handler.handle(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "organization_get", arguments: {} },
      },
      { surface: "mcp", orgId: "org-1", keyId: null, scopes: ["read"], propertyIds: null },
    );
    expect(response).toMatchObject({ id: 1, error: { message: "internal error" } });
    const wire = JSON.stringify(response);
    expect(wire).not.toContain("Dana Reyes");
    expect(wire).not.toContain(driverError.stack?.split("\n")[1]?.trim() ?? "at ");
  });
});
