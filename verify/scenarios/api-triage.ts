import assert from "node:assert/strict";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type Triage = {
  id: string;
  orgId: string;
  callId: string | null;
  propertyId: string | null;
  category: string;
  urgency: string;
  responsibility: string;
  summary: string;
  recommendedAction: string;
  requiresVendor: boolean;
  vendorTrade: string | null;
  citations: unknown[];
  confidence: number;
  model: string;
};

const UNKNOWN = "00000000-0000-4000-8000-0000000000ee";
const CEILING =
  "Water is dripping through the bathroom ceiling of unit 2B from the unit above. It started this morning and is getting worse.";
const LOCK = "The front door lock sticks and the key is hard to turn.";

export const apiTriage: Scenario = {
  name: "api-triage",
  summary:
    "An operator triages free text through HTTP and MCP and gets a persisted triage from recorded model replies; invalid input, an unknown or foreign property, a key for another property or without a property, and a read-only key are refused the same way on both transports before the model is asked; an idempotent triage replays to organization-wide keys only, and a property-scoped key cannot replay even its own.",
  proves: ["api.triage.create", "mcp.triage.create"],
  line: { kind: "legacy" },
  async run({ cell, world, observe }) {
    const home = world.propertyId;
    const other = JSON.parse(await cell.cli(["org", "create", "--name", "Birch Lane Rentals"])) as {
      orgId: string;
      apiKey: string;
    };
    const as = async (key: string, body: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(`${cell.url}/v1/triage`, {
        method: "POST",
        headers: {
          host: PUBLIC_HOST,
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null };
    };
    const httpError = (reply: { status: number; body: unknown }) => {
      const error = (
        reply.body as {
          error?: { code: string; message: string; details?: { path: (string | number)[] }[] };
        } | null
      )?.error;
      return {
        status: reply.status,
        code: error?.code ?? null,
        message: error?.message ?? null,
        fields: error?.details?.map((d) => d.path.join(".")) ?? null,
      };
    };
    const key = async (name: string, scopes: string, propertyIds?: string) =>
      (
        JSON.parse(
          await cell.cli([
            "apikey",
            "create",
            "--org",
            world.orgId,
            "--name",
            name,
            "--scopes",
            scopes,
            ...(propertyIds ? ["--property-ids", propertyIds] : []),
          ]),
        ) as { apiKey: string }
      ).apiKey;
    const triagesIn = (orgId: string) =>
      cell
        .query<{ property_id: string | null }>(
          "select property_id from triages where org_id = ? and call_id is null order by created_at, id",
          orgId,
        )
        .map((row) => row.property_id === home);
    const storedRow = (id: string) =>
      cell
        .query<{
          category: string;
          urgency: string;
          summary: string;
          vendor_trade: string | null;
        }>("select category, urgency, summary, vendor_trade from triages where id = ?", id)
        .map((row) => ({ ...row }));
    const modelTurns = async () => {
      const response = await fetch(`${cell.harness.fakesUrl}/__verify/state`, {
        headers: { "x-verify-token": cell.harness.controlToken },
      });
      const { journal } = (await response.json()) as {
        journal: { service: string; outcome: string }[];
      };
      return journal.filter(({ service }) => service === "anthropic").map(({ outcome }) => outcome);
    };
    const view = (t: Triage) => ({
      org: t.orgId === world.orgId,
      callId: t.callId,
      property: t.propertyId === null ? null : t.propertyId === home,
      category: t.category,
      urgency: t.urgency,
      responsibility: t.responsibility,
      requiresVendor: t.requiresVendor,
      vendorTrade: t.vendorTrade,
      citations: t.citations.length,
      confidence: t.confidence,
      model: t.model,
      summary: t.summary,
      recommendedAction: t.recommendedAction,
    });

    const ceilingInput = { text: CEILING, propertyId: home };
    const ceiling = await as(cell.apiKey, ceilingInput);
    assert.equal(ceiling.status, 200, JSON.stringify(httpError(ceiling)));
    const ceilingTriage = (ceiling.body as { triage: Triage }).triage;
    const lock = (
      await cell.mcp<{ triage: Triage }>("triage_create", {
        text: LOCK,
        context: { residentName: "Dana Reyes", unitLabel: "2B" },
      })
    ).triage;
    const created = { ceiling: view(ceilingTriage), lock: view(lock) };
    assert.deepEqual(
      [storedRow(ceilingTriage.id), storedRow(lock.id)],
      [ceilingTriage, lock].map((t) => [
        {
          category: t.category,
          urgency: t.urgency,
          summary: t.summary,
          vendor_trade: t.vendorTrade,
        },
      ]),
    );
    const turnsBeforeRefusals = await modelTurns();

    const reader = await key("Maintenance auditor", "read");
    const annexKey = await key(
      "Annex desk",
      "read,write",
      (
        await cell.api<{ id: string }>("POST", "/properties", {
          name: "Maple Court Annex",
          address: "102 Maple Street, Springfield, IL 62701",
        })
      ).id,
    );
    const homeKey = await key("Maple Court desk", "read,write", home);
    const refusals = {
      emptyHttp: httpError(await as(cell.apiKey, { text: "" })),
      emptyMcp: await cell.mcpRejection("triage_create", { text: "" }),
      unknownHttp: httpError(await as(cell.apiKey, { text: CEILING, propertyId: UNKNOWN })),
      unknownMcp: await cell.mcpRejection(
        "triage_create",
        { text: CEILING, propertyId: UNKNOWN },
        cell.apiKey,
        { message: true },
      ),
      foreignHttp: httpError(await as(other.apiKey, ceilingInput)),
      foreignMcp: await cell.mcpRejection("triage_create", ceilingInput, other.apiKey, {
        message: true,
      }),
      otherPropertyHttp: httpError(await as(annexKey, ceilingInput)),
      otherPropertyMcp: await cell.mcpRejection("triage_create", ceilingInput, annexKey, {
        message: true,
      }),
      noPropertyHttp: httpError(await as(homeKey, { text: LOCK })),
      noPropertyMcp: await cell.mcpRejection("triage_create", { text: LOCK }, homeKey, {
        message: true,
      }),
      readOnlyHttp: httpError(await as(reader, ceilingInput)),
      readOnlyMcp: await cell.mcpRejection("triage_create", ceilingInput, reader, {
        message: true,
      }),
    };

    assert.deepEqual(await modelTurns(), turnsBeforeRefusals);

    const firstKeyed = await as(cell.apiKey, ceilingInput, { "idempotency-key": "triage-ceiling" });
    const againKeyed = await as(cell.apiKey, ceilingInput, { "idempotency-key": "triage-ceiling" });
    const againMcp = await cell.mcp<{ triage: Triage }>("triage_create", {
      ...ceilingInput,
      idempotencyKey: "triage-ceiling",
    });
    const reusedHttp = httpError(
      await as(
        cell.apiKey,
        { text: LOCK, propertyId: home },
        { "idempotency-key": "triage-ceiling" },
      ),
    );
    const reusedMcp = await cell.mcpRejection(
      "triage_create",
      { text: LOCK, propertyId: home, idempotencyKey: "triage-ceiling" },
      cell.apiKey,
      { message: true },
    );
    const scopedFirst = await as(homeKey, ceilingInput, { "idempotency-key": "triage-scoped" });
    const scopedAgainHttp = httpError(
      await as(homeKey, ceilingInput, { "idempotency-key": "triage-scoped" }),
    );
    const scopedAgainMcp = await cell.mcpRejection(
      "triage_create",
      { ...ceilingInput, idempotencyKey: "triage-scoped" },
      homeKey,
      { message: true },
    );
    const idempotency = {
      retried: [
        firstKeyed.status,
        againKeyed.status,
        JSON.stringify(againKeyed.body) === JSON.stringify(firstKeyed.body),
        JSON.stringify(againMcp) === JSON.stringify(firstKeyed.body),
      ],
      reusedHttp,
      reusedMcp,
      scopedFirst: [
        scopedFirst.status,
        view((scopedFirst.body as { triage: Triage }).triage).property,
      ],
      scopedAgainHttp,
      scopedAgainMcp,
    };
    const stored = { home: triagesIn(world.orgId), other: triagesIn(other.orgId) };

    const refused = (status: number, code: string, message: string) => ({
      http: { status, code, message, fields: null },
      mcp: { rpc: -32000, code, status, fields: null, message: `MCP error -32000: ${message}` },
    });
    const invalid = (fields: string[], message?: string) => ({
      http: {
        status: 422,
        code: "validation_error",
        message: message ?? "invalid request body",
        fields,
      },
      mcp: {
        rpc: -32602,
        code: "validation_error",
        status: null,
        fields,
        ...(message ? { message: `MCP error -32602: ${message}` } : {}),
      },
    });
    const pair = (name: string, expected: { http: unknown; mcp: unknown }) => ({
      [`${name}Http`]: expected.http,
      [`${name}Mcp`]: expected.mcp,
    });
    const shape = ({ summary: _s, recommendedAction: _r, ...rest }: ReturnType<typeof view>) =>
      rest;
    assert.deepEqual(
      { ceiling: shape(created.ceiling), lock: shape(created.lock) },
      {
        ceiling: {
          org: true,
          callId: null,
          property: true,
          category: "plumbing",
          urgency: "emergency",
          responsibility: "unclear",
          requiresVendor: true,
          vendorTrade: "plumber",
          citations: 0,
          confidence: 0.6,
          model: "claude-opus-5-5",
        },
        lock: {
          org: true,
          callId: null,
          property: null,
          category: "locks_access",
          urgency: "routine",
          responsibility: "unclear",
          requiresVendor: true,
          vendorTrade: "locksmith",
          citations: 0,
          confidence: 0.6,
          model: "claude-opus-5-5",
        },
      },
    );
    const propertyMissing = invalid(["propertyId"], "property not found in this organization");
    const notAuthorized = refused(403, "forbidden", "API key is not authorized for this property");
    assert.deepEqual(refusals, {
      ...pair("empty", invalid(["text"])),
      ...pair("unknown", propertyMissing),
      ...pair("foreign", propertyMissing),
      ...pair("otherProperty", notAuthorized),
      ...pair("noProperty", notAuthorized),
      ...pair(
        "readOnly",
        refused(403, "scope_denied", "triage.create requires the write scope; this key has read"),
      ),
    });
    const keyReused = refused(
      422,
      "idempotency_key_reused",
      "this idempotency key was used for a different request",
    );
    const scopeUnavailable = refused(
      409,
      "idempotency_scope_unavailable",
      "Cannot replay a request with a property-scoped key",
    );
    assert.deepEqual(idempotency, {
      retried: [200, 200, true, true],
      reusedHttp: keyReused.http,
      reusedMcp: keyReused.mcp,
      scopedFirst: [200, true],
      scopedAgainHttp: scopeUnavailable.http,
      scopedAgainMcp: scopeUnavailable.mcp,
    });
    assert.deepEqual(stored, { home: [true, false, true, true], other: [] });
    observe("triage", { created, refusals, idempotency, stored });
  },
};
