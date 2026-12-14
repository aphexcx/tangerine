import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sendCellRequest } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

const base = "/numbers";
const resourceId = "40000000-0000-4000-8000-000000000011";
const phoneNumber = "+15550100011";
const purchase = "40000000-0000-4000-8000-000000000021";
const sparePurchase = "40000000-0000-4000-8000-000000000022";
const removal = "40000000-0000-4000-8000-000000000023";
const spareRemoval = "40000000-0000-4000-8000-000000000024";
const unknown = "40000000-0000-4000-8000-000000000099";
const buyKey = "verify-confirm-purchase";
const removeKey = "verify-confirm-removal";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

const routes = {
  list: ["GET", "", {}],
  "quote-purchase": ["POST", "/purchase/quote", {}],
  "confirm-purchase": ["POST", "/purchase/confirm", {}],
  "quote-removal": ["POST", "/removal/quote", { resourceId }],
  "confirm-removal": ["POST", "/removal/confirm", {}],
  "get-operation": ["GET", "/operations", {}],
  "list-operations": ["GET", "/operations", {}],
} as const;
type Operation = keyof typeof routes;
type Surface = "http" | "mcp";
type Outcome =
  | { effect: "read" | "quote" | "admitted" | "replay"; body: unknown }
  | { effect?: string; error: [number, string] | "invalid-mcp-params" };
type Step = {
  surface: Surface;
  op: Operation;
  args?: Record<string, string>;
  key?: string;
  alternate?: true;
  failPurchaseAfter?: true;
} & Outcome;

function plan(propertyId: string): Step[] {
  const inventory = {
    numbers: [
      {
        id: resourceId,
        phoneNumber,
        status: "active",
        propertyId,
        removable: true,
        removalReason: null,
      },
      {
        id: "40000000-0000-4000-8000-000000000012",
        phoneNumber: "+15550100012",
        status: "active",
        propertyId: null,
        removable: false,
        removalReason: "protected",
      },
    ],
  };
  const args = { propertyId, areaCode: "415" };
  const quote = { expiresAt: "2026-03-04T15:10:01.000Z", currency: "usd", currentNumbers: 2 };
  const buy = {
    ...quote,
    amountToday: 450,
    monthlyTotal: 2700,
    perNumber: 900,
    chargeToday: "prorated",
    resultingNumbers: 3,
  };
  const remove = {
    ...quote,
    phoneNumber,
    effective: "now",
    refund: false,
    recoverable: false,
    monthlyTotal: 900,
    resultingNumbers: 1,
    message:
      "The number stops working now and cannot be recovered. There is no refund or credit for the rest of this billing period. The lower monthly price starts at the next renewal.",
  };
  const state = (operationId: string, second: number, state: "quoted" | "admitted") => {
    const createdAt = `2026-03-04T15:00:0${second}.000Z`;
    const common = { operationId, state, errorCode: null, createdAt, updatedAt: createdAt };
    return second < 3
      ? { ...common, action: "purchase", propertyId, phoneNumber: null }
      : {
          ...common,
          action: "removal",
          parkedFrom: null,
          effectStep: null,
          attempts: 0,
          phoneNumber,
        };
  };
  const confirm = (
    surface: Surface,
    op: "confirm-purchase" | "confirm-removal",
    operationId: string,
    key: string | undefined,
    result: Outcome & { alternate?: true },
  ): Step => ({ surface, op, args: { operationId }, ...(key ? { key } : {}), ...result });
  const buyPending = state(purchase, 1, "admitted");
  const buyFailed = {
    ...buyPending,
    state: "payment_failed",
    errorCode: "payment_failed",
    updatedAt: "2026-03-04T15:00:10.000Z",
  };
  const removalPending = state(removal, 3, "admitted");
  const spareBuyQuote = state(sparePurchase, 2, "quoted");
  const spareRemovalQuote = state(spareRemoval, 4, "quoted");
  return [
    { surface: "http", op: "list", effect: "read", body: inventory },
    { surface: "mcp", op: "list-operations", effect: "read", body: { operations: [] } },
    {
      surface: "http",
      op: "quote-purchase",
      args,
      effect: "quote",
      body: { ...buy, operationId: purchase },
    },
    {
      surface: "mcp",
      op: "quote-purchase",
      args,
      effect: "quote",
      body: { ...buy, operationId: sparePurchase },
    },
    {
      surface: "mcp",
      op: "quote-removal",
      effect: "quote",
      body: { ...remove, operationId: removal },
    },
    {
      surface: "http",
      op: "quote-removal",
      effect: "quote",
      body: { ...remove, operationId: spareRemoval },
    },
    {
      surface: "mcp",
      op: "list-operations",
      effect: "read",
      body: {
        operations: [
          spareRemovalQuote,
          state(removal, 3, "quoted"),
          spareBuyQuote,
          state(purchase, 1, "quoted"),
        ],
      },
    },
    { surface: "mcp", op: "list", effect: "read", body: inventory },
    confirm("http", "confirm-purchase", purchase, undefined, {
      error: [400, "invalid_idempotency_key"],
    }),
    confirm("mcp", "confirm-removal", removal, "bad key", {
      error: "invalid-mcp-params",
    }),
    confirm("mcp", "confirm-purchase", purchase, buyKey, {
      effect: "not_found",
      error: [404, "not_found"],
      alternate: true,
    }),
    confirm("http", "confirm-purchase", purchase, buyKey, { effect: "admitted", body: buyPending }),
    confirm("mcp", "confirm-purchase", purchase, buyKey, { effect: "replay", body: buyPending }),
    confirm("mcp", "confirm-purchase", sparePurchase, buyKey, {
      effect: "idempotency_conflict",
      error: [409, "idempotency_conflict"],
    }),
    confirm("mcp", "confirm-purchase", sparePurchase, "verify-spare-purchase", {
      effect: "purchase_in_progress",
      error: [409, "purchase_in_progress"],
    }),
    confirm("mcp", "confirm-removal", removal, buyKey, {
      effect: "idempotency_conflict",
      error: [409, "idempotency_conflict"],
    }),
    confirm("http", "confirm-removal", purchase, removeKey, {
      effect: "not_found",
      error: [404, "not_found"],
    }),
    confirm("mcp", "confirm-removal", removal, removeKey, {
      effect: "operation_in_progress",
      error: [409, "operation_in_progress"],
    }),
    {
      surface: "http",
      op: "get-operation",
      args: { id: purchase },
      effect: "read",
      body: { operation: buyPending },
      failPurchaseAfter: true,
    },
    {
      surface: "mcp",
      op: "get-operation",
      args: { id: purchase },
      effect: "read",
      body: { operation: buyFailed },
    },
    confirm("http", "confirm-purchase", purchase, buyKey, { effect: "replay", body: buyFailed }),
    confirm("mcp", "confirm-removal", removal, removeKey, {
      effect: "admitted",
      body: removalPending,
    }),
    confirm("http", "confirm-removal", removal, removeKey, {
      effect: "replay",
      body: removalPending,
    }),
    confirm("http", "confirm-removal", removal, "verify-another-key", {
      effect: "quote_used",
      error: [409, "quote_used"],
    }),
    {
      surface: "http",
      op: "get-operation",
      args: { id: purchase },
      effect: "read",
      body: { operation: buyFailed },
    },
    {
      surface: "mcp",
      op: "get-operation",
      args: { id: removal },
      effect: "read",
      body: { operation: removalPending },
    },
    {
      surface: "http",
      op: "get-operation",
      args: { id: unknown },
      effect: "not_found",
      error: [404, "not_found"],
    },
    {
      surface: "http",
      op: "list-operations",
      effect: "read",
      body: { operations: [spareRemovalQuote, removalPending, spareBuyQuote, buyFailed] },
    },
    { surface: "mcp", op: "list", effect: "read", body: inventory },
  ];
}

function scopedSteps(steps: readonly Step[]): Step[] {
  return (Object.keys(routes) as Operation[]).flatMap((op) => {
    const sample = steps.find((step) => step.op === op && step.effect && !step.alternate);
    assert.ok(sample, "missing unscoped number control");
    const { args, key } = sample;
    return (["http", "mcp"] as const).map((surface) => ({
      surface,
      op,
      ...(args && { args }),
      ...(key && { key }),
      error: [403, "forbidden"],
    }));
  });
}

function requestShape(step: Pick<Step, "op" | "args">) {
  const [method, suffix, defaults] = routes[step.op];
  const args: Record<string, string> = { ...defaults, ...step.args };
  const path = base + suffix + (step.op === "get-operation" ? `/${args.id}` : "");
  return { method, path, args };
}

function parse<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error("number response was not JSON");
  }
}

export const apiNumbers: Scenario = {
  name: "api-numbers",
  summary:
    "Drive synthetic number quotes, confirmation and polling over HTTP and MCP without billing or provisioning.",
  proves: Object.keys(routes).flatMap((op) => [`api.numbers.${op}`, `mcp.numbers.${op}`]),
  line: { kind: "legacy" },
  controlPlane: true,
  evidenceSecrets: [],
  checkJournal(journal, cell) {
    const calls = plan(cell.propertyId);
    const steps = calls.flatMap((step, index) => (step.effect ? [{ step, index }] : []));
    assert.ok(journal.length === steps.length, "number bridge received extra or missing requests");
    const callers = new Map(
      cell
        .query<{ id: string; name: string }>(
          "select id, name from api_keys where org_id = ?",
          cell.orgId,
        )
        .map(({ id, name }) => [id, name]),
    );
    const audit = cell.query<{
      requestId: string | null;
      surface: string;
      operationId: string;
      keyId: string;
    }>(
      `select request_id as requestId, surface, operation_id as operationId, key_id as keyId
       from audit_log where org_id = ? and operation_id like 'numbers.%' order by rowid`,
      cell.orgId,
    );
    const scoped = scopedSteps(calls);
    assert.ok(audit.length === steps.length + scoped.length, "number audit rows changed");
    const requestIds = new Set<string>();
    for (const { requestId } of audit) {
      assert.ok(requestId && !requestIds.has(requestId), "number audit IDs are missing or reused");
      requestIds.add(requestId);
    }
    for (const [index, step] of scoped.entries()) {
      const row = audit[steps.length + index];
      assert.ok(
        row?.surface === step.surface &&
          row.operationId === `numbers.${step.op}` &&
          callers.get(row.keyId) === "numbers-scoped-reader" &&
          (step.surface === "mcp" || row.requestId === `verify-number-${calls.length + index}`),
        "scoped number audit changed",
      );
    }
    for (const [position, { step, index }] of steps.entries()) {
      const entry = journal[position];
      const { method, path, args } = requestShape(step);
      const detail = entry?.detail as
        | {
            effect?: string;
            keyId?: string;
            orgId?: string;
            scopes?: unknown;
            idempotencyKey?: string | null;
            bodyHash?: string;
            requestIdHash?: string;
          }
        | undefined;
      const row = audit[position];
      assert.ok(
        entry?.service === "control-plane" &&
          entry.outcome === "served" &&
          entry.method === method &&
          entry.path === `/api/cell${path}` &&
          detail &&
          detail.effect === step.effect &&
          detail.orgId === cell.orgId &&
          callers.get(detail.keyId ?? "") ===
            (step.alternate ? "numbers-other-reader" : "numbers-reader") &&
          isDeepStrictEqual(detail.scopes, ["read"]) &&
          detail.idempotencyKey === (step.key ?? null) &&
          detail.bodyHash === hash(method === "POST" ? JSON.stringify(args) : "") &&
          row?.surface === step.surface &&
          row.operationId === `numbers.${step.op}` &&
          row.keyId === detail.keyId &&
          row.requestId &&
          hash(row.requestId) === detail.requestIdHash &&
          (step.surface === "mcp" || row.requestId === `verify-number-${index}`),
        `number bridge proof changed at step ${index + 1} (${step.surface} ${step.op})`,
      );
    }
  },
  async run({ cell, world, observe }) {
    const { fakesUrl, controlToken } = cell.harness;
    const setup = await fetch(`${fakesUrl}/__verify/number-bridge`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-verify-token": controlToken },
      body: JSON.stringify({
        orgId: world.orgId,
        propertyId: world.propertyId,
        clockOffsetMs: cell.now() - Date.now(),
      }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.ok(setup.status === 204, "number fixture setup failed");
    const mint = async (name: string, scoped = false) => {
      const minted = await cell.cliResult([
        "apikey",
        "create",
        "--org",
        world.orgId,
        "--name",
        name,
        "--scopes",
        "read",
        ...(scoped ? ["--property-ids", world.propertyId] : []),
      ]);
      assert.ok(minted.code === 0, "could not mint a synthetic number key");
      const { apiKey } = parse<{ apiKey: string }>(minted.stdout);
      assert.ok(/^tg_live_[\w-]{32}$/.test(apiKey), "number API key shape changed");
      return apiKey;
    };
    const primary = await mint("numbers-reader");
    const alternate = await mint("numbers-other-reader");
    const scoped = await mint("numbers-scoped-reader", true);
    const steps = plan(world.propertyId);
    const send = async (step: Step, index: number, token: string) => {
      const mcp = step.surface === "mcp";
      const { method, path, args } = requestShape(step);
      const body = mcp
        ? {
            jsonrpc: "2.0",
            id: index + 1,
            method: "tools/call",
            params: {
              name: `numbers_${step.op.replaceAll("-", "_")}`,
              arguments: {
                ...args,
                ...(step.key === undefined ? {} : { idempotencyKey: step.key }),
              },
            },
          }
        : method === "POST"
          ? args
          : undefined;
      const response = await sendCellRequest(
        `${cell.url}${mcp ? "/mcp" : `/v1${path}`}`,
        mcp ? "POST" : method,
        {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(mcp
            ? { accept: "application/json, text/event-stream" }
            : {
                "x-request-id": `verify-number-${index}`,
                ...(step.key === undefined ? {} : { "idempotency-key": step.key }),
              }),
        },
        body === undefined ? undefined : JSON.stringify(body),
        AbortSignal.timeout(5_000),
      );
      const { text } = response;
      assert.ok(cell.filterEvidence(text) === text, "number response reflected a credential");
      const parsed = parse<{
        id?: number;
        result?: { structuredContent?: unknown; isError?: boolean };
        error?: { code: string | number; data?: { code?: string; status?: number } };
      }>(text);
      const label = `number ${step.surface} ${step.op} changed at step ${index + 1}`;
      if (mcp) assert.ok(response.status === 200 && parsed.id === index + 1, label);
      if ("error" in step) {
        if (step.error === "invalid-mcp-params") {
          assert.ok(mcp && parsed.error?.code === -32602 && !parsed.result, label);
          return;
        }
        const got = mcp
          ? [parsed.error?.data?.status, parsed.error?.data?.code]
          : [response.status, parsed.error?.code];
        assert.ok(
          isDeepStrictEqual(got, step.error) &&
            (!mcp || (parsed.error?.code === -32000 && !parsed.result)),
          label,
        );
      } else {
        assert.ok(
          response.status === 200 &&
            !parsed.error &&
            !parsed.result?.isError &&
            isDeepStrictEqual(mcp ? parsed.result?.structuredContent : parsed, step.body),
          label,
        );
      }
    };
    for (const [index, step] of steps.entries()) {
      await send(step, index, step.alternate ? alternate : primary);
      if (step.failPurchaseAfter) {
        const failed = await fetch(`${fakesUrl}/__verify/number-purchase-failed`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-verify-token": controlToken },
          body: JSON.stringify({ operationId: purchase }),
          signal: AbortSignal.timeout(5_000),
        });
        assert.ok(failed.status === 204, "could not advance the synthetic purchase");
      }
    }
    const refusals = scopedSteps(steps);
    for (const [index, step] of refusals.entries()) await send(step, steps.length + index, scoped);
    observe(
      "operations",
      steps.filter((step) => step.effect === "admitted").map(({ op }) => op),
    );
    observe("scopedRefusals", refusals.length);
  },
};
