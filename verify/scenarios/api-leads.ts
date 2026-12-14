import assert from "node:assert/strict";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type Lead = {
  id: string;
  orgId: string;
  propertyId: string;
  name: string;
  phone: string;
  email: string | null;
  status: string;
  lostReason: string | null;
  budget: number | null;
  notes: string | null;
  questions: string[];
};
type Event = { leadId: string; kind: string; body: string | null; status: string | null };
type LeadWithTimeline = Lead & { timeline: Event[] };

const UNKNOWN_PROPERTY = "00000000-0000-4000-8000-0000000000cc";

export const apiLeads: Scenario = {
  name: "api-leads",
  summary:
    "An operator creates, reads, updates, annotates and deletes walk-in leads through HTTP and MCP; a retried create with the same idempotency key returns the same lead, a reused key with another body is refused, and deleting the lead redacts the stored reply so its key can no longer replay it; duplicates, invalid input and keys without the needed scope are refused the same way on both transports, and neither another tenant nor a key for another property can read or change a lead.",
  proves: [
    "api.lead.get",
    "mcp.lead.get",
    "api.lead.create",
    "mcp.lead.create",
    "api.lead.update",
    "mcp.lead.update",
    "api.lead.add-note",
    "mcp.lead.add-note",
    "api.lead.delete",
    "mcp.lead.delete",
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
    const leadsIn = (orgId: string) =>
      cell
        .query<{ name: string; phone: string; status: string; property_id: string }>(
          "select name, phone, status, property_id from leads where org_id = ? order by name",
          orgId,
        )
        .map((row) => [row.name, row.phone, row.status, row.property_id === home]);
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

    const danaInput = {
      propertyId: home,
      name: "Dana Whitfield",
      phone: "+15555550111",
      email: "dana@example.com",
      moveInDate: "2027-02-01",
      bedrooms: 2,
      budget: 1800,
      source: "Walk-in",
      questions: ["Is parking included?"],
      notes: "Prefers a ground floor unit",
    };
    const eliInput = { propertyId: home, name: "Eli Navarro", phone: "+15555550122" };
    const dana = await cell.api<Lead>("POST", "/leads", danaInput);
    const eli = await cell.mcp<Lead>("lead_create", eliInput);
    const createdView = (lead: Lead) => [
      lead.propertyId === home,
      lead.orgId === world.orgId,
      lead.name,
      lead.phone,
      lead.email,
      lead.status,
      lead.budget,
      lead.questions,
      lead.notes,
    ];
    assert.deepEqual(
      [createdView(dana), createdView(eli)],
      [
        [
          true,
          true,
          "Dana Whitfield",
          "+15555550111",
          "dana@example.com",
          "new",
          1800,
          ["Is parking included?"],
          "Prefers a ground floor unit",
        ],
        [true, true, "Eli Navarro", "+15555550122", null, "new", null, [], null],
      ],
    );

    const fay = { ...eliInput, name: "Fay Okafor" };
    const createRefusals = {
      duplicateHttp: httpError(await as(cell.apiKey, "POST", "/leads", eliInput)),
      duplicateMcp: await cell.mcpRejection("lead_create", danaInput, cell.apiKey, {
        message: true,
      }),
      phoneHttp: httpError(await as(cell.apiKey, "POST", "/leads", { ...fay, phone: "555-0133" })),
      phoneMcp: await cell.mcpRejection("lead_create", { ...fay, phone: "555-0133" }),
      strayHttp: httpError(await as(cell.apiKey, "POST", "/leads", { ...fay, unit: "4B" })),
      strayMcp: await cell.mcpRejection("lead_create", { ...fay, unit: "4B" }),
      unknownPropertyHttp: httpError(
        await as(cell.apiKey, "POST", "/leads", { ...fay, propertyId: UNKNOWN_PROPERTY }),
      ),
      unknownPropertyMcp: await cell.mcpRejection(
        "lead_create",
        { ...fay, propertyId: UNKNOWN_PROPERTY },
        cell.apiKey,
        { message: true },
      ),
    };

    const contacted = await cell.api<Lead>("PATCH", `/leads/${dana.id}`, {
      status: "contacted",
      budget: 1900,
    });
    const updateRefusals = {
      lostHttp: httpError(await as(cell.apiKey, "PATCH", `/leads/${eli.id}`, { status: "lost" })),
      lostMcp: await cell.mcpRejection("lead_update", { id: eli.id, status: "lost" }, cell.apiKey, {
        message: true,
      }),
      strayHttp: httpError(await as(cell.apiKey, "PATCH", `/leads/${dana.id}`, { unit: "4B" })),
      strayMcp: await cell.mcpRejection("lead_update", { id: dana.id, unit: "4B" }),
      duplicateHttp: httpError(
        await as(cell.apiKey, "PATCH", `/leads/${eli.id}`, {
          name: "Dana Whitfield",
          phone: "+15555550111",
        }),
      ),
      duplicateMcp: await cell.mcpRejection(
        "lead_update",
        { id: eli.id, name: "Dana Whitfield", phone: "+15555550111" },
        cell.apiKey,
        { message: true },
      ),
    };
    const lost = await cell.mcp<Lead>("lead_update", {
      id: eli.id,
      status: "lost",
      lostReason: "Chose another building",
    });
    assert.deepEqual(
      [
        [contacted.status, contacted.budget, contacted.lostReason],
        [lost.status, lost.lostReason],
      ],
      [
        ["contacted", 1900, null],
        ["lost", "Chose another building"],
      ],
    );

    const noteHttp = await cell.api<Event>("POST", `/leads/${dana.id}/notes`, {
      body: "Toured the model unit",
    });
    const noteMcp = await cell.mcp<Event>("lead_add_note", {
      id: eli.id,
      body: "Asked to be kept on file",
    });
    assert.deepEqual(
      [noteHttp, noteMcp].map((n) => [n.leadId, n.kind, n.body, n.status]),
      [
        [dana.id, "note", "Toured the model unit", null],
        [eli.id, "note", "Asked to be kept on file", null],
      ],
    );
    const noteRefusals = {
      emptyHttp: httpError(
        await as(cell.apiKey, "POST", `/leads/${dana.id}/notes`, { body: "  " }),
      ),
      emptyMcp: await cell.mcpRejection("lead_add_note", { id: dana.id, body: "  " }),
    };

    const reads = {
      danaHttp: await cell.api<LeadWithTimeline>("GET", `/leads/${dana.id}`),
      danaMcp: await cell.mcp<LeadWithTimeline>("lead_get", { id: dana.id }),
      eliHttp: await cell.api<LeadWithTimeline>("GET", `/leads/${eli.id}`),
      eliMcp: await cell.mcp<LeadWithTimeline>("lead_get", { id: eli.id }),
    };
    assert.deepEqual(reads.danaHttp, reads.danaMcp);
    assert.deepEqual(reads.eliHttp, reads.eliMcp);
    const readView = (lead: LeadWithTimeline) => [
      lead.status,
      lead.budget,
      lead.lostReason,
      lead.timeline.map((e) => [e.kind, e.status, e.body]),
    ];
    const read = { dana: readView(reads.danaHttp), eli: readView(reads.eliHttp) };

    const annex = await cell.api<{ id: string }>("POST", "/properties", {
      name: "Maple Court Annex",
      address: "102 Maple Street, Springfield, IL 62701",
    });
    const reader = await key("Leasing auditor", "read");
    const writer = await key("Leasing desk", "read,write");
    const annexKey = await key("Annex desk", "read,write,admin", annex.id);
    const readerGet = {
      http: await as(reader, "GET", `/leads/${dana.id}`),
      mcp: await cell.mcp<LeadWithTimeline>("lead_get", { id: dana.id }, reader),
    };
    assert.deepEqual(readerGet, {
      http: { status: 200, body: reads.danaHttp },
      mcp: reads.danaHttp,
    });
    const changes = async (k: string) => ({
      createHttp: httpError(await as(k, "POST", "/leads", fay)),
      createMcp: await cell.mcpRejection("lead_create", fay, k, { message: true }),
      updateHttp: httpError(await as(k, "PATCH", `/leads/${dana.id}`, { notes: "x" })),
      updateMcp: await cell.mcpRejection("lead_update", { id: dana.id, notes: "x" }, k, {
        message: true,
      }),
      noteHttp: httpError(await as(k, "POST", `/leads/${dana.id}/notes`, { body: "x" })),
      noteMcp: await cell.mcpRejection("lead_add_note", { id: dana.id, body: "x" }, k, {
        message: true,
      }),
      deleteHttp: httpError(await as(k, "DELETE", `/leads/${dana.id}`)),
      deleteMcp: await cell.mcpRejection("lead_delete", { id: dana.id }, k, { message: true }),
    });
    const readOnly = await changes(reader);
    const writerDelete = {
      http: httpError(await as(writer, "DELETE", `/leads/${dana.id}`)),
      mcp: await cell.mcpRejection("lead_delete", { id: dana.id }, writer, { message: true }),
    };
    const outsider = async (k: string) => ({
      getHttp: httpError(await as(k, "GET", `/leads/${dana.id}`)),
      getMcp: await cell.mcpRejection("lead_get", { id: dana.id }, k, { message: true }),
      ...(await changes(k)),
    });
    const foreign = await outsider(other.apiKey);
    const scoped = await outsider(annexKey);
    assert.deepEqual(leadsIn(world.orgId), [
      ["Dana Whitfield", "+15555550111", "contacted", true],
      ["Eli Navarro", "+15555550122", "lost", true],
    ]);
    assert.deepEqual(leadsIn(other.orgId), []);
    assert.deepEqual(await cell.api("GET", `/leads/${dana.id}`), reads.danaHttp);

    const ivy = { propertyId: annex.id, name: "Ivy Chen", phone: "+15555550166" };
    const ownCreated = await as(annexKey, "POST", "/leads", ivy);
    const ownId = (ownCreated.body as Lead).id;
    const ownProperty = {
      created: [ownCreated.status, (ownCreated.body as Lead).propertyId === annex.id],
      getHttp: (await as(annexKey, "GET", `/leads/${ownId}`)).status,
      getMcp: (await cell.mcp<Lead>("lead_get", { id: ownId }, annexKey)).name,
      deleted: (await as(annexKey, "DELETE", `/leads/${ownId}`)).status,
    };
    assert.deepEqual(ownProperty, {
      created: [201, true],
      getHttp: 200,
      getMcp: "Ivy Chen",
      deleted: 204,
    });

    const removedHttp = await as(cell.apiKey, "DELETE", `/leads/${dana.id}`);
    const removedMcp = await cell.mcp("lead_delete", { id: eli.id });
    const gone = {
      getHttp: httpError(await as(cell.apiKey, "GET", `/leads/${dana.id}`)),
      getMcp: await cell.mcpRejection("lead_get", { id: eli.id }, cell.apiKey, { message: true }),
      deleteMcp: await cell.mcpRejection("lead_delete", { id: eli.id }, cell.apiKey, {
        message: true,
      }),
    };
    assert.deepEqual(leadsIn(world.orgId), []);
    assert.deepEqual(
      cell
        .query<{ n: number }>(
          "select count(*) as n from lead_events where lead_id in (?, ?)",
          dana.id,
          eli.id,
        )
        .map(({ n }) => n),
      [0],
    );
    const refused = (status: number, code: string, message: string) => ({
      http: { status, code, message, fields: null },
      mcp: { rpc: -32000, code, status, fields: null, message: `MCP error -32000: ${message}` },
    });
    const invalid = (fields: string[], keys?: string[]) => ({
      http: {
        status: 422,
        code: "validation_error",
        message: "invalid request body",
        fields,
        ...(keys ? { keys } : {}),
      },
      mcp: {
        rpc: -32602,
        code: "validation_error",
        status: null,
        fields,
        ...(keys ? { keys } : {}),
      },
    });
    const pair = (name: string, expected: { http: unknown; mcp: unknown }) => ({
      [`${name}Http`]: expected.http,
      [`${name}Mcp`]: expected.mcp,
    });
    const samePerson = refused(
      409,
      "conflict",
      "An open lead already exists for this name and phone number",
    );
    const leadNotFound = refused(404, "not_found", "lead not found");
    const propertyNotFound = refused(404, "not_found", "property not found");
    const stray = invalid([""], ["unit"]);
    assert.deepEqual(createRefusals, {
      ...pair("duplicate", samePerson),
      ...pair("phone", invalid(["phone"])),
      ...pair("stray", stray),
      ...pair("unknownProperty", propertyNotFound),
    });
    assert.deepEqual(updateRefusals, {
      ...pair("lost", refused(409, "conflict", "A lost reason is required")),
      ...pair("stray", stray),
      ...pair("duplicate", samePerson),
    });
    assert.deepEqual(noteRefusals, pair("empty", invalid(["body"])));
    assert.deepEqual(read, {
      dana: [
        "contacted",
        1900,
        null,
        [
          ["status", "contacted", null],
          ["note", null, "Toured the model unit"],
        ],
      ],
      eli: [
        "lost",
        null,
        "Chose another building",
        [
          ["status", "lost", "Chose another building"],
          ["note", null, "Asked to be kept on file"],
        ],
      ],
    });
    const scopeDenied = (operation: string, scope: string, has: string) =>
      refused(403, "scope_denied", `${operation} requires the ${scope} scope; this key has ${has}`);
    assert.deepEqual(readOnly, {
      ...pair("create", scopeDenied("lead.create", "write", "read")),
      ...pair("update", scopeDenied("lead.update", "write", "read")),
      ...pair("note", scopeDenied("lead.add-note", "write", "read")),
      ...pair("delete", scopeDenied("lead.delete", "admin", "read")),
    });
    assert.deepEqual(writerDelete, scopeDenied("lead.delete", "admin", "read, write"));
    const unseen = {
      ...pair("get", leadNotFound),
      ...pair("create", propertyNotFound),
      ...pair("update", leadNotFound),
      ...pair("note", leadNotFound),
      ...pair("delete", leadNotFound),
    };
    assert.deepEqual({ foreign, scoped }, { foreign: unseen, scoped: unseen });
    assert.deepEqual(
      { removedHttp, removedMcp, gone },
      {
        removedHttp: { status: 204, body: null },
        removedMcp: null,
        gone: {
          getHttp: leadNotFound.http,
          getMcp: leadNotFound.mcp,
          deleteMcp: leadNotFound.mcp,
        },
      },
    );
    const gwen = { propertyId: home, name: "Gwen Park", phone: "+15555550144" };
    const hal = { propertyId: home, name: "Hal Ortiz", phone: "+15555550155" };
    const keyed = (body: unknown, k: string) =>
      as(cell.apiKey, "POST", "/leads", body, { "idempotency-key": k });
    const firstHttp = await keyed(gwen, "walk-in-gwen");
    const againHttp = await keyed(gwen, "walk-in-gwen");
    const firstMcp = await cell.mcp<Lead>("lead_create", { ...hal, idempotencyKey: "walk-in-hal" });
    const againMcp = await cell.mcp<Lead>("lead_create", { ...hal, idempotencyKey: "walk-in-hal" });
    const afterRetries = leadsIn(world.orgId);
    const reusedHttp = httpError(await keyed({ ...gwen, name: "Gwen Parker" }, "walk-in-gwen"));
    const reusedMcp = await cell.mcpRejection(
      "lead_create",
      { ...hal, name: "Hal Ortega", idempotencyKey: "walk-in-hal" },
      cell.apiKey,
      { message: true },
    );
    const gwenId = (firstHttp.body as Lead).id;
    await as(cell.apiKey, "DELETE", `/leads/${gwenId}`);
    await cell.mcp("lead_delete", { id: firstMcp.id });
    const afterDeleteHttp = await keyed(gwen, "walk-in-gwen");
    const afterDeleteMcp = await cell.mcpRejection(
      "lead_create",
      { ...hal, idempotencyKey: "walk-in-hal" },
      cell.apiKey,
      { message: true },
    );
    const keyReused = refused(
      422,
      "idempotency_key_reused",
      "this idempotency key was used for a different request",
    );
    const storedNames = cell
      .query<{ response: string }>(
        "select response from idempotency_keys where org_id = ? and key in ('walk-in-gwen', 'walk-in-hal') order by key",
        world.orgId,
      )
      .map(({ response }) => /Gwen Park|Hal Ortiz/.test(response));
    const idempotency = {
      retried: [
        firstHttp.status,
        againHttp.status,
        JSON.stringify(againHttp.body) === JSON.stringify(firstHttp.body),
        JSON.stringify(againMcp) === JSON.stringify(firstMcp),
      ],
      afterRetries,
      reusedHttp,
      reusedMcp,
      afterDeleteHttp: httpError(afterDeleteHttp),
      afterDeleteMcp,
      storedNames,
      leadsLeft: leadsIn(world.orgId),
    };
    assert.deepEqual(idempotency, {
      retried: [201, 201, true, true],
      afterRetries: [
        ["Gwen Park", "+15555550144", "new", true],
        ["Hal Ortiz", "+15555550155", "new", true],
      ],
      reusedHttp: keyReused.http,
      reusedMcp: keyReused.mcp,
      afterDeleteHttp: keyReused.http,
      afterDeleteMcp: keyReused.mcp,
      storedNames: [false, false],
      leadsLeft: [],
    });

    observe("leads", {
      read,
      createRefusals,
      updateRefusals,
      noteRefusals,
      readOnly,
      writerDelete,
      foreign,
      scoped,
      deleted: { removedHttp, removedMcp, gone },
      idempotency,
      ownProperty,
    });
  },
};
