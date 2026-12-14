import type Anthropic from "@anthropic-ai/sdk";
import pino from "pino";
import type { Twilio } from "twilio";
import { describe, expect, it, vi } from "vitest";
import type { CallStore } from "../../src/calls/store.js";
import { loadConfig } from "../../src/config.js";
import type { Db } from "../../src/db/client.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { createMetrics } from "../../src/metrics.js";

const base = {
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "https://tangerine.example.test",
  DATABASE_URL: "postgres://unused/unused",
  ANTHROPIC_API_KEY: "test",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test",
};

const TOKEN = "internal-token-0123456789";

function buildDeps(env: Record<string, string> = {}, db: unknown = {}): Deps {
  return {
    config: loadConfig({ ...base, ...env }),
    log: pino({ level: "silent" }),
    db: db as Db,
    metrics: createMetrics(),
    telemetry: null,
    anthropic: {} as unknown as Anthropic,
    twilio: {} as unknown as Twilio,
    callStore: {} as CallStore,
    voiceAgentFactory: {
      create: () => {
        throw new Error("voice agent is not used by these routes");
      },
    },
    triage: { run: vi.fn() },
    pmsRegistry: new Map(),
  };
}

const unavailableDb = {
  execute: async () => {
    throw new Error("database is down");
  },
  select: () => {
    throw new Error("database is down");
  },
};

async function get(deps: Deps, path: string, token?: string) {
  const app = createApp(deps);
  const headers: Record<string, string> = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  const response = await app.request(path, { headers });
  const text = await response.text();
  return {
    status: response.status,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

describe("GET /version", () => {
  it("reports the package version and unknown build metadata when the builder set none", async () => {
    const { status, json } = await get(buildDeps(), "/version");
    expect(status).toBe(200);
    expect(json).toEqual({ version: "0.1.0", commit: "unknown", builtAt: null });
  });

  it("reports the commit and build time the image was built with", async () => {
    const { json } = await get(
      buildDeps({ GIT_COMMIT: "e0ffa1a", BUILT_AT: "2026-11-04T18:04:10.000Z" }),
      "/version",
    );
    expect(json).toEqual({
      version: "0.1.0",
      commit: "e0ffa1a",
      builtAt: "2026-11-04T18:04:10.000Z",
    });
  });

  it("is public and stays out of the OpenAPI document", async () => {
    const app = createApp(buildDeps({ INTERNAL_API_TOKEN: TOKEN }));
    const doc = (await (await app.request("/openapi.json")).json()) as { paths: object };
    expect(Object.keys(doc.paths)).not.toContain("/version");
    expect(Object.keys(doc.paths).some((path) => path.startsWith("/internal/"))).toBe(false);
  });
});

describe("GET /metrics", () => {
  it("does not exist unless metrics are enabled", async () => {
    expect((await get(buildDeps(), "/metrics")).status).toBe(404);
  });
});

describe("internal routes", () => {
  it("are not mounted at all without INTERNAL_API_TOKEN", async () => {
    expect((await get(buildDeps(), "/internal/usage")).status).toBe(404);
    expect((await get(buildDeps(), "/internal/status")).status).toBe(404);
  });

  it("reject a missing, malformed or wrong token with 401", async () => {
    const deps = buildDeps({ INTERNAL_API_TOKEN: TOKEN });
    for (const token of [undefined, "", "wrong", `${TOKEN}x`]) {
      const { status, json } = await get(deps, "/internal/usage", token);
      expect(status).toBe(401);
      expect(json).toEqual({
        error: { code: "unauthorized", message: "missing or invalid internal token" },
      });
    }
    expect((await get(deps, "/internal/status", "wrong")).status).toBe(401);
  });

  it("never write a presented or configured token to the log", async () => {
    const lines: string[] = [];
    const deps = {
      ...buildDeps({ INTERNAL_API_TOKEN: TOKEN }, unavailableDb),
      log: pino({ level: "trace" }, { write: (line: string) => lines.push(line) }),
    };
    const sameLength = `${TOKEN.slice(0, -1)}x`;
    for (const token of [sameLength, "short-token", TOKEN]) {
      await get(deps, "/internal/usage", token);
      await get(deps, "/internal/status", token);
    }
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of [TOKEN, sameLength, "short-token"]) {
      expect(lines.join("\n")).not.toContain(secret);
    }
  });

  it("answers 503 when the database is unavailable", async () => {
    const deps = buildDeps({ INTERNAL_API_TOKEN: TOKEN }, unavailableDb);
    const usage = await get(deps, "/internal/usage", TOKEN);
    expect(usage.status).toBe(503);
    expect(usage.json).toEqual({
      error: { code: "database_unavailable", message: "database unavailable" },
    });
  });

  it("reports the live call sessions the process counts", async () => {
    const deps = {
      ...buildDeps({ INTERNAL_API_TOKEN: TOKEN }, unavailableDb),
      liveCallSessions: () => 3,
    };
    const { json } = await get(deps, "/internal/status", TOKEN);
    expect((json as { telephony: { liveCallSessions: unknown } }).telephony.liveCallSessions).toBe(
      3,
    );
  });

  it("reports not ready, with unknown database facts, when the probe fails", async () => {
    const deps = buildDeps({ INTERNAL_API_TOKEN: TOKEN }, unavailableDb);
    const { status, json } = await get(deps, "/internal/status", TOKEN);
    expect(status).toBe(200);
    expect(json).toEqual({
      ready: false,
      bootstrapped: null,
      orgCount: null,
      schemaVersion: null,
      telephony: {
        provider: "twilio",
        bindings: 0,
        lineBindings: [],
        routingSupported: true,
        expandedWorkflowsSupported: true,
        lineBindingsApplyLive: true,
        previousSocketSecretSupported: true,
        liveCallSessions: null,
      },
      suspended: false,
    });
  });
});

describe("suspended service state", () => {
  const suspended = { SERVICE_STATE: "suspended" };

  it("answers every /v1 route with the documented 503 before authentication", async () => {
    const deps = buildDeps(suspended);
    for (const path of ["/v1/properties", "/v1/calls", "/v1/work-orders"]) {
      const { status, json } = await get(deps, path);
      expect(status).toBe(503);
      expect(json).toEqual({
        error: {
          code: "service_suspended",
          message: "This Tangerine is suspended. Update billing to resume.",
        },
      });
    }
  });

  it("refuses the event stream with the documented 503 before authentication", async () => {
    const { status, json } = await get(buildDeps(suspended), "/v1/events/stream");
    expect(status).toBe(503);
    expect(json).toEqual({
      error: {
        code: "service_suspended",
        message: "This Tangerine is suspended. Update billing to resume.",
      },
    });
  });

  it("keeps the operational endpoints working", async () => {
    const deps = buildDeps({ ...suspended, INTERNAL_API_TOKEN: TOKEN }, unavailableDb);
    expect((await get(deps, "/healthz")).json).toEqual({ status: "ok" });
    expect((await get(deps, "/version")).status).toBe(200);
    const status = await get(deps, "/internal/status", TOKEN);
    expect(status.status).toBe(200);
    expect(status.json.suspended).toBe(true);
  });

  it("leaves an active service authenticating as before", async () => {
    const { status, json } = await get(buildDeps(), "/v1/properties");
    expect(status).toBe(401);
    expect(json).toEqual({
      error: { code: "unauthorized", message: "missing or invalid API key" },
    });
  });
});
