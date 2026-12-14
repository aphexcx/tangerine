import { logs } from "@opentelemetry/api";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  type ReadableLogRecord,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/client.js";
import { workOrders } from "../../src/db/schema.js";
import { configureUsage, resetUsage } from "../../src/telemetry/usage.js";
import { enqueueWebhookEvent } from "../../src/webhooks/enqueue.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());

const exporter = new InMemoryLogRecordExporter();
const provider = new LoggerProvider({
  processors: [new SimpleLogRecordProcessor({ exporter })],
});

beforeAll(() => {
  if (!logs.setGlobalLoggerProvider(provider)) {
    throw new Error("a global logger provider is already registered");
  }
});

beforeEach(async () => {
  await truncateAll(db);
  exporter.reset();
  resetUsage();
  configureUsage({ salt: null, enabled: true, logger: null });
});

afterEach(() => {
  exporter.reset();
});

async function emitted(): Promise<ReadableLogRecord[]> {
  await provider.forceFlush();
  return exporter.getFinishedLogRecords();
}

const workOrderPayload = (title: string) => ({
  workOrder: {
    id: "wo_1",
    priority: "routine",
    category: "plumbing",
    title,
  },
});

describe("a usage fact derived from a durable event", () => {
  it("is emitted once, after the transaction that wrote the event commits", async () => {
    const seeded = await seedOrg(db);
    let insideTransaction = -1;
    await db.transaction(async (tx) => {
      await enqueueWebhookEvent(
        tx,
        seeded.orgId,
        "work_order.created",
        workOrderPayload("Fix tap"),
        {
          origin: "agent",
          channel: "voice",
        },
      );
      insideTransaction = (await emitted()).length;
    });
    expect(insideTransaction).toBe(0);
    const records = await emitted();
    expect(records).toHaveLength(1);
    expect(records[0]?.eventName).toBe("tangerine.work_order.created");
    expect(records[0]?.attributes).toMatchObject({
      priority: "routine",
      category: "plumbing",
      created_by: "agent",
      channel: "voice",
    });
  });

  it("is dropped entirely when the transaction rolls back", async () => {
    const seeded = await seedOrg(db);
    await db
      .transaction(async (tx) => {
        await enqueueWebhookEvent(
          tx,
          seeded.orgId,
          "work_order.created",
          workOrderPayload("Fix tap"),
          { origin: "agent" },
        );
        throw new Error("the write after the event failed");
      })
      .catch(() => undefined);
    expect(await emitted()).toEqual([]);
  });

  it("records who filed a work order, from the payload's producer", async () => {
    const seeded = await seedOrg(db);
    await db.transaction(async (tx) => {
      await enqueueWebhookEvent(tx, seeded.orgId, "work_order.created", workOrderPayload("A"), {
        origin: "triage",
        channel: "sms",
      });
    });
    const records = await emitted();
    expect(records[0]?.attributes).toMatchObject({ created_by: "triage", channel: "sms" });
  });

  it("records the agent as the filer when the producer names no origin", async () => {
    const seeded = await seedOrg(db);
    await db.transaction(async (tx) => {
      await enqueueWebhookEvent(tx, seeded.orgId, "work_order.created", workOrderPayload("C"));
    });
    const records = await emitted();
    expect(records[0]?.attributes).toMatchObject({ created_by: "agent" });
  });

  it("emits outside a transaction too, so a direct write does not lose its fact", async () => {
    const seeded = await seedOrg(db);
    await enqueueWebhookEvent(db as Db, seeded.orgId, "work_order.created", workOrderPayload("B"), {
      origin: "api",
    });
    const records = await emitted();
    expect(records).toHaveLength(1);
    expect(records[0]?.attributes).toMatchObject({ created_by: "api" });
    expect(records[0]?.attributes.channel).toBeUndefined();
    expect(await db.select().from(workOrders)).toEqual([]);
  });
});
