import assert from "node:assert/strict";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type Order = {
  id: string;
  orgId: string;
  propertyId: string;
  unitId: string | null;
  residentId: string | null;
  callId: string | null;
  triageId: string | null;
  status: string;
  priority: string;
  category: string;
  title: string;
  description: string;
  externalRef: string | null;
  allowedEvents: string[];
  refusalReason: unknown;
};
type Note = { id: string; workOrderId: string; callId: string | null; body: string };

const UNKNOWN = "00000000-0000-4000-8000-0000000000dd";

export const apiWorkOrders: Scenario = {
  name: "api-work-orders",
  summary:
    "An operator creates, reads and updates work orders and adds and lists their notes through HTTP and MCP; invalid input and read-only keys are refused the same way on both transports, another tenant sees nothing, a key for another property is refused whether or not the work order exists, and an idempotent create replays only to the key that stored it.",
  proves: [
    "api.work-order.create",
    "mcp.work-order.create",
    "api.work-order.get",
    "mcp.work-order.get",
    "api.work-order.update",
    "mcp.work-order.update",
    "api.work-order-note.list",
    "mcp.work-order-note.list",
    "api.work-order-note.create",
    "mcp.work-order-note.create",
  ],
  line: { kind: "legacy" },
  async run({ cell, world, observe }) {
    const home = world.propertyId;
    const other = JSON.parse(await cell.cli(["org", "create", "--name", "Birch Lane Rentals"])) as {
      orgId: string;
      apiKey: string;
    };
    const as = async (
      key: string,
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      const response = await fetch(`${cell.url}/v1${path}`, {
        method,
        headers: {
          host: PUBLIC_HOST,
          authorization: `Bearer ${key}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null };
    };
    const httpError = (reply: { status: number; body: unknown }) => {
      const error = (
        reply.body as {
          error?: {
            code: string;
            message: string;
            details?: { path: (string | number)[]; keys?: string[] }[];
          };
        } | null
      )?.error;
      return {
        status: reply.status,
        code: error?.code ?? null,
        message: error?.message ?? null,
        fields: error?.details?.map((d) => d.path.join(".")) ?? null,
        ...(error?.details?.some((d) => d.keys)
          ? { keys: error.details.flatMap((d) => d.keys ?? []) }
          : {}),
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
    const ordersIn = (orgId: string) =>
      cell
        .query<{ title: string; status: string; property_id: string }>(
          "select title, status, property_id from work_orders where org_id = ? order by title",
          orgId,
        )
        .map((row) => [row.title, row.status, row.property_id === home ? "home" : "annex"]);

    const unit = await cell.api<{ id: string }>("POST", `/properties/${home}/units`, {
      label: "4D",
    });
    const annex = await cell.api<{ id: string }>("POST", "/properties", {
      name: "Maple Court Annex",
      address: "102 Maple Street, Springfield, IL 62701",
    });
    const annexUnit = await cell.api<{ id: string }>("POST", `/properties/${annex.id}/units`, {
      label: "1A",
    });

    const sinkInput = {
      propertyId: home,
      unitId: unit.id,
      title: "Kitchen sink leaks",
      description: "Water pools under the sink",
      priority: "urgent",
      category: "plumbing",
    };
    const sink = await cell.api<Order>("POST", "/work-orders", sinkInput);
    const light = await cell.mcp<Order>("work_order_create", {
      propertyId: home,
      title: "Hallway light out",
    });
    const view = (o: Order) => [
      o.propertyId === home,
      o.orgId === world.orgId,
      o.unitId === unit.id,
      o.status,
      o.priority,
      o.category,
      o.title,
      o.description,
      o.allowedEvents,
    ];
    const created = { sink: view(sink), light: view(light) };

    const createRefusals = {
      unknownHttp: httpError(
        await as(cell.apiKey, "POST", "/work-orders", { propertyId: UNKNOWN, title: "x" }),
      ),
      unknownMcp: await cell.mcpRejection(
        "work_order_create",
        { propertyId: UNKNOWN, title: "x" },
        cell.apiKey,
        { message: true },
      ),
      otherUnitHttp: httpError(
        await as(cell.apiKey, "POST", "/work-orders", {
          propertyId: home,
          unitId: annexUnit.id,
          title: "x",
        }),
      ),
      otherUnitMcp: await cell.mcpRejection(
        "work_order_create",
        { propertyId: home, unitId: annexUnit.id, title: "x" },
        cell.apiKey,
        { message: true },
      ),
      titleHttp: httpError(
        await as(cell.apiKey, "POST", "/work-orders", { propertyId: home, title: "" }),
      ),
      titleMcp: await cell.mcpRejection("work_order_create", { propertyId: home, title: "" }),
      priorityHttp: httpError(
        await as(cell.apiKey, "POST", "/work-orders", {
          propertyId: home,
          title: "x",
          priority: "soon",
        }),
      ),
      priorityMcp: await cell.mcpRejection("work_order_create", {
        propertyId: home,
        title: "x",
        priority: "soon",
      }),
    };

    const reads = {
      sinkHttp: await cell.api<Order>("GET", `/work-orders/${sink.id}`),
      sinkMcp: await cell.mcp<Order>("work_order_get", { id: sink.id }),
      lightHttp: await cell.api<Order>("GET", `/work-orders/${light.id}`),
      lightMcp: await cell.mcp<Order>("work_order_get", { id: light.id }),
    };
    assert.deepEqual(reads.sinkHttp, sink);
    assert.deepEqual(reads.sinkMcp, sink);
    assert.deepEqual(reads.lightHttp, light);
    assert.deepEqual(reads.lightMcp, light);

    const assigned = await cell.api<Order>("PATCH", `/work-orders/${sink.id}`, {
      status: "assigned",
      externalRef: "PMS-4410",
    });
    const started = await cell.mcp<Order>("work_order_update", {
      id: light.id,
      status: "in_progress",
    });
    const resolved = await cell.mcp<Order>("work_order_update", {
      id: light.id,
      status: "resolved",
      title: "Hallway light replaced",
    });
    const updated = {
      assigned: [assigned.status, assigned.externalRef, assigned.allowedEvents],
      started: [started.status, started.allowedEvents],
      resolved: [resolved.status, resolved.title, resolved.allowedEvents],
    };
    const updateRefusals = {
      statusHttp: httpError(
        await as(cell.apiKey, "PATCH", `/work-orders/${light.id}`, { status: "done" }),
      ),
      statusMcp: await cell.mcpRejection("work_order_update", { id: light.id, status: "done" }),
      emptyHttp: httpError(await as(cell.apiKey, "PATCH", `/work-orders/${sink.id}`, {})),
      emptyMcp: await cell.mcpRejection("work_order_update", { id: sink.id }),
      unknownHttp: httpError(
        await as(cell.apiKey, "PATCH", `/work-orders/${UNKNOWN}`, { title: "x" }),
      ),
      unknownMcp: await cell.mcpRejection(
        "work_order_update",
        { id: UNKNOWN, title: "x" },
        cell.apiKey,
        { message: true },
      ),
    };

    const noteHttp = await cell.api<Note>("POST", `/work-orders/${sink.id}/notes`, {
      body: "Plumber booked for Tuesday",
    });
    const noteMcp = await cell.mcp<Note>("work_order_note_create", {
      id: sink.id,
      body: "Resident will be home",
    });
    const notes = {
      http: await cell.api<{ items: Note[] }>("GET", `/work-orders/${sink.id}/notes`),
      mcp: await cell.mcp<{ items: Note[] }>("work_order_note_list", { id: sink.id }),
      empty: await cell.mcp<{ items: Note[] }>("work_order_note_list", { id: light.id }),
    };
    assert.deepEqual(notes.http, notes.mcp);
    const noteView = {
      created: [noteHttp, noteMcp].map((n) => [n.workOrderId === sink.id, n.callId, n.body]),
      listed: notes.http.items.map((n) => n.body),
      empty: notes.empty.items.length,
    };
    const noteRefusals = {
      emptyHttp: httpError(
        await as(cell.apiKey, "POST", `/work-orders/${sink.id}/notes`, { body: " " }),
      ),
      emptyMcp: await cell.mcpRejection("work_order_note_create", { id: sink.id, body: " " }),
      unknownHttp: httpError(await as(cell.apiKey, "GET", `/work-orders/${UNKNOWN}/notes`)),
      unknownMcp: await cell.mcpRejection("work_order_note_list", { id: UNKNOWN }, cell.apiKey, {
        message: true,
      }),
    };

    const reader = await key("Maintenance auditor", "read");
    const annexKey = await key("Annex desk", "read,write", annex.id);
    const homeKey = await key("Maple Court desk", "read,write", home);
    const changes = async (k: string) => ({
      createHttp: httpError(await as(k, "POST", "/work-orders", { propertyId: home, title: "x" })),
      createMcp: await cell.mcpRejection("work_order_create", { propertyId: home, title: "x" }, k, {
        message: true,
      }),
      getHttp: httpError(await as(k, "GET", `/work-orders/${sink.id}`)),
      getMcp: await cell.mcpRejection("work_order_get", { id: sink.id }, k, { message: true }),
      updateHttp: httpError(await as(k, "PATCH", `/work-orders/${sink.id}`, { title: "x" })),
      updateMcp: await cell.mcpRejection("work_order_update", { id: sink.id, title: "x" }, k, {
        message: true,
      }),
      listHttp: httpError(await as(k, "GET", `/work-orders/${sink.id}/notes`)),
      listMcp: await cell.mcpRejection("work_order_note_list", { id: sink.id }, k, {
        message: true,
      }),
      noteHttp: httpError(await as(k, "POST", `/work-orders/${sink.id}/notes`, { body: "x" })),
      noteMcp: await cell.mcpRejection("work_order_note_create", { id: sink.id, body: "x" }, k, {
        message: true,
      }),
    });
    const foreign = await changes(other.apiKey);
    const scoped = await changes(annexKey);
    const scopedUnknown = {
      getHttp: httpError(await as(annexKey, "GET", `/work-orders/${UNKNOWN}`)),
      getMcp: await cell.mcpRejection("work_order_get", { id: UNKNOWN }, annexKey, {
        message: true,
      }),
    };
    const readOnly = {
      createHttp: httpError(
        await as(reader, "POST", "/work-orders", { propertyId: home, title: "x" }),
      ),
      createMcp: await cell.mcpRejection(
        "work_order_create",
        { propertyId: home, title: "x" },
        reader,
        { message: true },
      ),
      updateHttp: httpError(await as(reader, "PATCH", `/work-orders/${sink.id}`, { title: "x" })),
      updateMcp: await cell.mcpRejection("work_order_update", { id: sink.id, title: "x" }, reader, {
        message: true,
      }),
      noteHttp: httpError(await as(reader, "POST", `/work-orders/${sink.id}/notes`, { body: "x" })),
      noteMcp: await cell.mcpRejection(
        "work_order_note_create",
        { id: sink.id, body: "x" },
        reader,
        { message: true },
      ),
    };
    const homeView = await cell.mcp<Order>("work_order_get", { id: sink.id }, homeKey);
    const scopedRead = [
      homeView.unitId,
      homeView.residentId,
      homeView.callId,
      homeView.triageId,
      homeView.title,
    ];

    const keyed = (k: string, body: unknown, idem: string) =>
      as(k, "POST", "/work-orders", body, { "idempotency-key": idem });
    const boiler = {
      propertyId: home,
      unitId: unit.id,
      title: "Boiler pressure low",
      priority: "urgent",
    };
    const firstHttp = await keyed(cell.apiKey, boiler, "wo-boiler");
    const againHttp = await keyed(cell.apiKey, boiler, "wo-boiler");
    const gutter = { propertyId: home, title: "Gutter clogged" };
    const firstMcp = await cell.mcp<Order>("work_order_create", {
      ...gutter,
      idempotencyKey: "wo-gutter",
    });
    const againMcp = await cell.mcp<Order>("work_order_create", {
      ...gutter,
      idempotencyKey: "wo-gutter",
    });
    const reusedHttp = httpError(
      await keyed(cell.apiKey, { ...boiler, title: "Boiler noisy" }, "wo-boiler"),
    );
    const reusedMcp = await cell.mcpRejection(
      "work_order_create",
      { ...gutter, title: "Gutter loose", idempotencyKey: "wo-gutter" },
      cell.apiKey,
      { message: true },
    );
    const annexOrder = { propertyId: annex.id, title: "Annex door sticks" };
    const ownFirst = await keyed(annexKey, annexOrder, "wo-annex");
    const ownAgain = await keyed(annexKey, annexOrder, "wo-annex");
    const otherStoredHttp = httpError(await keyed(homeKey, boiler, "wo-boiler"));
    const otherStoredMcp = await cell.mcpRejection(
      "work_order_create",
      { ...gutter, idempotencyKey: "wo-gutter" },
      homeKey,
      { message: true },
    );
    const idempotency = {
      retried: [
        firstHttp.status,
        againHttp.status,
        JSON.stringify(againHttp.body) === JSON.stringify(firstHttp.body),
        JSON.stringify(againMcp) === JSON.stringify(firstMcp),
      ],
      reusedHttp,
      reusedMcp,
      ownReplay: [
        ownFirst.status,
        ownAgain.status,
        JSON.stringify(ownAgain.body) === JSON.stringify(ownFirst.body),
        (ownFirst.body as Order).unitId,
      ],
      otherStoredHttp,
      otherStoredMcp,
    };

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
    const everyEvent = [
      "set_open",
      "set_assigned",
      "set_in_progress",
      "set_resolved",
      "set_canceled",
    ];
    const propertyMissing = invalid(["propertyId"], "property not found in this organization");
    const orderNotFound = refused(404, "not_found", "work order not found");
    const notAuthorized = refused(403, "forbidden", "API key is not authorized for this property");
    assert.deepEqual(created, {
      sink: [
        true,
        true,
        true,
        "open",
        "urgent",
        "plumbing",
        "Kitchen sink leaks",
        "Water pools under the sink",
        everyEvent,
      ],
      light: [true, true, false, "open", "routine", "other", "Hallway light out", "", everyEvent],
    });
    assert.deepEqual(createRefusals, {
      ...pair("unknown", propertyMissing),
      ...pair("otherUnit", invalid(["unitId"], "unit not found in this property")),
      ...pair("title", invalid(["title"])),
      ...pair("priority", invalid(["priority"])),
    });
    assert.deepEqual(updated, {
      assigned: ["assigned", "PMS-4410", everyEvent],
      started: ["in_progress", everyEvent],
      resolved: ["resolved", "Hallway light replaced", everyEvent],
    });
    assert.deepEqual(updateRefusals, {
      ...pair("status", invalid(["status"])),
      ...pair("empty", invalid([""])),
      ...pair("unknown", orderNotFound),
    });
    assert.deepEqual(noteView, {
      created: [
        [true, null, "Plumber booked for Tuesday"],
        [true, null, "Resident will be home"],
      ],
      listed: ["Resident will be home", "Plumber booked for Tuesday"],
      empty: 0,
    });
    assert.deepEqual(noteRefusals, {
      ...pair("empty", invalid(["body"])),
      ...pair("unknown", orderNotFound),
    });
    assert.deepEqual(foreign, {
      ...pair("create", propertyMissing),
      ...pair("get", orderNotFound),
      ...pair("update", orderNotFound),
      ...pair("list", orderNotFound),
      ...pair("note", orderNotFound),
    });
    assert.deepEqual(scoped, {
      ...pair("create", notAuthorized),
      ...pair("get", notAuthorized),
      ...pair("update", notAuthorized),
      ...pair("list", notAuthorized),
      ...pair("note", notAuthorized),
    });
    assert.deepEqual(scopedUnknown, pair("get", notAuthorized));
    const writeDenied = (operation: string) =>
      refused(403, "scope_denied", `${operation} requires the write scope; this key has read`);
    assert.deepEqual(readOnly, {
      ...pair("create", writeDenied("work-order.create")),
      ...pair("update", writeDenied("work-order.update")),
      ...pair("note", writeDenied("work-order-note.create")),
    });
    assert.deepEqual(scopedRead, [null, null, null, null, "Kitchen sink leaks"]);
    const scopeUnavailable = refused(
      409,
      "idempotency_scope_unavailable",
      "Cannot replay a request with a property-scoped key",
    );
    const keyReused = refused(
      422,
      "idempotency_key_reused",
      "this idempotency key was used for a different request",
    );
    assert.deepEqual(idempotency, {
      retried: [201, 201, true, true],
      reusedHttp: keyReused.http,
      reusedMcp: keyReused.mcp,
      ownReplay: [201, 201, true, null],
      otherStoredHttp: scopeUnavailable.http,
      otherStoredMcp: scopeUnavailable.mcp,
    });
    assert.deepEqual(ordersIn(world.orgId), [
      ["Annex door sticks", "open", "annex"],
      ["Boiler pressure low", "open", "home"],
      ["Gutter clogged", "open", "home"],
      ["Hallway light replaced", "resolved", "home"],
      ["Kitchen sink leaks", "assigned", "home"],
    ]);
    assert.deepEqual(ordersIn(other.orgId), []);
    observe("workOrders", {
      created,
      createRefusals,
      updated,
      updateRefusals,
      noteView,
      noteRefusals,
      foreign,
      scoped,
      readOnly,
      scopedRead,
      idempotency,
      scopedUnknown,
    });
  },
};
