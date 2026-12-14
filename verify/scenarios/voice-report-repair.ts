import assert from "node:assert/strict";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario, WorkOrder } from "../lib/scenario.js";
import { RESIDENTS } from "../lib/world.js";

export const voiceReportRepair: Scenario = {
  name: "voice-report-repair",
  summary:
    "A resident calls the front desk line, identifies themselves and reports a routine leak; one routine work order is filed for their unit and triage completes.",
  proves: [
    "lifecycle.boot.fresh",
    "voice.line.configured",
    "voice.workflow.report_repair",
    "voice.identify.resident",
    "post_call.finalize.webhook",
    "post_call.triage",
    "api.work-order.list",
    "mcp.work-order.list",
    "api.call.get",
    "mcp.call.get",
    "api.call.list",
    "mcp.call.list",
    "api.call.review",
    "mcp.call.review",
  ],
  line: { kind: "template", template: "front_desk" },
  openingOrder: "router-first",
  async run({ cell, world, call, observe }) {
    const { result, call: detail } = await call(
      [
        "Hi, this is Dana Reyes in unit 2B. The pipe under my kitchen sink is dripping.",
        "It is a slow drip into a bowl, nothing is flooding. You can go in if I am not home.",
        "No, that is everything. Thank you.",
        "Bye.",
      ],
      { from: RESIDENTS.dana.phone },
    );
    assert.equal(detail.call.status, "completed");
    assert.equal(detail.call.triageStatus, "completed");
    const mcpDetail = await cell.mcp<{ triages: typeof detail.triages }>("call_get", {
      id: detail.call.id,
    });
    assert.ok(detail.triages.length > 0);
    assert.deepEqual(mcpDetail.triages, detail.triages);
    for (const triage of detail.triages) {
      assert.equal(Object.hasOwn(triage, "raw"), false);
      assert.equal(triage.category, "plumbing");
      assert.equal(typeof triage.recommendedAction, "string");
    }
    assert.equal(detail.call.unitId, world.units["2B"]);
    assert.equal(detail.call.residentId, world.residents.dana);
    assert.deepEqual(
      detail.workflowSwitches.map((s) => s.toWorkflowId),
      ["report_repair"],
    );
    const api = await cell.api<{ items: WorkOrder[] }>(
      "GET",
      `/work-orders?propertyId=${world.propertyId}`,
    );
    const mcp = await cell.mcp<{ items: WorkOrder[] }>("work_order_list", {
      propertyId: world.propertyId,
    });
    assert.equal(api.items.length, 1);
    assert.deepEqual(
      mcp.items.map((w) => w.id),
      api.items.map((w) => w.id),
    );
    const [order] = api.items;
    assert.ok(order);
    assert.equal(order.unitId, world.units["2B"]);
    assert.equal(order.callId, detail.call.id);
    assert.equal(order.category, "plumbing");
    assert.notEqual(order.priority, "emergency");
    assert.deepEqual(
      detail.turns.filter((t) => t.role === "caller").map((t) => t.content),
      result.transcript.filter((u) => u.role === "user").map((u) => u.content),
    );
    assert.ok(
      detail.turns.some(
        (t) =>
          t.role === "tool" &&
          t.toolName === "lookup_resident" &&
          JSON.stringify(t.toolInput).includes("Dana") &&
          JSON.stringify(t.toolInput).includes("2B"),
      ),
    );

    type ListedCall = typeof detail.call & {
      reviewState: string;
      reviewAllowedEvents: string[];
      reviewRefusalReason: unknown;
      severity: string | null;
      updatedAt: string;
    };
    const other = JSON.parse(await cell.cli(["org", "create", "--name", "Birch Lane Rentals"])) as {
      orgId: string;
      apiKey: string;
    };
    const as = async (key: string, method: string, path: string, body?: unknown) => {
      const response = await fetch(`${cell.url}/v1${path}`, {
        method,
        headers: {
          host: PUBLIC_HOST,
          authorization: `Bearer ${key}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
    const callId = detail.call.id;
    const reviewPath = `/calls/${callId}/review`;
    const stored = () =>
      cell
        .query<{ review_state: string; org_id: string }>(
          "select review_state, org_id from calls order by id",
        )
        .map((row) => [row.org_id === other.orgId ? "birch" : "home", row.review_state]);
    const listBoth = async (query: string, args: Record<string, unknown>, key = cell.apiKey) => {
      const http = (await as(key, "GET", `/calls${query}`)).body as {
        items: ListedCall[];
        nextCursor: string | null;
      };
      const mcp = await cell.mcp<{ items: ListedCall[]; nextCursor: string | null }>(
        "call_list",
        args,
        key,
      );
      assert.deepEqual(mcp, http);
      assert.equal(http.nextCursor, null);
      return http.items;
    };
    const listed = await listBoth("", {});
    assert.equal(listed.length, 1);
    const [item] = listed;
    assert.ok(item);
    assert.equal(item.id, callId);
    assert.deepEqual(
      [item.reviewState, item.reviewAllowedEvents, item.reviewRefusalReason],
      ["unreviewed", ["markReviewed", "markUnreviewed"], null],
    );
    const filtered = {
      property: await listBoth(`?propertyId=${world.propertyId}`, { propertyId: world.propertyId }),
      completed: await listBoth("?status=completed&triageStatus=completed", {
        status: "completed",
        triageStatus: "completed",
      }),
      reviewed: await listBoth("?reviewState=reviewed", { reviewState: "reviewed" }),
      sms: await listBoth("?channel=sms", { channel: "sms" }),
      otherProperty: await listBoth(`?propertyId=${other.orgId}`, { propertyId: other.orgId }),
      failed: await listBoth("?status=failed", { status: "failed" }),
      triagePending: await listBoth("?triageStatus=pending", { triageStatus: "pending" }),
      all: await listBoth("?channel=all", { channel: "all" }),
    };
    assert.deepEqual(
      Object.fromEntries(Object.entries(filtered).map(([k, v]) => [k, v.map((c) => c.id)])),
      {
        property: [callId],
        completed: [callId],
        reviewed: [],
        sms: [],
        otherProperty: [],
        failed: [],
        triagePending: [],
        all: [callId],
      },
    );

    const reviewedHttp = (await as(cell.apiKey, "PATCH", reviewPath, { reviewState: "reviewed" }))
      .body as ListedCall;
    const reviewedAgain = await cell.mcp<ListedCall>("call_review", {
      id: callId,
      reviewState: "reviewed",
    });
    assert.deepEqual(
      [reviewedHttp.id, reviewedHttp.reviewState, reviewedHttp.reviewAllowedEvents],
      [callId, "reviewed", ["markReviewed", "markUnreviewed"]],
    );
    assert.deepEqual(reviewedAgain, reviewedHttp);
    const { severity: _severity, ...listedCall } = item;
    assert.deepEqual(
      { ...reviewedHttp, updatedAt: "" },
      { ...listedCall, reviewState: "reviewed", updatedAt: "" },
    );
    assert.ok(Date.parse(reviewedHttp.updatedAt) >= Date.parse(item.updatedAt));
    const nowReviewed = await listBoth("?reviewState=reviewed", { reviewState: "reviewed" });
    assert.deepEqual(
      nowReviewed.map((c) => [c.id, c.reviewState, c.severity]),
      [[callId, "reviewed", item.severity]],
    );
    assert.deepEqual(stored(), [["home", "reviewed"]]);

    const invalidHttp = httpError(
      await as(cell.apiKey, "PATCH", reviewPath, { reviewState: "done" }),
    );
    const invalidMcp = await cell.mcpRejection("call_review", { id: callId, reviewState: "done" });
    assert.deepEqual(invalidHttp, {
      status: 422,
      code: "validation_error",
      message: "invalid request body",
      fields: ["reviewState"],
    });
    assert.deepEqual(invalidMcp, {
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: ["reviewState"],
    });

    const reader = JSON.parse(
      await cell.cli([
        "apikey",
        "create",
        "--org",
        world.orgId,
        "--name",
        "Call auditor",
        "--scopes",
        "read",
      ]),
    ) as { apiKey: string };
    assert.deepEqual(
      (await listBoth("", {}, reader.apiKey)).map((c) => c.id),
      [callId],
    );
    const readOnly = {
      http: httpError(await as(reader.apiKey, "PATCH", reviewPath, { reviewState: "unreviewed" })),
      mcp: await cell.mcpRejection(
        "call_review",
        { id: callId, reviewState: "unreviewed" },
        reader.apiKey,
        { message: true },
      ),
    };
    assert.deepEqual(readOnly, {
      http: {
        status: 403,
        code: "scope_denied",
        message: "call.review requires the write scope; this key has read",
        fields: null,
      },
      mcp: {
        rpc: -32000,
        code: "scope_denied",
        status: 403,
        fields: null,
        message: "MCP error -32000: call.review requires the write scope; this key has read",
      },
    });

    const foreign = {
      list: await listBoth("?channel=all", { channel: "all" }, other.apiKey),
      reviewHttp: httpError(
        await as(other.apiKey, "PATCH", reviewPath, { reviewState: "unreviewed" }),
      ),
      reviewMcp: await cell.mcpRejection(
        "call_review",
        { id: callId, reviewState: "unreviewed" },
        other.apiKey,
        { message: true },
      ),
      getHttp: httpError(await as(other.apiKey, "GET", `/calls/${callId}`)),
      getMcp: await cell.mcpRejection("call_get", { id: callId }, other.apiKey, { message: true }),
    };
    assert.deepEqual(foreign, {
      list: [],
      reviewHttp: { status: 404, code: "not_found", message: "call not found", fields: null },
      reviewMcp: {
        rpc: -32000,
        code: "not_found",
        status: 404,
        fields: null,
        message: "MCP error -32000: call not found",
      },
      getHttp: { status: 404, code: "not_found", message: "call not found", fields: null },
      getMcp: {
        rpc: -32000,
        code: "not_found",
        status: 404,
        fields: null,
        message: "MCP error -32000: call not found",
      },
    });
    assert.deepEqual(stored(), [["home", "reviewed"]]);

    const unreviewed = await cell.mcp<ListedCall>("call_review", {
      id: callId,
      reviewState: "unreviewed",
    });
    assert.deepEqual(
      { ...unreviewed, updatedAt: "" },
      { ...reviewedHttp, reviewState: "unreviewed", updatedAt: "" },
    );
    assert.deepEqual(
      (await listBoth("?reviewState=unreviewed", { reviewState: "unreviewed" })).map((c) => c.id),
      [callId],
    );
    assert.deepEqual(stored(), [["home", "unreviewed"]]);
    observe("transcript", result.transcript);
    observe("disconnection", result.disconnection);
    observe("call", {
      status: detail.call.status,
      triageStatus: detail.call.triageStatus,
      handoffReason: detail.call.handoffReason,
    });
    observe(
      "tools",
      detail.turns.filter((t) => t.role === "tool").map((t) => t.toolName),
    );
    observe("workflowSwitches", detail.workflowSwitches);
    observe("review", {
      listed: {
        reviewState: item.reviewState,
        allowed: item.reviewAllowedEvents,
        severity: item.severity,
      },
      reviewed: [reviewedHttp.reviewState, reviewedAgain.reviewState, unreviewed.reviewState],
      invalidHttp,
      invalidMcp,
      readOnly,
      foreign,
    });
    observe(
      "workOrders",
      api.items.map(({ id, unitId, residentId, callId, status, priority, category, title }) => ({
        id,
        unitId,
        residentId,
        callId,
        status,
        priority,
        category,
        title,
      })),
    );
  },
};
