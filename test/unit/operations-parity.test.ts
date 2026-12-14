import { describe, expect, it } from "vitest";
import { inputJsonSchema } from "../../src/cli/operations.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { buildTools } from "../../src/mcp/tools.js";
import { OPERATIONS, operationByCli, operationById } from "../../src/operations/registry.js";
import { assertAllowed } from "../../src/operations/run.js";
import { describeSchema } from "../../src/operations/schema.js";
import {
  cliWords,
  isLocalOperator,
  mcpToolName,
  RISKS,
  SCOPES,
  scopeForRisk,
} from "../../src/operations/types.js";
import { commitSchema, committedSchema } from "./schema-snapshot.js";

const ID_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;
const SECRET_FIELD = /credential|secret|token|password|key$/i;

function fakeDeps(): Deps {
  const config = {
    NODE_ENV: "test",
    PUBLIC_BASE_URL: "http://localhost:3000",
    SERVICE_STATE: "active",
    INTERNAL_API_TOKEN: "",
    WEB_CHAT_ENABLED: false,
    PMS_CREDENTIAL_KEYS: [],
    TELEPHONY_PROVIDER: "retell",
  } as unknown as Deps["config"];
  const noop = () => undefined;
  return {
    config,
    log: {
      child: () => fakeDepsLog(),
      info: noop,
      warn: noop,
      error: noop,
      debug: noop,
    } as unknown as Deps["log"],
    db: {} as Deps["db"],
    metrics: {} as Deps["metrics"],
    telemetry: null,
    anthropic: {} as Deps["anthropic"],
    twilio: null,
    callStore: {} as Deps["callStore"],
    voiceAgentFactory: {} as Deps["voiceAgentFactory"],
    triage: {} as Deps["triage"],
    pmsRegistry: {} as Deps["pmsRegistry"],
  };
}

function fakeDepsLog(): Deps["log"] {
  const noop = () => undefined;
  const log = { info: noop, warn: noop, error: noop, debug: noop } as unknown as Deps["log"];
  (log as unknown as { child: () => Deps["log"] }).child = () => log;
  return log;
}

async function openapiPaths(): Promise<{ method: string; path: string }[]> {
  const app = createApp(fakeDeps());
  const response = await app.request("/openapi.json");
  expect(response.status).toBe(200);
  const document = (await response.json()) as { paths: Record<string, Record<string, unknown>> };
  return Object.entries(document.paths).flatMap(([path, methods]) =>
    Object.keys(methods).map((method) => ({ method: method.toUpperCase(), path })),
  );
}

describe("operations registry", () => {
  it("allows report operations to a key with only write scope", () => {
    const actor = {
      surface: "mcp" as const,
      orgId: "org",
      keyId: "key",
      scopes: ["write" as const],
      propertyIds: [],
    };
    for (const id of ["reports.create", "reports.get"]) {
      const op = operationById(id);
      expect(op).toBeDefined();
      if (!op) throw new Error("Report operation is missing");
      expect(() => assertAllowed(op, actor)).not.toThrow();
      expect(buildTools(actor).map((tool) => tool.name)).toContain(mcpToolName(op));
    }
  });
  it("has stable, unique identifiers and a scope for every risk", () => {
    const ids = new Set<string>();
    for (const op of OPERATIONS) {
      expect(op.id, op.id).toMatch(ID_PATTERN);
      expect(ids.has(op.id), `${op.id} is declared twice`).toBe(false);
      ids.add(op.id);
      const scope = ["tour.feed-create", "tour.feed-rotate", "tour.feed-revoke"].includes(op.id)
        ? "admin"
        : [
              "reports.create",
              "numbers.quote-purchase",
              "numbers.quote-removal",
              "numbers.confirm-purchase",
              "numbers.confirm-removal",
            ].includes(op.id)
          ? "read"
          : scopeForRisk(op.risk);
      expect(op.scope).toBe(scope);
      expect(op.summary.length).toBeGreaterThan(0);
    }
  });

  it("gives every operation a unique CLI command and MCP name", () => {
    const words = new Set<string>();
    const tools = new Set<string>();
    for (const op of OPERATIONS) {
      const path = cliWords(op);
      if (path) {
        const joined = path.join(" ");
        expect(words.has(joined), `${joined} is declared twice`).toBe(false);
        words.add(joined);
        expect(operationByCli(path)?.id).toBe(op.id);
      }
      if (op.mcp) {
        const tool = mcpToolName(op);
        expect(tools.has(tool), `${tool} is declared twice`).toBe(false);
        tools.add(tool);
      }
    }
  });

  it("demands a plan for destructive and routing operations", () => {
    for (const op of OPERATIONS) {
      if (op.risk === "destructive" || op.risk === "routing") {
        expect(op.plan, `${op.id} must describe a dry run`).toBeTypeOf("function");
      }
      if (op.localOnly) expect(op.http, `${op.id} is local but declares a route`).toBeUndefined();
    }
  });

  it("requires the admin scope for every risk a write key may not take", () => {
    expect(Object.fromEntries(RISKS.map((risk) => [risk, scopeForRisk(risk)]))).toEqual({
      read: "read",
      write: "write",
      destructive: "admin",
      credential: "admin",
      routing: "admin",
    });
  });

  it("keeps backups, migrations, API keys and the audit trail local-only", () => {
    for (const prefix of ["backup.", "migrate.", "apikey.", "audit."]) {
      const ops = OPERATIONS.filter((op) => op.id.startsWith(prefix));
      expect(ops.length, prefix).toBeGreaterThan(0);
      for (const op of ops) {
        expect(op.localOnly, `${op.id} must be local-only`).toBe(true);
        expect(op.http, `${op.id} must not declare a route`).toBeUndefined();
      }
    }
  });

  it("treats only a keyless local CLI or stdio MCP actor as the local operator", () => {
    const actor = (surface: "http" | "cli-local" | "cli-remote" | "mcp", keyId: string | null) => ({
      surface,
      orgId: "org",
      keyId,
      scopes: ["read" as const],
      propertyIds: null,
    });
    expect(isLocalOperator(actor("cli-local", null))).toBe(true);
    expect(isLocalOperator(actor("mcp", null))).toBe(true);
    expect(isLocalOperator(actor("mcp", "key"))).toBe(false);
    expect(isLocalOperator(actor("cli-local", "key"))).toBe(false);
    expect(isLocalOperator(actor("http", null))).toBe(false);
    expect(isLocalOperator(actor("cli-remote", null))).toBe(false);
  });

  it("gives every path, query and body field of a route a CLI flag", () => {
    const keys = (schema: unknown) =>
      Object.keys((schema as { shape?: object } | undefined)?.shape ?? {});
    for (const op of OPERATIONS) {
      if (!op.http) continue;
      const flags = Object.keys(inputJsonSchema(op).properties ?? {});
      for (const field of [
        ...keys(op.http.params),
        ...keys(op.http.query),
        ...keys(op.http.body),
      ]) {
        expect(flags, `${op.id} has no --${field} flag`).toContain(field);
      }
    }
  });

  it("redacts every secret-shaped input field", () => {
    for (const op of OPERATIONS) {
      const fields = Object.keys((op.input as unknown as { shape?: object }).shape ?? {});
      for (const field of fields) {
        if (!SECRET_FIELD.test(field)) continue;
        expect(op.redact ?? [], `${op.id}.${field} must be redacted`).toContain(field);
      }
    }
  });
});

describe("surface parity", () => {
  it("publishes the organization update's nonempty body on all surfaces", async () => {
    const operation = operationById("organization.update");
    if (!operation) throw new Error("organization.update is missing");
    const anyOf = [
      { required: ["callerRecognition"] },
      { required: ["recordingDisclosureEnabled"] },
      { required: ["recordingDisclosureText"] },
    ];
    expect(inputJsonSchema(operation)).toMatchObject({ anyOf });
    expect(describeSchema([operation]).operations[0]?.input).toMatchObject({ anyOf });
    const response = await createApp(fakeDeps()).request("/openapi.json");
    const document = (await response.json()) as {
      components: { schemas: Record<string, { anyOf?: unknown }> };
    };
    expect(document.components.schemas.UpdateOrganization?.anyOf).toEqual(anyOf);
  });

  it("rejects an unknown input key over MCP wherever HTTP rejects it", () => {
    const unknownKeyIssues = (schema: { safeParse(value: unknown): unknown } | undefined) =>
      (
        schema?.safeParse({ unknownKeyProbe: true }) as
          | { error?: { issues: { code: string }[] } }
          | undefined
      )?.error?.issues.filter((issue) => issue.code === "unrecognized_keys") ?? [];
    for (const op of OPERATIONS) {
      if (!op.http?.body) continue;
      const http = unknownKeyIssues(op.http.body);
      const mcp = unknownKeyIssues(op.input);
      if (http.length > 0) expect(mcp, op.id).toEqual(http);
      else if (mcp.length > 0) expect(op.strictInput, op.id).toBe(true);
    }
  });

  it("derives every MCP tool from the published schema document", () => {
    const localOperator = {
      surface: "mcp" as const,
      orgId: "org",
      keyId: null,
      scopes: SCOPES,
      propertyIds: null,
    };
    const tools = buildTools(localOperator, true);
    const documented = describeSchema(OPERATIONS).operations.filter((entry) => entry.mcp);
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      documented.map((entry) => entry.mcpTool).sort(),
    );
    for (const tool of tools) {
      const entry = documented.find((candidate) => candidate.mcpTool === tool.name);
      const op = entry && operationById(entry.id);
      if (!entry || !op) throw new Error(`${tool.name} has no schema document entry`);
      expect(entry.mcpTool, entry.id).toBe(mcpToolName(op));
      expect(tool.description, entry.id).toBe(entry.summary);
      const input = entry.input as { properties?: Record<string, unknown>; required?: string[] };
      expect(input.properties ?? {}, entry.id).not.toHaveProperty("idempotencyKey");
      const takesKey = op.idempotencyKey !== undefined || entry.idempotent;
      const expected = takesKey
        ? {
            ...input,
            properties: {
              ...input.properties,
              idempotencyKey: { type: "string", minLength: 1, maxLength: 128 },
            },
            ...(op.idempotencyKey === "required"
              ? { required: [...(input.required ?? []), "idempotencyKey"] }
              : {}),
          }
        : input;
      expect(tool.inputSchema, entry.id).toEqual(expected);
      expect((tool as { outputSchema?: unknown }).outputSchema, entry.id).toEqual(
        entry.output ?? undefined,
      );
    }
  });

  it("publishes exactly the routes the registry declares", async () => {
    const published = await openapiPaths();
    const declared = OPERATIONS.filter((op) => op.http && !op.id.startsWith("lines.")).map(
      (op) => ({
        method: op.http?.method.toUpperCase() ?? "",
        path: `/v1${op.http?.path ?? ""}`,
      }),
    );
    const key = (route: { method: string; path: string }) => `${route.method} ${route.path}`;
    expect(new Set(published.map(key))).toEqual(new Set(declared.map(key)));
    expect(published.length).toBe(declared.length);
  });

  it("resolves every published route back to exactly one operation", async () => {
    const published = await openapiPaths();
    for (const route of published) {
      const id = decodeURIComponent(route.path.replace(/^\/v1/, ""));
      const matches = OPERATIONS.filter(
        (op) => op.http && op.http.method.toUpperCase() === route.method && op.http.path === id,
      );
      expect(matches.length, `${route.method} ${route.path} resolves to ${matches.length}`).toBe(1);
    }
  });
});

describe("schema snapshot", () => {
  it("matches the committed document", async () => {
    const actual = describeSchema(OPERATIONS);
    const expected = await committedSchema();
    if (expected === null || process.env.UPDATE_SCHEMA_SNAPSHOT === "1") {
      await commitSchema(actual);
      return;
    }
    expect(actual).toEqual(expected);
  });
});
