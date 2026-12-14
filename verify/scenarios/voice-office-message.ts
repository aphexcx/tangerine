import assert from "node:assert/strict";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type OfficeMessage = { id: string; callId: string | null; [key: string]: unknown };

export const voiceOfficeMessage: Scenario = {
  name: "voice-office-message",
  summary:
    "A caller leaves a message for the office through the custom message workflow; one office message is saved for the call and is readable through the API and MCP.",
  proves: [
    "voice.workflow.custom.save_office_message",
    "api.office-message.list",
    "mcp.office-message.list",
    "api.office-message.get",
    "mcp.office-message.get",
  ],
  line: { kind: "template", template: "front_desk" },
  openingOrder: "router-first",
  async run({ cell, world, call, observe }) {
    const { result, call: detail } = await call([
      "Hi, I would like to leave a message for the office manager.",
      "This is Dana Reyes in 2B. Please call me about renewing my parking permit.",
      "My number is five five five, zero one zero, zero two zero one.",
      "No, that is all. Thank you, bye.",
    ]);
    assert.equal(detail.call.status, "completed");
    assert.ok(detail.workflowSwitches.some((s) => s.toWorkflowId === "office_message"));
    const api = await cell.api<{ items: OfficeMessage[] }>(
      "GET",
      `/office-messages?propertyId=${world.propertyId}`,
    );
    const mcp = await cell.mcp<{ items: OfficeMessage[] }>("office_message_list", {
      propertyId: world.propertyId,
    });
    assert.equal(api.items.length, 1);
    assert.equal(api.items[0]?.callId, detail.call.id);
    assert.deepEqual(
      mcp.items.map((m) => m.id),
      api.items.map((m) => m.id),
    );
    const [message] = api.items;
    assert.ok(message);
    const getHttp = await cell.api<OfficeMessage>("GET", `/office-messages/${message.id}`);
    const getMcp = await cell.mcp<OfficeMessage>("office_message_get", { id: message.id });
    assert.deepEqual(getHttp, message);
    assert.deepEqual(getMcp, message);

    const other = JSON.parse(await cell.cli(["org", "create", "--name", "Birch Lane Rentals"])) as {
      orgId: string;
      apiKey: string;
    };
    const reader = JSON.parse(
      await cell.cli([
        "apikey",
        "create",
        "--org",
        world.orgId,
        "--name",
        "Message auditor",
        "--scopes",
        "read",
      ]),
    ) as { apiKey: string };
    const as = async (key: string, path: string) => {
      const response = await fetch(`${cell.url}/v1${path}`, {
        headers: { host: PUBLIC_HOST, authorization: `Bearer ${key}` },
      });
      const body = (await response.json()) as {
        error?: { code: string; message: string; details?: { path: (string | number)[] }[] };
      };
      return body.error
        ? {
            status: response.status,
            code: body.error.code,
            message: body.error.message,
            fields: body.error.details?.map((d) => d.path.join(".")) ?? null,
          }
        : { status: response.status, body };
    };
    const missing = "00000000-0000-4000-8000-000000000000";
    const notFoundHttp = {
      status: 404,
      code: "not_found",
      message: "office message not found",
      fields: null,
    };
    const notFoundMcp = {
      rpc: -32000,
      code: "not_found",
      status: 404,
      fields: null,
      message: "MCP error -32000: office message not found",
    };
    const reads = {
      readerHttp: await as(reader.apiKey, `/office-messages/${message.id}`),
      readerMcp: await cell.mcp<OfficeMessage>(
        "office_message_get",
        { id: message.id },
        reader.apiKey,
      ),
      missingHttp: await as(cell.apiKey, `/office-messages/${missing}`),
      missingMcp: await cell.mcpRejection("office_message_get", { id: missing }, cell.apiKey, {
        message: true,
      }),
      malformedHttp: await as(cell.apiKey, "/office-messages/not-an-id"),
      malformedMcp: await cell.mcpRejection("office_message_get", { id: "not-an-id" }),
      foreignHttp: await as(other.apiKey, `/office-messages/${message.id}`),
      foreignMcp: await cell.mcpRejection("office_message_get", { id: message.id }, other.apiKey, {
        message: true,
      }),
      foreignListHttp: await as(other.apiKey, "/office-messages"),
      foreignListMcp: await cell.mcp("office_message_list", {}, other.apiKey),
    };
    assert.deepEqual(reads, {
      readerHttp: { status: 200, body: message },
      readerMcp: message,
      missingHttp: notFoundHttp,
      missingMcp: notFoundMcp,
      malformedHttp: {
        status: 422,
        code: "validation_error",
        message: "invalid path parameter: id",
        fields: ["id"],
      },
      malformedMcp: { rpc: -32602, code: "validation_error", status: null, fields: ["id"] },
      foreignHttp: notFoundHttp,
      foreignMcp: notFoundMcp,
      foreignListHttp: { status: 200, body: { items: [], nextCursor: null } },
      foreignListMcp: { items: [], nextCursor: null },
    });
    const annex = await cell.api<{ id: string }>("POST", "/properties", {
      name: "Maple Court Annex",
      address: "102 Maple Street, Springfield, IL 62701",
    });
    const scopedKey = async (propertyId: string, name: string) =>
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
            "read",
            "--property-ids",
            propertyId,
          ]),
        ) as { apiKey: string }
      ).apiKey;
    const annexKey = await scopedKey(annex.id, "Annex desk");
    const homeKey = await scopedKey(world.propertyId, "Maple desk");
    const scoped = {
      annexHttp: await as(annexKey, `/office-messages/${message.id}`),
      annexMcp: await cell.mcpRejection("office_message_get", { id: message.id }, annexKey, {
        message: true,
      }),
      annexListHttp: await as(annexKey, "/office-messages"),
      annexListMcp: await cell.mcp("office_message_list", {}, annexKey),
      homeHttp: ((await as(homeKey, `/office-messages/${message.id}`)) as { body?: OfficeMessage })
        .body?.id,
      homeMcp: (await cell.mcp<OfficeMessage>("office_message_get", { id: message.id }, homeKey))
        .id,
    };
    assert.deepEqual(scoped, {
      annexHttp: notFoundHttp,
      annexMcp: notFoundMcp,
      annexListHttp: { status: 200, body: { items: [], nextCursor: null } },
      annexListMcp: { items: [], nextCursor: null },
      homeHttp: message.id,
      homeMcp: message.id,
    });
    const { readerHttp: _r, readerMcp: _m, ...refusals } = reads;
    const { homeHttp: _h, homeMcp: _hm, ...scopedRefusals } = scoped;
    observe("officeMessageReads", { ...refusals, scoped: scopedRefusals });
    observe("transcript", result.transcript);
    observe(
      "tools",
      detail.turns.filter((t) => t.role === "tool").map((t) => t.toolName),
    );
    observe("officeMessages", api.items);
  },
};
