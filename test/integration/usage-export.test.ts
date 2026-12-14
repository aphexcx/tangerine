import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import pino from "pino";
import type { Twilio } from "twilio";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import { loadConfig } from "../../src/config.js";
import { type CallStatus, calls, callTurns } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { parseCursor } from "../../src/http/pagination.js";
import { createMetrics } from "../../src/metrics.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const TOKEN = "internal-token-0123456789";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function buildDeps(): Deps {
  return {
    config: loadConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: "https://tangerine.example.test",
      TANGERINE_DB_PATH: TEST_DATABASE_PATH,
      ANTHROPIC_API_KEY: "test",
      TWILIO_ACCOUNT_SID: "ACtest",
      TWILIO_AUTH_TOKEN: "test",
      INTERNAL_API_TOKEN: TOKEN,
    }),
    log: pino({ level: "silent" }),
    db,
    metrics: createMetrics(),
    telemetry: null,
    anthropic: {} as unknown as Anthropic,
    twilio: {} as unknown as Twilio,
    callStore: new CallStore(db),
    voiceAgentFactory: {
      create: () => {
        throw new Error("voice agent is not used by the usage export");
      },
    },
    triage: { run: vi.fn() },
    pmsRegistry: new Map(),
  };
}

const app = createApp(buildDeps());

async function usage(query = "", token: string | null = TOKEN) {
  const headers: Record<string, string> = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const response = await app.request(`/internal/usage${query}`, { headers });
  const text = await response.text();
  return {
    status: response.status,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

type Channel = "voice" | "sms" | "web_chat";

async function insertCall(
  orgId: string,
  propertyId: string,
  row: {
    channel: Channel;
    updatedAt: Date;
    endedAt?: Date | null;
    durationSeconds?: number | null;
    status?: CallStatus;
    turns?: number;
  },
) {
  const [call] = await db
    .insert(calls)
    .values({
      orgId,
      propertyId,
      provider: row.channel === "voice" ? "retell" : row.channel === "sms" ? "telnyx" : "web",
      providerCallId: `usage-${randomUUID()}`,
      channel: row.channel,
      fromNumber: row.channel === "web_chat" ? null : "+15551234567",
      toNumber: row.channel === "web_chat" ? null : "+15550001000",
      status: row.status ?? "completed",
      endedAt: row.endedAt === undefined ? row.updatedAt : row.endedAt,
      durationSeconds: row.durationSeconds ?? null,
      updatedAt: row.updatedAt,
    })
    .returning();
  if (!call) throw new Error("insert returned no row");
  for (let i = 0; i < (row.turns ?? 0); i++) {
    await db.insert(callTurns).values({
      callId: call.id,
      seq: i + 1,
      role: i % 2 === 0 ? "caller" : "agent",
      content: "synthetic turn",
    });
  }
  return call;
}

const rowsOf = (json: Record<string, unknown>) =>
  json.calls as {
    callId: string;
    channel: Channel;
    endedAt: string | null;
    durationSeconds: number | null;
    messageCount: number | null;
    updatedAt: string;
  }[];

describe("GET /internal/usage", () => {
  it("exports the provider duration after a transfer, including after a returned observation", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const at = new Date("2026-11-04T18:00:00.000Z");
    const call = await insertCall(orgId, propertyId, {
      channel: "voice",
      updatedAt: at,
      status: "in_progress",
    });
    await db
      .update(calls)
      .set({
        handoffReason: "routing_transfer",
        handoffData: { departmentId: "leasing", outcome: "returned" },
      })
      .where(eq(calls.id, call.id));
    const store = new CallStore(db);
    await store.finalizeRetellCall(call.id, {
      status: "completed",
      endedAt: at,
      durationSeconds: 10,
      turns: [],
      transferred: true,
    });
    expect(rowsOf((await usage()).json)).toContainEqual(
      expect.objectContaining({ callId: call.id, durationSeconds: 10 }),
    );
    expect((await store.findById(call.id))?.handoffData).toMatchObject({
      outcome: "transferred",
      transferredAt: at.toISOString(),
    });
  });
  it("exports only ended and measurable calls across all stored call statuses", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const updatedAt = new Date("2026-11-04T18:00:00.000Z");
    const statuses: CallStatus[] = ["completed", "failed", "busy", "no_answer", "canceled"];
    const terminal = await Promise.all(
      statuses.map((status) =>
        insertCall(orgId, propertyId, { channel: "voice", updatedAt, durationSeconds: 1, status }),
      ),
    );
    const open = await insertCall(orgId, propertyId, {
      channel: "voice",
      updatedAt,
      durationSeconds: 1,
      status: "in_progress",
    });
    const noEnd = await insertCall(orgId, propertyId, {
      channel: "voice",
      updatedAt,
      durationSeconds: 1,
      endedAt: null,
    });
    const noDuration = await insertCall(orgId, propertyId, {
      channel: "voice",
      updatedAt,
      durationSeconds: null,
    });
    const result = await usage();
    expect(result.status).toBe(200);
    const ids = rowsOf(result.json).map((row) => row.callId);
    expect(ids.sort()).toEqual(terminal.map((row) => row.id).sort());
    expect(ids).not.toContain(open.id);
    expect(ids).not.toContain(noEnd.id);
    expect(ids).not.toContain(noDuration.id);
  });

  it("exports voice, SMS and web chat conversations with the channel's measure and no PII", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const t0 = new Date("2026-11-04T18:00:00.000Z");
    const voice = await insertCall(orgId, propertyId, {
      channel: "voice",
      updatedAt: t0,
      endedAt: new Date("2026-11-04T18:03:10.000Z"),
      durationSeconds: 188,
    });
    await insertCall(orgId, propertyId, {
      channel: "voice",
      updatedAt: new Date(t0.getTime() + MINUTE),
      durationSeconds: null,
    });
    await insertCall(orgId, propertyId, {
      channel: "voice",
      updatedAt: new Date(t0.getTime() + 2 * MINUTE),
      durationSeconds: 10,
      status: "in_progress",
    });
    const sms = await insertCall(orgId, propertyId, {
      channel: "sms",
      updatedAt: new Date(t0.getTime() + 3 * MINUTE),
      durationSeconds: null,
      turns: 5,
    });
    const chat = await insertCall(orgId, propertyId, {
      channel: "web_chat",
      updatedAt: new Date(t0.getTime() + 4 * MINUTE),
      durationSeconds: 30,
      turns: 2,
    });

    const { status, json } = await usage();
    expect(status).toBe(200);
    expect(json.nextCursor).toBeNull();
    expect(rowsOf(json)).toEqual([
      {
        callId: voice.id,
        channel: "voice",
        endedAt: "2026-11-04T18:03:10.000Z",
        durationSeconds: 188,
        messageCount: null,
        updatedAt: "2026-11-04T18:00:00.000Z",
      },
      {
        callId: sms.id,
        channel: "sms",
        endedAt: "2026-11-04T18:03:00.000Z",
        durationSeconds: null,
        messageCount: 5,
        updatedAt: "2026-11-04T18:03:00.000Z",
      },
      {
        callId: chat.id,
        channel: "web_chat",
        endedAt: "2026-11-04T18:04:00.000Z",
        durationSeconds: 30,
        messageCount: 2,
        updatedAt: "2026-11-04T18:04:00.000Z",
      },
    ]);
    for (const row of rowsOf(json)) {
      expect(Object.keys(row).sort()).toEqual([
        "callId",
        "channel",
        "durationSeconds",
        "endedAt",
        "messageCount",
        "updatedAt",
      ]);
    }
  });

  it("pages strictly forward and repairs a late close from the hour behind the cursor", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const t0 = new Date("2026-11-04T18:00:00.000Z");
    const first = await insertCall(orgId, propertyId, {
      channel: "voice",
      updatedAt: t0,
      durationSeconds: 60,
    });
    const second = await insertCall(orgId, propertyId, {
      channel: "sms",
      updatedAt: new Date(t0.getTime() + 10 * MINUTE),
      durationSeconds: null,
      turns: 2,
    });
    const third = await insertCall(orgId, propertyId, {
      channel: "web_chat",
      updatedAt: new Date(t0.getTime() + 20 * MINUTE),
      durationSeconds: 30,
      turns: 2,
    });
    const fourth = await insertCall(orgId, propertyId, {
      channel: "voice",
      updatedAt: new Date(t0.getTime() + 30 * MINUTE),
      durationSeconds: 60,
    });
    const older = await insertCall(orgId, propertyId, {
      channel: "voice",
      updatedAt: new Date(t0.getTime() - 2 * HOUR),
      durationSeconds: 60,
    });

    const page1 = await usage("?limit=2");
    expect(rowsOf(page1.json).map((row) => row.callId)).toEqual([older.id, first.id]);
    const cursor = page1.json.nextCursor as string;
    expect(cursor).toEqual(expect.any(String));

    const late = await insertCall(orgId, propertyId, {
      channel: "voice",
      updatedAt: new Date(t0.getTime() - 5 * MINUTE),
      endedAt: new Date(t0.getTime() - 30 * MINUTE),
      durationSeconds: 45,
    });

    const page2 = await usage(`?limit=2&cursor=${encodeURIComponent(cursor)}`);
    const ids = rowsOf(page2.json).map((row) => row.callId);
    expect(ids).toContain(late.id);
    expect(ids).toContain(first.id);
    expect(ids).toContain(second.id);
    expect(ids).toContain(third.id);
    expect(ids).not.toContain(fourth.id);
    expect(ids).not.toContain(older.id);
    expect(rowsOf(page2.json).map((row) => row.updatedAt)).toEqual(
      [...rowsOf(page2.json).map((row) => row.updatedAt)].sort(),
    );
    const before = parseCursor(cursor);
    const after = parseCursor(page2.json.nextCursor as string);
    if (!before || !after) throw new Error("cursor did not decode");
    expect(
      after.createdAt.getTime() > before.createdAt.getTime() ||
        (after.createdAt.getTime() === before.createdAt.getTime() && after.id > before.id),
    ).toBe(true);
  });

  it("pages the whole repair window without changing legacy repair responses", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const start = new Date("2026-11-04T18:00:00.000Z").getTime();
    const anchor = await insertCall(orgId, propertyId, {
      channel: "web_chat",
      updatedAt: new Date(start + 40 * MINUTE),
    });
    const cursor = Buffer.from(`${anchor.updatedAt.toISOString()}|${anchor.id}`).toString(
      "base64url",
    );
    const late = await insertCall(orgId, propertyId, {
      channel: "web_chat",
      updatedAt: new Date(start),
    });
    await db.insert(calls).values(
      Array.from({ length: 501 }, (_, index) => ({
        orgId,
        propertyId,
        provider: "web" as const,
        providerCallId: `repair-${index}`,
        channel: "web_chat" as const,
        status: "completed" as const,
        endedAt: new Date(start + (index + 1) * 1000),
        updatedAt: new Date(start + (index + 1) * 1000),
      })),
    );

    const legacy = await usage(`?cursor=${cursor}&limit=500`);
    expect(rowsOf(legacy.json)).toHaveLength(500);
    expect(rowsOf(legacy.json).map((row) => row.callId)).not.toContain(late.id);
    expect(legacy.json).not.toHaveProperty("repairNextCursor");

    const first = await usage(`?cursor=${cursor}&limit=500&repairAfter=`);
    expect(first.status).toBe(200);
    expect(rowsOf(first.json)).toHaveLength(500);
    expect(rowsOf(first.json)[0]?.callId).toBe(late.id);
    const next = first.json.repairNextCursor;
    expect(next).toEqual(expect.any(String));
    const second = await usage(`?cursor=${cursor}&limit=500&repairAfter=${next}`);
    expect(second.status).toBe(200);
    expect(second.json.repairNextCursor).toBeNull();
    const ids = [...rowsOf(first.json), ...rowsOf(second.json)].map((row) => row.callId);
    expect(ids).toHaveLength(503);
    expect(new Set(ids).size).toBe(503);
    expect(ids).toContain(anchor.id);
  });

  it("rejects malformed repair cursors", async () => {
    const result = await usage("?repairAfter=not-a-cursor");
    expect(result.status).toBe(400);
    expect((await usage("?repairAfter=")).status).toBe(400);
  });

  it("continues repair by ended time and id even when update time orders rows differently", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const start = new Date("2026-11-04T18:00:00.000Z").getTime();
    const anchor = await insertCall(orgId, propertyId, {
      channel: "web_chat",
      updatedAt: new Date(start + 10 * MINUTE),
      endedAt: new Date(start + 10 * MINUTE),
    });
    const early = await insertCall(orgId, propertyId, {
      channel: "web_chat",
      updatedAt: new Date(start + 3 * MINUTE),
      endedAt: new Date(start),
    });
    const tied = await Promise.all(
      [1, 2].map((minute) =>
        insertCall(orgId, propertyId, {
          channel: "web_chat",
          updatedAt: new Date(start + minute * MINUTE),
          endedAt: new Date(start + MINUTE),
        }),
      ),
    );
    const forward = await insertCall(orgId, propertyId, {
      channel: "web_chat",
      updatedAt: new Date(start + 11 * MINUTE),
    });
    const cursor = Buffer.from(`${anchor.updatedAt.toISOString()}|${anchor.id}`).toString(
      "base64url",
    );
    const first = await usage(`?cursor=${cursor}&limit=2&repairAfter=`);
    const second = await usage(
      `?cursor=${cursor}&limit=2&repairAfter=${first.json.repairNextCursor}`,
    );
    expect(first.json.repairNextCursor).toEqual(expect.any(String));
    expect(second.json.repairNextCursor).toBeNull();
    expect(rowsOf(first.json).at(-1)?.callId).toBe(forward.id);
    expect(rowsOf(second.json).at(-1)?.callId).toBe(forward.id);
    const ids = [...rowsOf(first.json), ...rowsOf(second.json)].map((row) => row.callId);
    expect(ids).toHaveLength(6);
    expect(new Set(ids)).toEqual(
      new Set([anchor.id, early.id, forward.id, ...tied.map((row) => row.id)]),
    );
  });

  it("walks a dense backlog to exhaustion with strictly increasing cursors", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const t0 = new Date("2026-11-04T18:00:00.000Z").getTime();
    const total = 300;
    await db.insert(calls).values(
      Array.from({ length: total }, (_, index) => ({
        orgId,
        propertyId,
        provider: "web" as const,
        providerCallId: `dense-${index}`,
        channel: "web_chat" as const,
        fromNumber: null,
        toNumber: null,
        status: "completed" as const,
        endedAt: new Date(t0 + index * 1000),
        durationSeconds: null,
        updatedAt: new Date(t0 + index * 1000),
      })),
    );

    const seen = new Set<string>();
    const cursors: { createdAt: Date; id: string }[] = [];
    let cursor: string | null = null;
    let pages = 0;
    let exhausted = false;
    while (pages < 20) {
      pages += 1;
      const query = `?limit=100${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
      const response = await usage(query);
      expect(response.status).toBe(200);
      for (const row of rowsOf(response.json)) seen.add(row.callId);
      const next = response.json.nextCursor as string | null;
      if (next === null) {
        exhausted = true;
        break;
      }
      const decoded = parseCursor(next);
      if (!decoded) throw new Error("cursor did not decode");
      const previous = cursors.at(-1);
      if (previous) {
        expect(
          decoded.createdAt.getTime() > previous.createdAt.getTime() ||
            (decoded.createdAt.getTime() === previous.createdAt.getTime() &&
              decoded.id > previous.id),
        ).toBe(true);
      }
      cursors.push(decoded);
      cursor = next;
    }

    expect(exhausted).toBe(true);
    expect(pages).toBeLessThanOrEqual(5);
    expect(seen.size).toBe(total);
  });

  it("breaks an update-time tie on the call id, so a page boundary inside the tie loses no row", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const updatedAt = new Date("2026-11-04T18:00:00.000Z");
    const inserted = await Promise.all(
      [0, 1, 2].map(() => insertCall(orgId, propertyId, { channel: "web_chat", updatedAt })),
    );
    const first = await usage("?limit=2");
    const next = first.json.nextCursor as string;
    const second = await usage(`?limit=2&cursor=${encodeURIComponent(next)}`);
    const ids = [...rowsOf(first.json), ...rowsOf(second.json)].map((row) => row.callId);
    expect(new Set(ids)).toEqual(new Set(inserted.map((call) => call.id)));
  });

  it("caps the page at 500 rows and refuses a malformed limit", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const t0 = new Date("2026-11-04T18:00:00.000Z").getTime();
    await db.insert(calls).values(
      Array.from({ length: 501 }, (_, index) => ({
        orgId,
        propertyId,
        provider: "web" as const,
        providerCallId: `bulk-${index}`,
        channel: "web_chat" as const,
        fromNumber: null,
        toNumber: null,
        status: "completed" as const,
        endedAt: new Date(t0 + index * 1000),
        durationSeconds: null,
        updatedAt: new Date(t0 + index * 1000),
      })),
    );

    const capped = await usage("?limit=1000");
    expect(capped.status).toBe(200);
    expect(rowsOf(capped.json)).toHaveLength(500);
    expect(capped.json.nextCursor).toEqual(expect.any(String));

    for (const limit of ["0", "-1", "abc", "1.5"]) {
      const bad = await usage(`?limit=${limit}`);
      expect(bad.status).toBe(400);
      expect(bad.json).toEqual({ error: { code: "bad_request", message: "invalid limit" } });
    }
  });

  it("rejects a malformed cursor with 400", async () => {
    for (const cursor of [
      "not-a-cursor",
      "bm90LWEtY3Vyc29y",
      Buffer.from("x|y").toString("base64url"),
    ]) {
      const { status, json } = await usage(`?cursor=${encodeURIComponent(cursor)}`);
      expect(status).toBe(400);
      expect(json).toEqual({ error: { code: "bad_request", message: "invalid cursor" } });
    }
  });

  it("requires the internal token", async () => {
    expect((await usage("", null)).status).toBe(401);
    expect((await usage("", "wrong-token")).status).toBe(401);
  });
});
