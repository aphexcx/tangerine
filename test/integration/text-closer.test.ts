import { and, eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import { startTextCloser } from "../../src/channels/closer.js";
import { createTextChannelAdapters } from "../../src/channels/index.js";
import { loadConfig } from "../../src/config.js";
import { calls, events } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const callStore = new CallStore(db);
const log = pino({ level: "silent" });

describe("the text conversation closer", () => {
  it("closes conversations left open after both text channels were switched off", async () => {
    const config = loadConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: "https://tangerine.example.test",
      TANGERINE_DB_PATH: TEST_DATABASE_PATH,
      ANTHROPIC_API_KEY: "test",
      TWILIO_ACCOUNT_SID: "ACtest",
      TWILIO_AUTH_TOKEN: "test",
      WEB_CHAT_ENABLED: "false",
      SMS_ENABLED: "false",
      SMS_PROVIDER: "telnyx",
      TELNYX_API_KEY: "test",
      TELNYX_PUBLIC_KEY: "test",
    });
    expect(createTextChannelAdapters({ config } as Deps)).toEqual([]);

    const { orgId, propertyId } = await seedOrg(db);
    const sms = await callStore.createTextCall({
      orgId,
      propertyId,
      provider: "telnyx",
      providerCallId: "sms-left-open",
      channel: "sms",
      fromNumber: "+15550100001",
      toNumber: "+15550100002",
    });
    const web = await callStore.createTextCall({
      orgId,
      propertyId,
      provider: "web",
      providerCallId: "web-left-open",
      channel: "web_chat",
      fromNumber: null,
      toNumber: null,
    });
    await db
      .update(calls)
      .set({ lastActivityAt: new Date(Date.now() - 2 * 24 * 60 * 60_000) })
      .where(eq(calls.orgId, orgId));

    const controller = new AbortController();
    const closer = startTextCloser({ db, log }, { pollMs: 10, signal: controller.signal });
    try {
      await expect
        .poll(async () =>
          Object.fromEntries(
            (
              await db
                .select({ id: calls.id, status: calls.status })
                .from(calls)
                .where(eq(calls.orgId, orgId))
            ).map((row) => [row.id, row.status]),
          ),
        )
        .toEqual({ [sms.id]: "completed", [web.id]: "completed" });
    } finally {
      controller.abort();
      await closer;
    }
    const completions = await db
      .select({ type: events.type, data: events.data })
      .from(events)
      .where(and(eq(events.orgId, orgId), eq(events.type, "conversation.completed")));
    expect(
      completions
        .map((row) => (row.data as { conversation: { id: string } }).conversation.id)
        .sort(),
    ).toEqual([sms.id, web.id].sort());
  });
});
