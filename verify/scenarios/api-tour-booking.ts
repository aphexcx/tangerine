import assert from "node:assert/strict";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type Tour = {
  id: string;
  orgId: string;
  propertyId: string;
  leadId: string;
  listingId: string | null;
  startAt: string;
  endAt: string;
  timezone: string;
  status: string;
  guide: string | null;
  notes: string | null;
  sourceCallId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

type TourRow = {
  id: string;
  org_id: string;
  property_id: string;
  lead_id: string;
  listing_id: string | null;
  start_at: number;
  end_at: number;
  timezone: string;
  status: string;
  guide: string | null;
  notes: string | null;
  source_call_id: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
};

type Slots = {
  configured: boolean;
  meetingInstructions: string | null;
  slots: { start: string; end: string }[];
};

const iso = (ms: number) => new Date(ms).toISOString();

export const apiTourBooking: Scenario = {
  name: "api-tour-booking",
  summary:
    "An operator configures tour hours, reads open slots, books, reads and cancels tours through HTTP and MCP; stored settings and tours match every response, a full slot or a second cancel is refused, and another tenant cannot reach any of it on either transport.",
  proves: [
    "api.tour.settings-get",
    "mcp.tour.settings-get",
    "api.tour.settings-put",
    "mcp.tour.settings-put",
    "api.tour.slots",
    "mcp.tour.slots",
    "api.tour.create",
    "mcp.tour.create",
    "api.tour.get",
    "mcp.tour.get",
    "api.tour.cancel",
    "mcp.tour.cancel",
  ],
  line: { kind: "legacy" },
  async run({ cell, world, observe }) {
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
          error?: {
            code: string;
            message: string;
            details?: { code: string; path: (string | number)[]; keys?: string[] }[];
          };
        } | null
      )?.error;
      return {
        status: reply.status,
        code: error?.code ?? null,
        issues:
          error?.details?.map((d) => ({
            code: d.code,
            path: d.path.join("."),
            ...(d.keys ? { keys: d.keys } : {}),
          })) ?? null,
      };
    };
    const home = world.propertyId;
    const notFound = { rpc: -32000, code: "not_found", status: 404, fields: null };
    const conflict = { rpc: -32000, code: "conflict", status: 409, fields: null };
    const storedSettings = () =>
      cell
        .query<{ property_id: string; data: string }>(
          "select property_id, data from tour_settings order by property_id",
        )
        .map((row) => ({ propertyId: row.property_id, settings: JSON.parse(row.data) as unknown }));
    const tours = (): Tour[] =>
      cell.query<TourRow>("select * from tours order by id").map((row) => ({
        id: row.id,
        orgId: row.org_id,
        propertyId: row.property_id,
        leadId: row.lead_id,
        listingId: row.listing_id,
        startAt: iso(row.start_at),
        endAt: iso(row.end_at),
        timezone: row.timezone,
        status: row.status,
        guide: row.guide,
        notes: row.notes,
        sourceCallId: row.source_call_id,
        createdBy: row.created_by,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
      }));
    const stored = (id: string) => tours().find((t) => t.id === id);
    const leadStatus = (id: string) =>
      cell.query<{ status: string }>("select status from leads where id = ?", id)[0]?.status;

    const settingsPath = `/properties/${home}/tour-settings`;
    const empty = {
      http: await cell.api("GET", settingsPath),
      mcp: await cell.mcp("tour_settings_get", { propertyId: home }),
    };
    assert.deepEqual(empty, { http: { settings: null }, mcp: { settings: null } });

    const weekday = [{ open: "09:00", close: "17:00" }];
    const first = {
      enabled: true,
      hours: {
        monday: weekday,
        tuesday: weekday,
        wednesday: weekday,
        thursday: weekday,
        friday: weekday,
        saturday: [],
        sunday: [],
        closures: [],
      },
      lengthMinutes: 30,
      gapMinutes: 0,
      noticeMinutes: 120,
      horizonDays: 7,
      capacity: 1,
      guides: ["Leasing office"],
      meetingInstructions: "Meet at the leasing office.",
      feedIncludePhone: false,
    };
    const putHttp = await cell.api("PUT", settingsPath, first);
    assert.deepEqual(putHttp, { ...first, propertyId: home });
    assert.deepEqual(storedSettings(), [{ propertyId: home, settings: first }]);
    assert.deepEqual(await cell.mcp("tour_settings_get", { propertyId: home }), {
      settings: first,
    });

    const second = {
      ...first,
      hours: { ...first.hours, closures: ["2026-03-05"] },
      guides: ["Leasing office", "Avery Lane"],
      meetingInstructions: "Meet at the front entrance.",
    };
    const putMcp = await cell.mcp("tour_settings_put", { propertyId: home, ...second });
    assert.deepEqual(putMcp, { ...second, propertyId: home });
    assert.deepEqual(storedSettings(), [{ propertyId: home, settings: second }]);
    assert.deepEqual(await cell.api("GET", settingsPath), { settings: second });

    const zeroLength = await as(cell.apiKey, "PUT", settingsPath, { ...second, lengthMinutes: 0 });
    assert.deepEqual(httpError(zeroLength), {
      status: 422,
      code: "validation_error",
      issues: [{ code: "too_small", path: "lengthMinutes" }],
    });
    const unknownKey = await as(cell.apiKey, "PUT", settingsPath, { ...second, bufferMinutes: 5 });
    assert.deepEqual(httpError(unknownKey), {
      status: 422,
      code: "validation_error",
      issues: [{ code: "unrecognized_keys", path: "", keys: ["bufferMinutes"] }],
    });
    const zeroLengthMcp = await cell.mcpRejection("tour_settings_put", {
      propertyId: home,
      ...second,
      lengthMinutes: 0,
    });
    assert.deepEqual(zeroLengthMcp, {
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: ["lengthMinutes"],
    });
    const unknownKeyMcp = await cell.mcpRejection("tour_settings_put", {
      propertyId: home,
      ...second,
      bufferMinutes: 5,
    });
    assert.deepEqual(unknownKeyMcp, {
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: [""],
      keys: ["bufferMinutes"],
    });
    const settingsRetry = { propertyId: home, ...second, idempotencyKey: "settings-retry" };
    assert.deepEqual(
      [
        await cell.mcp("tour_settings_put", settingsRetry),
        await cell.mcp("tour_settings_put", settingsRetry),
      ],
      [
        { ...second, propertyId: home },
        { ...second, propertyId: home },
      ],
    );
    const strayIdempotencyKey = await cell.mcpRejection("tour_settings_put", {
      ...settingsRetry,
      enabled: false,
    });
    assert.deepEqual(strayIdempotencyKey, {
      rpc: -32000,
      code: "idempotency_key_reused",
      status: 422,
      fields: null,
    });
    assert.deepEqual(storedSettings(), [{ propertyId: home, settings: second }]);

    const slotsPath = `/properties/${home}/tour-slots?from=2026-03-04&through=2026-03-06`;
    const open = await cell.api<Slots>("GET", slotsPath);
    assert.deepEqual(
      await cell.mcp("tour_slots", { propertyId: home, from: "2026-03-04", through: "2026-03-06" }),
      open,
    );
    const halfHours = (startMs: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        start: iso(startMs + i * 1_800_000),
        end: iso(startMs + (i + 1) * 1_800_000),
      }));
    assert.deepEqual(open, {
      configured: true,
      meetingInstructions: "Meet at the front entrance.",
      slots: halfHours(Date.UTC(2026, 2, 4, 17, 30), 6),
    });
    const pastClosure = await cell.api<Slots>(
      "GET",
      `/properties/${home}/tour-slots?from=2026-03-05&through=2026-03-06`,
    );
    assert.deepEqual(pastClosure.slots, halfHours(Date.UTC(2026, 2, 6, 14, 0), 6));

    const lead = await cell.api<{ id: string; status: string }>("POST", "/leads", {
      propertyId: home,
      name: "Jordan Avery",
      phone: "+15550100501",
    });
    const firstSlot = open.slots[0]?.start as string;
    const secondSlot = open.slots[1]?.start as string;
    const booked = await cell.api<Tour>("POST", "/tours", {
      propertyId: home,
      leadId: lead.id,
      startAt: firstSlot,
      notes: "Prefers the corner unit",
    });
    assert.deepEqual(stored(booked.id), booked);
    assert.deepEqual(
      [booked.status, booked.startAt, booked.leadId, booked.guide],
      ["booked", firstSlot, lead.id, null],
    );
    assert.equal(leadStatus(lead.id), "tour_booked");
    assert.deepEqual(await cell.mcp("tour_get", { id: booked.id }), booked);
    const full = await cell.mcpRejection("tour_create", {
      propertyId: home,
      leadId: lead.id,
      startAt: firstSlot,
    });
    assert.deepEqual(full, conflict);
    const afterBooking = await cell.api<Slots>("GET", slotsPath);
    assert.deepEqual(afterBooking.slots.map((s) => s.start).includes(firstSlot), false);

    const guided = await cell.mcp<Tour>("tour_create", {
      propertyId: home,
      leadId: lead.id,
      startAt: secondSlot,
      guide: "Avery Lane",
    });
    assert.deepEqual(stored(guided.id), guided);
    assert.deepEqual(await cell.api("GET", `/tours/${guided.id}`), guided);
    const unknownGuide = await as(cell.apiKey, "POST", "/tours", {
      propertyId: home,
      leadId: lead.id,
      startAt: open.slots[2]?.start,
      guide: "Nobody",
    });
    assert.deepEqual(httpError(unknownGuide), { status: 409, code: "conflict", issues: null });
    assert.equal(
      (unknownGuide.body as { error: { message: string } }).error.message,
      "Guide is not configured for this property",
    );
    const misspelled = {
      propertyId: home,
      leadId: lead.id,
      startAt: open.slots[2]?.start,
      guideName: "Avery Lane",
    };
    assert.deepEqual(httpError(await as(cell.apiKey, "POST", "/tours", misspelled)), {
      status: 422,
      code: "validation_error",
      issues: [{ code: "unrecognized_keys", path: "", keys: ["guideName"] }],
    });
    assert.deepEqual(await cell.mcpRejection("tour_create", misspelled), {
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: [""],
      keys: ["guideName"],
    });
    assert.equal(tours().length, 2);

    const cancelled = await cell.api<Tour>("POST", `/tours/${booked.id}/cancel`);
    assert.deepEqual(stored(booked.id), cancelled);
    assert.deepEqual({ ...cancelled, status: "booked", updatedAt: booked.updatedAt }, booked);
    assert.equal(cancelled.status, "cancelled");
    const again = await cell.mcpRejection("tour_cancel", { id: booked.id });
    assert.deepEqual(again, conflict);
    const reopened = await cell.api<Slots>("GET", slotsPath);
    assert.equal(reopened.slots[0]?.start, firstSlot);
    const cancelledMcp = await cell.mcp<Tour>("tour_cancel", { id: guided.id });
    assert.deepEqual(stored(guided.id), cancelledMcp);
    assert.equal(cancelledMcp.status, "cancelled");

    const settledTours = tours();
    const settledSettings = storedSettings();
    const foreignHttp = {
      settingsGet: httpError(await as(other.apiKey, "GET", settingsPath)),
      settingsPut: httpError(await as(other.apiKey, "PUT", settingsPath, first)),
      slots: httpError(await as(other.apiKey, "GET", slotsPath)),
      create: httpError(
        await as(other.apiKey, "POST", "/tours", {
          propertyId: home,
          leadId: lead.id,
          startAt: secondSlot,
        }),
      ),
      get: httpError(await as(other.apiKey, "GET", `/tours/${guided.id}`)),
      cancel: httpError(await as(other.apiKey, "POST", `/tours/${guided.id}/cancel`)),
    };
    const missing = { status: 404, code: "not_found", issues: null };
    assert.deepEqual(foreignHttp, {
      settingsGet: missing,
      settingsPut: missing,
      slots: missing,
      create: missing,
      get: missing,
      cancel: missing,
    });
    const foreignMcp = {
      settingsGet: await cell.mcpRejection("tour_settings_get", { propertyId: home }, other.apiKey),
      settingsPut: await cell.mcpRejection(
        "tour_settings_put",
        { propertyId: home, ...first },
        other.apiKey,
      ),
      slots: await cell.mcpRejection(
        "tour_slots",
        { propertyId: home, from: "2026-03-04", through: "2026-03-06" },
        other.apiKey,
      ),
      create: await cell.mcpRejection(
        "tour_create",
        { propertyId: home, leadId: lead.id, startAt: secondSlot },
        other.apiKey,
      ),
      get: await cell.mcpRejection("tour_get", { id: guided.id }, other.apiKey),
      cancel: await cell.mcpRejection("tour_cancel", { id: booked.id }, other.apiKey),
    };
    assert.deepEqual(foreignMcp, {
      settingsGet: notFound,
      settingsPut: notFound,
      slots: notFound,
      create: notFound,
      get: notFound,
      cancel: notFound,
    });
    assert.deepEqual(tours(), settledTours);
    assert.deepEqual(storedSettings(), settledSettings);

    const view = ({
      id,
      orgId: _o,
      propertyId: _p,
      leadId: _l,
      createdBy: _b,
      createdAt: _c,
      updatedAt: _u,
      ...rest
    }: Tour) => ({
      tour: id === booked.id ? "first" : "second",
      ...rest,
    });
    observe("tour-booking", {
      settings: [putHttp, putMcp],
      open,
      afterBooking: afterBooking.slots,
      tours: [view(cancelled), view(cancelledMcp)],
      rejections: {
        zeroLength: httpError(zeroLength),
        unknownKey: httpError(unknownKey),
        zeroLengthMcp,
        full,
        unknownGuide: httpError(unknownGuide),
        again,
      },
      leadStatus: leadStatus(lead.id),
      foreignHttp,
      foreignMcp,
    });
  },
};
