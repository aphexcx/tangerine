import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

type Slots = { slots: { start: string; end: string }[] };

const iso = (ms: number) => new Date(ms).toISOString();
const stamp = (value: string) => value.replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const FEED_URL = new RegExp(
  `^https://${PUBLIC_HOST.replaceAll(".", "\\.")}/calendar/([A-Za-z0-9_-]{43})$`,
);

export const apiTourCalendar: Scenario = {
  name: "api-tour-calendar",
  summary:
    "An operator reschedules, annotates, completes and cancels tours, reads the property calendar and creates, rotates and revokes its private feed through HTTP and MCP; stored tours and feed hashes match every response, the feed serves exactly the calendar until it is rotated or revoked, and another tenant cannot reach any of it on either transport.",
  proves: [
    "api.tour.update",
    "mcp.tour.update",
    "api.tour.calendar-get",
    "mcp.tour.calendar-get",
    "api.tour.feed-create",
    "mcp.tour.feed-create",
    "api.tour.feed-rotate",
    "mcp.tour.feed-rotate",
    "api.tour.feed-revoke",
    "mcp.tour.feed-revoke",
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
            details?: { code: string; path: (string | number)[] }[];
          };
        } | null
      )?.error;
      return {
        status: reply.status,
        code: error?.code ?? null,
        message: error?.message ?? null,
        issues: error?.details?.map((d) => ({ code: d.code, path: d.path.join(".") })) ?? null,
      };
    };
    const feed = async (url: string) => {
      const response = await fetch(`${cell.url}${new URL(url).pathname}`, {
        headers: { host: PUBLIC_HOST },
      });
      return {
        status: response.status,
        type: response.headers.get("content-type"),
        body: await response.text(),
      };
    };
    const token = (url: string) => {
      const match = FEED_URL.exec(url);
      assert.ok(match?.[1], url);
      return match[1];
    };
    const home = world.propertyId;
    const notFound = { rpc: -32000, code: "not_found", status: 404, fields: null };
    const conflict = { rpc: -32000, code: "conflict", status: 409, fields: null };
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
    const feeds = () =>
      cell
        .query<{ property_id: string; token_hash: string }>(
          "select property_id, token_hash from tour_feeds order by property_id",
        )
        .map((row) => ({ property_id: row.property_id, token_hash: row.token_hash }));

    const weekday = [{ open: "09:00", close: "17:00" }];
    const settings = {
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
      guides: ["Leasing office", "Avery Lane"],
      meetingInstructions: "Meet at the leasing office.",
      feedIncludePhone: false,
    };
    await cell.api("PUT", `/properties/${home}/tour-settings`, settings);
    const lead = await cell.api<{ id: string }>("POST", "/leads", {
      propertyId: home,
      name: "Avery, Jordan; Jr.",
      phone: "+15550100501",
      bedrooms: 2,
      moveInDate: "2026-04-01",
      budget: 1800,
    });
    const slotsPath = `/properties/${home}/tour-slots?from=2026-03-04&through=2026-03-04`;
    const openStarts = async () =>
      (await cell.api<Slots>("GET", slotsPath)).slots.map((s) => s.start);
    const slot = (i: number) => iso(Date.UTC(2026, 2, 4, 17, 30) + i * 1_800_000);
    assert.deepEqual(await openStarts(), [0, 1, 2, 3, 4, 5].map(slot));

    const a = await cell.api<Tour>("POST", "/tours", {
      propertyId: home,
      leadId: lead.id,
      startAt: slot(0),
    });
    const b = await cell.mcp<Tour>("tour_create", {
      propertyId: home,
      leadId: lead.id,
      startAt: slot(1),
    });

    const annotated = await cell.api<Tour>("PATCH", `/tours/${a.id}`, {
      notes: "Bring photo ID",
      guide: "Avery Lane",
    });
    assert.deepEqual(stored(a.id), annotated);
    assert.deepEqual({ ...annotated, notes: a.notes, guide: a.guide, updatedAt: a.updatedAt }, a);
    assert.deepEqual([annotated.notes, annotated.guide], ["Bring photo ID", "Avery Lane"]);

    const moved = await cell.mcp<Tour>("tour_update", { id: a.id, startAt: slot(3) });
    assert.deepEqual(stored(a.id), moved);
    assert.deepEqual(
      [moved.startAt, moved.endAt, moved.status, moved.notes, moved.guide],
      [slot(3), slot(4), "booked", "Bring photo ID", "Avery Lane"],
    );
    assert.deepEqual(await openStarts(), [0, 2, 4, 5, 6, 7].map(slot));

    const settled = tours();
    const takenHttp = httpError(
      await as(cell.apiKey, "PATCH", `/tours/${a.id}`, { startAt: slot(1) }),
    );
    assert.deepEqual(takenHttp, {
      status: 409,
      code: "conflict",
      message: "The requested tour time is unavailable",
      issues: null,
    });
    const takenMcp = await cell.mcpRejection("tour_update", { id: a.id, startAt: slot(1) });
    assert.deepEqual(takenMcp, conflict);
    const emptyHttp = httpError(await as(cell.apiKey, "PATCH", `/tours/${a.id}`, {}));
    assert.deepEqual(emptyHttp, {
      status: 422,
      code: "validation_error",
      message: "invalid request body",
      issues: [{ code: "custom", path: "" }],
    });
    const emptyMcp = await cell.mcpRejection("tour_update", { id: a.id });
    assert.deepEqual(emptyMcp, {
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: [""],
    });
    const moveAndCancel = httpError(
      await as(cell.apiKey, "PATCH", `/tours/${a.id}`, {
        startAt: slot(4),
        status: "cancelled",
      }),
    );
    assert.deepEqual(moveAndCancel, {
      status: 409,
      code: "conflict",
      message: "Move and status change must be separate",
      issues: null,
    });
    const unknownGuideHttp = httpError(
      await as(cell.apiKey, "PATCH", `/tours/${a.id}`, { guide: "Nobody" }),
    );
    assert.deepEqual(unknownGuideHttp, {
      status: 409,
      code: "conflict",
      message: "Guide is not configured for this property",
      issues: null,
    });
    const unknownGuideMcp = await cell.mcpRejection("tour_update", { id: a.id, guide: "Nobody" });
    assert.deepEqual(unknownGuideMcp, conflict);
    assert.deepEqual(tours(), settled);

    const completed = await cell.mcp<Tour>("tour_update", { id: b.id, status: "completed" });
    assert.deepEqual(stored(b.id), completed);
    assert.equal(completed.status, "completed");
    const afterCompleted = httpError(
      await as(cell.apiKey, "PATCH", `/tours/${b.id}`, { notes: "Late" }),
    );
    assert.deepEqual(afterCompleted, {
      status: 409,
      code: "conflict",
      message: "Only booked tours can be changed",
      issues: null,
    });
    assert.deepEqual(stored(b.id), completed);

    const c = await cell.api<Tour>("POST", "/tours", {
      propertyId: home,
      leadId: lead.id,
      startAt: slot(0),
    });
    const cancelled = await cell.api<Tour>("PATCH", `/tours/${a.id}`, { status: "cancelled" });
    assert.deepEqual(stored(a.id), cancelled);
    assert.deepEqual({ ...cancelled, status: "booked", updatedAt: moved.updatedAt }, moved);
    assert.deepEqual(await openStarts(), [1, 2, 3, 4, 5, 6].map(slot));

    const details = "Bedrooms: 2\\nMove-in: 2026-04-01\\nBudget: 1800";
    const event = (t: Tour, phone: boolean) => [
      "BEGIN:VEVENT",
      `UID:${t.id}@tangerine`,
      `DTSTAMP:${stamp(t.updatedAt)}`,
      `LAST-MODIFIED:${stamp(t.updatedAt)}`,
      `DTSTART:${stamp(t.startAt)}`,
      `DTEND:${stamp(t.endAt)}`,
      "SUMMARY:Tour: Avery\\, Jordan\\; Jr.",
      `DESCRIPTION:${details}${phone ? "\\nPhone: +15550100501" : ""}`,
      ...(t.status === "cancelled" ? ["STATUS:CANCELLED"] : []),
      "END:VEVENT",
    ];
    const events = (calendar: string) => {
      assert.ok(calendar.endsWith("\r\n"));
      for (const raw of calendar.split("\r\n")) assert.ok(Buffer.byteLength(raw) <= 75, raw);
      const lines = calendar.replaceAll("\r\n ", "").split("\r\n").slice(0, -1);
      assert.deepEqual(lines.slice(0, 4), [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Tangerine//Tours//EN",
        "CALSCALE:GREGORIAN",
      ]);
      assert.equal(lines.at(-1), "END:VCALENDAR");
      assert.equal(lines[4], "BEGIN:VEVENT");
      const grouped: string[][] = [];
      for (const line of lines.slice(4, -1)) {
        if (line === "BEGIN:VEVENT") grouped.push([]);
        grouped.at(-1)?.push(line);
      }
      return grouped.sort((x, y) => (x[1] ?? "").localeCompare(y[1] ?? ""));
    };
    const expected = (phone: boolean) =>
      [stored(a.id), stored(c.id)]
        .map((t) => event(t as Tour, phone))
        .sort((x, y) => (x[1] ?? "").localeCompare(y[1] ?? ""));
    const calendarPath = `/properties/${home}/tour-calendar`;
    const plainHttp = await cell.api<{ calendar: string }>("GET", calendarPath);
    const plainMcp = await cell.mcp<{ calendar: string }>("tour_calendar_get", {
      propertyId: home,
    });
    assert.deepEqual(plainMcp, plainHttp);
    assert.deepEqual(events(plainHttp.calendar), expected(false));

    await cell.mcp("tour_settings_put", { propertyId: home, ...settings, feedIncludePhone: true });
    const withPhone = await cell.api<{ calendar: string }>("GET", calendarPath);
    assert.ok(withPhone.calendar.includes("\r\n "));
    assert.deepEqual(events(withPhone.calendar), expected(true));

    const feedPath = `/properties/${home}/tour-feed`;
    const createdHttp = await as(cell.apiKey, "POST", feedPath);
    assert.equal(createdHttp.status, 201);
    const firstUrl = (createdHttp.body as { url: string }).url;
    assert.deepEqual(feeds(), [{ property_id: home, token_hash: sha256(token(firstUrl)) }]);
    const served = await feed(firstUrl);
    assert.deepEqual(served, {
      status: 200,
      type: "text/calendar; charset=utf-8",
      body: withPhone.calendar,
    });
    const duplicateHttp = httpError(await as(cell.apiKey, "POST", feedPath));
    assert.deepEqual(duplicateHttp, {
      status: 409,
      code: "conflict",
      message: "Calendar feed already exists",
      issues: null,
    });
    const duplicateMcp = await cell.mcpRejection("tour_feed_create", { propertyId: home });
    assert.deepEqual(duplicateMcp, conflict);
    assert.deepEqual(feeds(), [{ property_id: home, token_hash: sha256(token(firstUrl)) }]);

    const rotatedMcp = await cell.mcp<{ url: string }>("tour_feed_rotate", { propertyId: home });
    assert.notEqual(token(rotatedMcp.url), token(firstUrl));
    assert.deepEqual(feeds(), [{ property_id: home, token_hash: sha256(token(rotatedMcp.url)) }]);
    assert.equal((await feed(firstUrl)).status, 404);
    assert.equal((await feed(rotatedMcp.url)).body, withPhone.calendar);
    const rotatedHttp = await cell.api<{ url: string }>("POST", `${feedPath}/rotate`);
    assert.notEqual(token(rotatedHttp.url), token(rotatedMcp.url));
    assert.deepEqual(feeds(), [{ property_id: home, token_hash: sha256(token(rotatedHttp.url)) }]);
    assert.equal((await feed(rotatedMcp.url)).status, 404);
    assert.equal((await feed(rotatedHttp.url)).body, withPhone.calendar);

    const revokedHttp = await cell.api<{ revoked: boolean }>("DELETE", feedPath);
    assert.deepEqual(revokedHttp, { revoked: true });
    assert.deepEqual(feeds(), []);
    assert.equal((await feed(rotatedHttp.url)).status, 404);
    const revokedAgainMcp = await cell.mcp<{ revoked: boolean }>("tour_feed_revoke", {
      propertyId: home,
    });
    assert.deepEqual(revokedAgainMcp, { revoked: false });
    const rotateMissingHttp = httpError(await as(cell.apiKey, "POST", `${feedPath}/rotate`));
    assert.deepEqual(rotateMissingHttp, {
      status: 404,
      code: "not_found",
      message: "calendar feed not found",
      issues: null,
    });
    const rotateMissingMcp = await cell.mcpRejection("tour_feed_rotate", { propertyId: home });
    assert.deepEqual(rotateMissingMcp, notFound);
    assert.deepEqual(feeds(), []);

    const createdMcp = await cell.mcp<{ url: string }>("tour_feed_create", { propertyId: home });
    assert.deepEqual(feeds(), [{ property_id: home, token_hash: sha256(token(createdMcp.url)) }]);
    assert.equal((await feed(createdMcp.url)).body, withPhone.calendar);

    const settledTours = tours();
    const settledFeeds = feeds();
    const foreignHttp = {
      update: httpError(await as(other.apiKey, "PATCH", `/tours/${c.id}`, { notes: "Foreign" })),
      calendar: httpError(await as(other.apiKey, "GET", calendarPath)),
      create: httpError(await as(other.apiKey, "POST", feedPath)),
      rotate: httpError(await as(other.apiKey, "POST", `${feedPath}/rotate`)),
      revoke: httpError(await as(other.apiKey, "DELETE", feedPath)),
    };
    const missingProperty = {
      status: 404,
      code: "not_found",
      message: "property not found",
      issues: null,
    };
    assert.deepEqual(foreignHttp, {
      update: { ...missingProperty, message: "tour not found" },
      calendar: missingProperty,
      create: missingProperty,
      rotate: missingProperty,
      revoke: missingProperty,
    });
    const foreignMcp = {
      update: await cell.mcpRejection("tour_update", { id: c.id, notes: "Foreign" }, other.apiKey, {
        message: true,
      }),
      calendar: await cell.mcpRejection("tour_calendar_get", { propertyId: home }, other.apiKey),
      create: await cell.mcpRejection("tour_feed_create", { propertyId: home }, other.apiKey),
      rotate: await cell.mcpRejection("tour_feed_rotate", { propertyId: home }, other.apiKey),
      revoke: await cell.mcpRejection("tour_feed_revoke", { propertyId: home }, other.apiKey),
    };
    assert.deepEqual(foreignMcp, {
      update: { ...notFound, message: "MCP error -32000: tour not found" },
      calendar: notFound,
      create: notFound,
      rotate: notFound,
      revoke: notFound,
    });
    assert.deepEqual(tours(), settledTours);
    assert.deepEqual(feeds(), settledFeeds);
    assert.equal((await feed(createdMcp.url)).status, 200);

    const revokedMcp = await cell.mcp<{ revoked: boolean }>("tour_feed_revoke", {
      propertyId: home,
    });
    assert.deepEqual(revokedMcp, { revoked: true });
    assert.deepEqual(feeds(), []);
    assert.equal((await feed(createdMcp.url)).status, 404);

    const names = new Map([
      [a.id, "first"],
      [b.id, "second"],
      [c.id, "third"],
    ]);
    const view = ({
      id,
      orgId: _o,
      propertyId: _p,
      leadId: _l,
      createdBy: _b,
      createdAt: _c,
      updatedAt: _u,
      ...rest
    }: Tour) => ({ tour: names.get(id), ...rest });
    const anonymous = (calendar: string) =>
      events(calendar)
        .map((lines) =>
          lines
            .filter((line) => !line.startsWith("DTSTAMP:") && !line.startsWith("LAST-MODIFIED:"))
            .map((line) =>
              line.replace(/^UID:(.+)@tangerine$/, (_m, id: string) => `UID:${names.get(id)}`),
            ),
        )
        .sort((x, y) => (x[1] ?? "").localeCompare(y[1] ?? ""));
    observe("tour-calendar", {
      tours: [view(annotated), view(moved), view(completed), view(cancelled), view(c)],
      calendars: { plain: anonymous(plainHttp.calendar), withPhone: anonymous(withPhone.calendar) },
      rejections: {
        takenHttp,
        takenMcp,
        emptyHttp,
        emptyMcp,
        moveAndCancel,
        unknownGuideHttp,
        unknownGuideMcp,
        afterCompleted,
        duplicateHttp,
        duplicateMcp,
        rotateMissingHttp,
        rotateMissingMcp,
      },
      revoked: [revokedHttp, revokedAgainMcp, revokedMcp],
      foreignHttp,
      foreignMcp,
    });
  },
};
