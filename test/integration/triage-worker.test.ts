import { logs } from "@opentelemetry/api";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CallStore, TRIAGE_LEASE_MS, TRIAGE_LEASE_RENEW_MS } from "../../src/calls/store.js";
import {
  type Call,
  calls,
  residents,
  triages,
  units,
  webhookDeliveries,
  webhookEndpoints,
  workOrderNotes,
  workOrders,
} from "../../src/db/schema.js";
import { resolveLineRevision } from "../../src/lines/config.js";
import { createMetrics } from "../../src/metrics.js";
import { configureUsage, resetUsage } from "../../src/telemetry/usage.js";
import { TriageError } from "../../src/triage/runner.js";
import type { TriageInput, TriageResult, TriageRunner } from "../../src/triage/types.js";
import {
  DEFAULT_MAX_ATTEMPTS,
  processTriageForCall,
  startTriageWorker,
  triageBackoffMs,
} from "../../src/triage/worker.js";
import { enqueueWebhookEvent } from "../../src/webhooks/enqueue.js";
import { installOtelMetrics, type OtelMetrics } from "../fakes/otel-metrics.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
let otel: OtelMetrics;
beforeEach(async () => {
  await truncateAll(db);
  otel = installOtelMetrics();
});

const log = pino({ level: "silent" });
const callStore = new CallStore(db);

function captureLogs() {
  const entries: Array<Record<string, unknown>> = [];
  const logger = pino({}, { write: (line) => entries.push(JSON.parse(line)) });
  return { logger, entries };
}

function fakeRunner(impl: (input: TriageInput) => Promise<TriageResult>) {
  const run = vi.fn(impl);
  const triage: TriageRunner = { run };
  return { triage, run };
}

const result = (overrides: Partial<TriageResult> = {}): TriageResult => ({
  category: "plumbing",
  urgency: "urgent",
  responsibility: "landlord",
  summary: "No hot water since last night.",
  recommendedAction: "Dispatch a plumber to inspect the water heater.",
  requiresVendor: true,
  vendorTrade: "plumber",
  citations: [{ documentId: "d1", chunkId: "c1", quote: "Water heater is the landlord's." }],
  confidence: 0.875,
  workOrderTitle: "Inspect water heater",
  model: "claude-test",
  raw: { category: "plumbing" },
  ...overrides,
});

function deps(triage: TriageRunner) {
  return { db, callStore, triage, log, metrics: createMetrics(otel.meter) };
}

async function seedClaimedCall(
  turns: Array<{ role: "caller" | "agent" | "tool"; content: string; toolName?: string }>,
  opts: { withResident?: boolean; sid?: string } = {},
): Promise<{
  orgId: string;
  propertyId: string;
  call: Call;
  unitId: string | null;
  residentId: string | null;
}> {
  const { orgId, propertyId } = await seedOrg(db);
  let unitId: string | null = null;
  let residentId: string | null = null;
  if (opts.withResident) {
    const [unit] = await db.insert(units).values({ propertyId, label: "4B" }).returning();
    const [resident] = await db
      .insert(residents)
      .values({ orgId, unitId: unit?.id ?? null, name: "Sam", phone: "+15551234567" })
      .returning();
    unitId = unit?.id ?? null;
    residentId = resident?.id ?? null;
  }
  const sid = opts.sid ?? "CA100";
  const created = await callStore.createInbound({
    orgId,
    propertyId,
    twilioCallSid: sid,
    fromNumber: "+15551234567",
    toNumber: "+15550001000",
  });
  for (const t of turns) {
    await callStore.appendTurn(created.id, {
      role: t.role,
      content: t.content,
      toolName: t.toolName ?? null,
    });
  }
  await callStore.close(sid, "completed", 60);
  const call = await db.transaction((tx) => callStore.claimForTriage(tx));
  if (!call) throw new Error("claim failed");
  expect(call.triageStatus).toBe("running");
  expect(call.triageAttempts).toBe(1);
  return { orgId, propertyId, call, unitId, residentId };
}

const loadCall = async (id: string) => {
  const row = await db.query.calls.findFirst({ where: eq(calls.id, id) });
  if (!row) throw new Error("call vanished");
  return row;
};

describe("triageBackoffMs", () => {
  it("doubles from 30s and caps at one hour", () => {
    expect(triageBackoffMs(1)).toBe(30_000);
    expect(triageBackoffMs(2)).toBe(60_000);
    expect(triageBackoffMs(3)).toBe(120_000);
    expect(triageBackoffMs(8)).toBe(3_600_000);
    expect(triageBackoffMs(50)).toBe(3_600_000);
    expect(triageBackoffMs(0)).toBe(30_000);
  });
});

describe("processTriageForCall", () => {
  it.each([
    {
      name: "configured repair disabled",
      configured: true,
      enabled: false,
      emergency: false,
      creates: false,
    },
    {
      name: "configured repair enabled",
      configured: true,
      enabled: true,
      emergency: false,
      creates: true,
    },
    {
      name: "emergency handoff with repair disabled",
      configured: true,
      enabled: false,
      emergency: true,
      creates: true,
    },
    {
      name: "legacy no-line call",
      configured: false,
      enabled: false,
      emergency: false,
      creates: true,
    },
  ])(
    "respects work order policy for $name",
    async ({ configured, enabled, emergency, creates }) => {
      const { call, orgId, propertyId } = await seedClaimedCall([
        { role: "caller", content: "The sink is leaking." },
      ]);
      const revision = resolveLineRevision(undefined, propertyId);
      const workflows = revision.workflows.map((workflow) =>
        workflow.kind === "builtin" && workflow.builtinId === "report_repair"
          ? { ...workflow, enabled }
          : workflow,
      );
      await db
        .update(calls)
        .set({
          sessionConfigSnapshot: configured
            ? JSON.stringify({ kind: "configured", revision: { ...revision, workflows } })
            : null,
          handoffReason: emergency ? "emergency" : null,
        })
        .where(eq(calls.id, call.id));
      await db.insert(webhookEndpoints).values({
        orgId,
        url: "https://example.test/hook",
        secret: "s",
        events: ["call.triaged", "work_order.created"],
      });
      const { triage } = fakeRunner(async () => result());

      expect(await processTriageForCall(deps(triage), call.id)).toBe("completed");
      expect(await db.select().from(triages)).toHaveLength(1);
      expect(await db.select().from(workOrders)).toHaveLength(creates ? 1 : 0);
      const deliveries = await db.select().from(webhookDeliveries);
      expect(deliveries).toHaveLength(creates ? 2 : 1);
      expect((await loadCall(call.id)).triageStatus).toBe("completed");
    },
  );

  it("creates a work order when the stored snapshot is unreadable", async () => {
    const { call } = await seedClaimedCall([{ role: "caller", content: "The sink is leaking." }]);
    await db.update(calls).set({ sessionConfigSnapshot: "invalid" }).where(eq(calls.id, call.id));
    const { triage } = fakeRunner(async () => result());

    expect(await processTriageForCall(deps(triage), call.id)).toBe("completed");
    expect(await db.select().from(triages)).toHaveLength(1);
    expect(await db.select().from(workOrders)).toHaveLength(1);
  });

  it("logs successful skip and failed transitions", async () => {
    const { call } = await seedClaimedCall([]);
    const { triage } = fakeRunner(async () => result());
    const { logger, entries } = captureLogs();
    expect(await processTriageForCall({ ...deps(triage), log: logger }, call.id)).toBe("skipped");
    expect(entries.filter((entry) => entry.machine === "triage")).toEqual([
      expect.objectContaining({
        id: call.id,
        from: "running",
        event: "skip",
        to: "skipped",
        actor: "triage-worker",
      }),
    ]);
  });

  it("logs a committed failure transition", async () => {
    const { call } = await seedClaimedCall([{ role: "caller", content: "Sink is leaking." }]);
    const { triage } = fakeRunner(async () => {
      throw new Error("model failed");
    });
    const { logger, entries } = captureLogs();
    expect(await processTriageForCall({ ...deps(triage), log: logger }, call.id)).toBe("failed");
    expect(entries.filter((entry) => entry.machine === "triage")).toEqual([
      expect.objectContaining({
        id: call.id,
        from: "running",
        event: "fail",
        to: "failed",
        actor: "triage-worker",
      }),
    ]);
  });

  it("completes: triage row, work order, both webhook events, call finished", async () => {
    const { orgId, propertyId, call, unitId, residentId } = await seedClaimedCall(
      [
        { role: "agent", content: "Maple Court maintenance, how can I help?" },
        { role: "caller", content: "There is no hot water since last night." },
        { role: "tool", content: "2 chunks", toolName: "search_documents" },
      ],
      { withResident: true },
    );
    await db.insert(webhookEndpoints).values({
      orgId,
      url: "https://example.test/hook",
      secret: "s",
      events: ["call.triaged", "work_order.created"],
    });
    await db.insert(webhookEndpoints).values({
      orgId,
      url: "https://example.test/other",
      secret: "s",
      events: ["call.completed"],
    });
    const { triage, run } = fakeRunner(async () => result());
    const d = deps(triage);

    expect(await processTriageForCall(d, call.id)).toBe("completed");

    expect(run).toHaveBeenCalledTimes(1);
    const input = run.mock.calls[0]?.[0];
    expect(input?.orgId).toBe(orgId);
    expect(input?.propertyId).toBe(propertyId);
    expect(input?.text).toBe(
      [
        "Agent: Maple Court maintenance, how can I help?",
        "Caller: There is no hot water since last night.",
        "Agent used search_documents: 2 chunks",
      ].join("\n"),
    );
    expect(input?.context).toEqual({
      propertyName: "Maple Court",
      propertyNotes: expect.stringContaining("Office hours"),
      residentName: "Sam",
      unitLabel: "4B",
      receivedAt: call.startedAt,
      timezone: "America/New_York",
    });

    const [triageRow] = await db.select().from(triages).where(eq(triages.callId, call.id));
    expect(triageRow).toMatchObject({
      orgId,
      propertyId,
      category: "plumbing",
      urgency: "urgent",
      responsibility: "landlord",
      summary: "No hot water since last night.",
      requiresVendor: true,
      vendorTrade: "plumber",
      citations: [{ documentId: "d1", chunkId: "c1", quote: "Water heater is the landlord's." }],
      confidence: 0.88,
      model: "claude-test",
      raw: { category: "plumbing" },
    });

    const [wo] = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(wo).toMatchObject({
      orgId,
      propertyId,
      unitId,
      residentId,
      triageId: triageRow?.id,
      status: "open",
      priority: "urgent",
      category: "plumbing",
      title: "Inspect water heater",
      description:
        "No hot water since last night.\n\nRecommended: Dispatch a plumber to inspect the water heater.",
    });

    const deliveries = await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.orgId, orgId));
    expect(deliveries.map((x) => x.eventType).sort()).toEqual([
      "call.triaged",
      "work_order.created",
    ]);
    const triaged = deliveries.find((x) => x.eventType === "call.triaged");
    expect(triaged?.payload).toMatchObject({
      call: { id: call.id, twilioCallSid: "CA100", propertyId, residentId, unitId },
      triage: { id: triageRow?.id, urgency: "urgent", confidence: 0.88 },
      workOrder: { id: wo?.id, title: "Inspect water heater" },
    });
    const created = deliveries.find((x) => x.eventType === "work_order.created");
    expect(created?.payload).toEqual({ workOrder: expect.objectContaining({ id: wo?.id }) });

    const after = await loadCall(call.id);
    expect(after.triageStatus).toBe("completed");
    expect(after.summary).toBe("No hot water since last night.");
    expect(after.triageError).toBeNull();

    expect(await otel.points("tangerine.triages")).toEqual([
      { attributes: { outcome: "completed", urgency: "urgent" }, value: 1 },
    ]);
  });

  it("informational: triage row but no work order and no work_order.created event", async () => {
    const { orgId, call } = await seedClaimedCall([
      { role: "caller", content: "When is rent due?" },
    ]);
    await db.insert(webhookEndpoints).values({
      orgId,
      url: "https://example.test/hook",
      secret: "s",
      events: ["call.triaged", "work_order.created"],
    });
    const { triage } = fakeRunner(async () =>
      result({
        urgency: "informational",
        category: "billing",
        requiresVendor: false,
        vendorTrade: null,
      }),
    );

    expect(await processTriageForCall(deps(triage), call.id)).toBe("completed");

    expect(await db.select().from(triages).where(eq(triages.callId, call.id))).toHaveLength(1);
    expect(await db.select().from(workOrders).where(eq(workOrders.callId, call.id))).toHaveLength(
      0,
    );
    const deliveries = await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.orgId, orgId));
    expect(deliveries.map((x) => x.eventType)).toEqual(["call.triaged"]);
    expect(deliveries[0]?.payload).toMatchObject({ workOrder: null });
    expect((await loadCall(call.id)).triageStatus).toBe("completed");
  });

  it("skips a call without caller speech and never calls the runner", async () => {
    const { call } = await seedClaimedCall([
      { role: "agent", content: "Hello? Is anyone there?" },
      { role: "caller", content: "[DTMF 1]" },
    ]);
    const { triage, run } = fakeRunner(async () => result());

    expect(await processTriageForCall(deps(triage), call.id)).toBe("skipped");

    expect(run).not.toHaveBeenCalled();
    const after = await loadCall(call.id);
    expect(after.triageStatus).toBe("skipped");
    expect(after.summary).toBe("No caller speech");
    expect(await db.select().from(triages).where(eq(triages.callId, call.id))).toHaveLength(0);
  });

  it("retryable failure: failed with a future retryAt, attempts counted, nothing persisted", async () => {
    const { call } = await seedClaimedCall([{ role: "caller", content: "Sink is leaking." }]);
    const { triage } = fakeRunner(async () => {
      throw new TriageError("api", "triage: API error 529: overloaded");
    });
    const before = Date.now();

    expect(await processTriageForCall(deps(triage), call.id)).toBe("failed");

    const after = await loadCall(call.id);
    expect(after.triageStatus).toBe("failed");
    expect(after.triageAttempts).toBe(1);
    expect(after.triageError).toBe("triage: API error 529: overloaded");
    expect(after.triageNextAttemptAt?.getTime()).toBeGreaterThanOrEqual(before + 30_000 - 1000);
    expect(after.triageNextAttemptAt?.getTime()).toBeLessThanOrEqual(Date.now() + 30_000 + 1000);
    expect(await db.select().from(triages).where(eq(triages.callId, call.id))).toHaveLength(0);

    const again = await db.transaction((tx) => callStore.claimForTriage(tx));
    expect(again).toBeNull();
  });

  it("honors a provider retry deadline beyond the normal backoff", async () => {
    const { call } = await seedClaimedCall([{ role: "caller", content: "Sink is leaking." }]);
    const retryAt = Date.now() + 120_000;
    const { triage } = fakeRunner(async () => {
      throw new TriageError("api", "rate limited", { retryAt });
    });
    expect(await processTriageForCall(deps(triage), call.id)).toBe("failed");
    expect((await loadCall(call.id)).triageNextAttemptAt?.getTime()).toBeGreaterThanOrEqual(
      retryAt - 10,
    );
  });

  it("non-TriageError failures are retried too", async () => {
    const { call } = await seedClaimedCall([{ role: "caller", content: "Sink is leaking." }]);
    const { triage } = fakeRunner(async () => {
      throw new Error("ECONNRESET");
    });
    expect(await processTriageForCall(deps(triage), call.id)).toBe("failed");
    const after = await loadCall(call.id);
    expect(after.triageError).toBe("ECONNRESET");
    expect(after.triageNextAttemptAt).not.toBeNull();
  });

  it("attempts exhausted: failed with retryAt null", async () => {
    const { call } = await seedClaimedCall([{ role: "caller", content: "Sink is leaking." }]);
    await db
      .update(calls)
      .set({ triageAttempts: DEFAULT_MAX_ATTEMPTS })
      .where(eq(calls.id, call.id));
    const { triage } = fakeRunner(async () => {
      throw new TriageError("api", "still down");
    });

    expect(await processTriageForCall(deps(triage), call.id)).toBe("failed");

    const after = await loadCall(call.id);
    expect(after.triageStatus).toBe("failed");
    expect(after.triageNextAttemptAt).toBeNull();
    expect(after.triageError).toBe("still down");
  });

  it("reports a completed triage as exactly one usage fact", async () => {
    const exporter = new InMemoryLogRecordExporter();
    const provider = new LoggerProvider({
      processors: [new SimpleLogRecordProcessor({ exporter })],
    });
    expect(logs.setGlobalLoggerProvider(provider)).toBe(true);
    configureUsage({ salt: null, enabled: true, logger: null });
    try {
      const { call } = await seedClaimedCall([{ role: "caller", content: "Sink is leaking." }]);
      const { triage } = fakeRunner(async () => result());
      expect(await processTriageForCall(deps(triage), call.id)).toBe("completed");
      await provider.forceFlush();
      const facts = exporter
        .getFinishedLogRecords()
        .filter((record) => record.eventName === "tangerine.triage.completed");
      expect(facts.map((record) => record.attributes.outcome)).toEqual(["completed"]);
    } finally {
      resetUsage();
      logs.disable();
      await provider.shutdown();
    }
  });

  it("re-claimed exhausted call is written back as failed without running the model", async () => {
    const { call } = await seedClaimedCall([{ role: "caller", content: "Sink is leaking." }]);
    await db
      .update(calls)
      .set({ triageAttempts: DEFAULT_MAX_ATTEMPTS + 1, triageError: "gave up earlier" })
      .where(eq(calls.id, call.id));
    const { triage, run } = fakeRunner(async () => result());

    expect(await processTriageForCall(deps(triage), call.id)).toBe("failed");

    expect(run).not.toHaveBeenCalled();
    const after = await loadCall(call.id);
    expect(after.triageStatus).toBe("failed");
    expect(after.triageNextAttemptAt).toBeNull();
    expect(after.triageError).toBe("gave up earlier");
  });

  it("non-retryable failure (refusal) gives up on the first attempt", async () => {
    const { call } = await seedClaimedCall([{ role: "caller", content: "Sink is leaking." }]);
    const { triage } = fakeRunner(async () => {
      throw new TriageError("refusal", "triage: model refused");
    });
    expect(await processTriageForCall(deps(triage), call.id)).toBe("failed");
    const after = await loadCall(call.id);
    expect(after.triageAttempts).toBe(1);
    expect(after.triageNextAttemptAt).toBeNull();
  });

  it("did-not-submit is retried once, then abandoned", async () => {
    const { call } = await seedClaimedCall([{ role: "caller", content: "Sink is leaking." }]);
    const { triage } = fakeRunner(async () => {
      throw new TriageError("did_not_submit", "triage: model did not submit");
    });
    const d = deps(triage);

    expect(await processTriageForCall(d, call.id)).toBe("failed");
    expect((await loadCall(call.id)).triageNextAttemptAt).not.toBeNull();

    await db
      .update(calls)
      .set({ triageNextAttemptAt: new Date(0) })
      .where(eq(calls.id, call.id));
    const second = await db.transaction((tx) => callStore.claimForTriage(tx));
    expect(second?.triageAttempts).toBe(2);
    expect(await processTriageForCall(d, call.id)).toBe("failed");
    expect((await loadCall(call.id)).triageNextAttemptAt).toBeNull();
  });

  it("a submit_triage malformed again on resubmit is retried once, then abandoned", async () => {
    const { call } = await seedClaimedCall([{ role: "caller", content: "Sink is leaking." }]);
    const { triage } = fakeRunner(async () => {
      throw new TriageError("validation", "triage: invalid submit_triage");
    });
    const d = deps(triage);

    expect(await processTriageForCall(d, call.id)).toBe("failed");
    expect((await loadCall(call.id)).triageNextAttemptAt).not.toBeNull();

    await db
      .update(calls)
      .set({ triageNextAttemptAt: new Date(0) })
      .where(eq(calls.id, call.id));
    const second = await db.transaction((tx) => callStore.claimForTriage(tx));
    expect(second?.triageAttempts).toBe(2);
    expect(await processTriageForCall(d, call.id)).toBe("failed");
    expect((await loadCall(call.id)).triageNextAttemptAt).toBeNull();
  });

  it("stamps a retry on the clock the claim compares against", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 60 * 60_000);
      const { call } = await seedClaimedCall([{ role: "caller", content: "Sink is leaking." }]);
      const failedAt = Date.now();
      expect(
        await callStore.finishTriage(call, {
          status: "failed",
          error: "down",
          retryAfterMs: 1_000,
        }),
      ).toBe(true);
      expect((await loadCall(call.id)).triageNextAttemptAt?.getTime()).toBe(failedAt + 1_000);

      expect(await db.transaction((tx) => callStore.claimForTriage(tx))).toBeNull();
      vi.setSystemTime(failedAt + 1_000);
      expect((await db.transaction((tx) => callStore.claimForTriage(tx)))?.id).toBe(call.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the successor attempt when a delayed worker loads after reclaim", async () => {
    const { call } = await seedClaimedCall([{ role: "caller", content: "Sink is leaking." }]);
    await db
      .update(calls)
      .set({ triageNextAttemptAt: new Date(0) })
      .where(eq(calls.id, call.id));
    const successor = await db.transaction((tx) => callStore.claimForTriage(tx));
    expect(successor?.triageAttempts).toBe(call.triageAttempts + 1);
    const { triage } = fakeRunner(async () => result({ summary: "delayed worker" }));
    expect(await processTriageForCall(deps(triage), call.id)).toBe("completed");
    expect((await loadCall(call.id)).summary).toBe("delayed worker");
    if (!successor) throw new Error("claim failed");
    expect(
      await callStore.finishTriage(successor, { status: "completed", summary: "successor" }),
    ).toBe(false);
  });

  it("renews its lease while a run outlasts it, so no other worker can claim the call", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { call } = await seedClaimedCall([{ role: "caller", content: "Sink is leaking." }]);
      let release: () => void = () => undefined;
      const { triage, run } = fakeRunner(
        () =>
          new Promise<TriageResult>((resolve) => {
            release = () => resolve(result());
          }),
      );
      const running = processTriageForCall(deps(triage), call.id);
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));

      for (let renewal = 0; renewal < 4; renewal++) {
        await db
          .update(calls)
          .set({ triageNextAttemptAt: new Date(Date.now() + 1_000) })
          .where(eq(calls.id, call.id));
        await vi.advanceTimersByTimeAsync(TRIAGE_LEASE_RENEW_MS);
        await vi.waitFor(async () =>
          expect((await loadCall(call.id)).triageNextAttemptAt?.getTime()).toBeGreaterThan(
            Date.now() + TRIAGE_LEASE_MS - 60_000,
          ),
        );
      }
      await db
        .update(calls)
        .set({ triageNextAttemptAt: new Date(0) })
        .where(eq(calls.id, call.id));
      await vi.advanceTimersByTimeAsync(TRIAGE_LEASE_RENEW_MS);
      await vi.waitFor(async () =>
        expect((await loadCall(call.id)).triageNextAttemptAt?.getTime()).toBeGreaterThan(
          Date.now(),
        ),
      );
      expect(await db.transaction((tx) => callStore.claimForTriage(tx))).toBeNull();

      release();
      expect(await running).toBe("completed");
      const after = await loadCall(call.id);
      expect(after).toMatchObject({ triageStatus: "completed", triageAttempts: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards its result when another worker re-claimed the call after the lease expired", async () => {
    const { call } = await seedClaimedCall([{ role: "caller", content: "Sink is leaking." }]);
    let release: () => void = () => undefined;
    const { triage } = fakeRunner(
      () =>
        new Promise<TriageResult>((resolve) => {
          release = () => resolve(result());
        }),
    );
    const { logger, entries } = captureLogs();
    const d = { ...deps(triage), log: logger };
    const slow = processTriageForCall(d, call.id);
    await vi.waitFor(() => expect(d.triage.run).toHaveBeenCalledTimes(1));

    await db
      .update(calls)
      .set({ triageNextAttemptAt: new Date(0) })
      .where(eq(calls.id, call.id));
    const second = await db.transaction((tx) => callStore.claimForTriage(tx));
    expect(second?.triageAttempts).toBe(2);
    const { triage: fastTriage } = fakeRunner(async () => result({ summary: "second worker" }));
    expect(await processTriageForCall(deps(fastTriage), call.id)).toBe("completed");

    release();
    expect(await slow).toBe("failed");
    expect(entries.filter((entry) => entry.machine === "triage")).toEqual([]);

    const after = await loadCall(call.id);
    expect(after.triageStatus).toBe("completed");
    expect(after.summary).toBe("second worker");
    expect(await db.select().from(triages).where(eq(triages.callId, call.id))).toHaveLength(1);
    expect(await db.select().from(workOrders).where(eq(workOrders.callId, call.id))).toHaveLength(
      1,
    );
  });

  it("enriches the work order the agent filed during the call instead of duplicating it", async () => {
    const { orgId, call } = await seedClaimedCall(
      [
        { role: "caller", content: "My kitchen faucet is leaking." },
        { role: "tool", content: "Work order created", toolName: "create_work_order" },
      ],
      { withResident: true },
    );
    await db.insert(webhookEndpoints).values({
      orgId,
      url: "https://example.test/hook",
      secret: "s",
      events: ["call.triaged", "work_order.created"],
    });
    const [fromCall] = await db.transaction(async (tx) => {
      const rows = await tx
        .insert(workOrders)
        .values({
          orgId,
          propertyId: call.propertyId,
          unitId: call.unitId,
          residentId: call.residentId,
          callId: call.id,
          priority: "routine",
          category: "plumbing",
          title: "Fix leaking kitchen faucet",
          description: "Dripping under the sink since Monday.",
        })
        .returning();
      await enqueueWebhookEvent(tx, orgId, "work_order.created", { workOrder: rows[0] });
      return rows;
    });
    if (!fromCall) throw new Error("seed failed");
    const { triage } = fakeRunner(async () => result({ urgency: "urgent" }));

    expect(await processTriageForCall(deps(triage), call.id)).toBe("completed");

    const rows = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(rows).toHaveLength(1);
    const [triageRow] = await db.select().from(triages).where(eq(triages.callId, call.id));
    expect(rows[0]).toMatchObject({
      id: fromCall.id,
      triageId: triageRow?.id,
      priority: "urgent",
      title: "Fix leaking kitchen faucet",
      description:
        "Dripping under the sink since Monday.\n\nTriage: No hot water since last night.\nRecommended: Dispatch a plumber to inspect the water heater.",
    });

    const deliveries = await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.orgId, orgId));
    expect(deliveries.map((x) => x.eventType).sort()).toEqual([
      "call.triaged",
      "work_order.created",
    ]);
    const triaged = deliveries.find((x) => x.eventType === "call.triaged");
    expect(triaged?.payload).toMatchObject({
      workOrder: { id: fromCall.id, triageId: triageRow?.id, priority: "urgent" },
    });
  });

  it("enriches the earlier request a follow-up call noted instead of filing a new one", async () => {
    const { orgId, call } = await seedClaimedCall(
      [
        {
          role: "caller",
          content: "My bathroom fan request is still open and mildew is starting.",
        },
        { role: "tool", content: "Note added", toolName: "add_work_order_note" },
      ],
      { withResident: true },
    );
    const [earlier] = await db
      .insert(workOrders)
      .values({
        orgId,
        propertyId: call.propertyId,
        unitId: call.unitId,
        priority: "routine",
        category: "hvac",
        title: "Repair bathroom exhaust fan",
        description: "Fan stopped two weeks ago.",
      })
      .returning();
    if (!earlier) throw new Error("seed failed");
    await db
      .insert(workOrderNotes)
      .values({ orgId, workOrderId: earlier.id, callId: call.id, body: "Mildew is starting." });
    const { triage } = fakeRunner(async () => result({ urgency: "urgent" }));

    expect(await processTriageForCall(deps(triage), call.id)).toBe("completed");

    expect(await db.select().from(workOrders).where(eq(workOrders.callId, call.id))).toHaveLength(
      0,
    );
    const [row] = await db.select().from(workOrders).where(eq(workOrders.id, earlier.id));
    const [triageRow] = await db.select().from(triages).where(eq(triages.callId, call.id));
    expect(row).toMatchObject({ priority: "urgent", triageId: triageRow?.id, callId: null });
    expect(row?.description).toContain("Fan stopped two weeks ago.\n\nTriage: ");
  });

  it("rates a note-only call informational unless triage finds it urgent, and skips a closed order", async () => {
    for (const [rated, status, expected] of [
      ["routine", "open", { urgency: "informational", priority: "routine" }],
      ["urgent", "open", { urgency: "urgent", priority: "urgent" }],
      ["routine", "resolved", { urgency: "informational", priority: "routine" }],
      ["urgent", "resolved", { urgency: "urgent", priority: "routine" }],
    ] as const) {
      await truncateAll(db);
      const { orgId, call } = await seedClaimedCall(
        [{ role: "caller", content: "Adding that mildew is starting." }],
        { withResident: true },
      );
      const [earlier] = await db
        .insert(workOrders)
        .values({
          orgId,
          propertyId: call.propertyId,
          unitId: call.unitId,
          status,
          priority: "routine",
          category: "hvac",
          title: "Repair bathroom exhaust fan",
          description: "Fan stopped.",
        })
        .returning();
      if (!earlier) throw new Error("seed failed");
      await db
        .insert(workOrderNotes)
        .values({ orgId, workOrderId: earlier.id, callId: call.id, body: "Mildew is starting." });
      const { triage } = fakeRunner(async () => result({ urgency: rated }));

      expect(await processTriageForCall(deps(triage), call.id)).toBe("completed");

      const [triageRow] = await db.select().from(triages).where(eq(triages.callId, call.id));
      expect(triageRow?.urgency).toBe(expected.urgency);
      const [row] = await db.select().from(workOrders).where(eq(workOrders.id, earlier.id));
      expect(row?.priority).toBe(expected.priority);
      expect(row?.description === "Fan stopped.").toBe(status === "resolved");
      const created = status === "resolved" && rated === "urgent";
      expect(await db.select().from(workOrders)).toHaveLength(created ? 2 : 1);
      if (created) {
        expect(
          await db.select().from(workOrders).where(eq(workOrders.callId, call.id)),
        ).toMatchObject([{ priority: "urgent", triageId: triageRow?.id }]);
      }
    }
  });

  it("never lowers the priority of an earlier emergency order a follow-up call noted", async () => {
    const { orgId, call } = await seedClaimedCall(
      [{ role: "caller", content: "Just adding that the plumber should use the side door." }],
      { withResident: true },
    );
    const [earlier] = await db
      .insert(workOrders)
      .values({
        orgId,
        propertyId: call.propertyId,
        unitId: call.unitId,
        priority: "emergency",
        category: "plumbing",
        title: "Emergency reported by phone",
        description: "Burst pipe under the sink.",
      })
      .returning();
    if (!earlier) throw new Error("seed failed");
    await db
      .insert(workOrderNotes)
      .values({ orgId, workOrderId: earlier.id, callId: call.id, body: "Use the side door." });
    const { triage } = fakeRunner(async () => result({ urgency: "routine", category: "other" }));

    expect(await processTriageForCall(deps(triage), call.id)).toBe("completed");

    const [row] = await db.select().from(workOrders).where(eq(workOrders.id, earlier.id));
    expect(row).toMatchObject({ priority: "emergency", category: "plumbing" });
    expect(await db.select().from(workOrders).where(eq(workOrders.callId, call.id))).toHaveLength(
      0,
    );
  });

  it("keeps the original triage link on an earlier order a follow-up call noted", async () => {
    const { orgId, call } = await seedClaimedCall(
      [{ role: "caller", content: "The leak under the sink is getting worse." }],
      { withResident: true },
    );
    const [original] = await db
      .insert(triages)
      .values({
        orgId,
        propertyId: call.propertyId,
        category: "plumbing",
        urgency: "urgent",
        responsibility: "landlord",
        summary: "Leak under the kitchen sink.",
        recommendedAction: "Send a plumber.",
        confidence: 0.9,
        model: "earlier",
        raw: {},
      })
      .returning();
    if (!original) throw new Error("seed failed");
    const [earlier] = await db
      .insert(workOrders)
      .values({
        orgId,
        propertyId: call.propertyId,
        unitId: call.unitId,
        triageId: original.id,
        priority: "urgent",
        category: "plumbing",
        title: "Fix kitchen sink leak",
        description: "Leak under the kitchen sink.",
      })
      .returning();
    if (!earlier) throw new Error("seed failed");
    await db
      .insert(workOrderNotes)
      .values({ orgId, workOrderId: earlier.id, callId: call.id, body: "Getting worse." });
    const { triage } = fakeRunner(async () => result({ urgency: "urgent", category: "plumbing" }));

    expect(await processTriageForCall(deps(triage), call.id)).toBe("completed");

    const [row] = await db.select().from(workOrders).where(eq(workOrders.id, earlier.id));
    expect(row?.triageId).toBe(original.id);
    expect(await db.select().from(triages).where(eq(triages.callId, call.id))).toHaveLength(1);
  });

  it("never lowers the priority of a work order the agent escalated", async () => {
    const { orgId, call } = await seedClaimedCall([
      { role: "caller", content: "I smell gas in the hallway." },
    ]);
    await db.insert(workOrders).values({
      orgId,
      propertyId: call.propertyId,
      callId: call.id,
      priority: "emergency",
      category: "safety",
      title: "Emergency reported by phone",
      description: "Gas smell in the hallway.",
    });
    const { triage } = fakeRunner(async () => result({ urgency: "urgent", category: "other" }));

    expect(await processTriageForCall(deps(triage), call.id)).toBe("completed");

    const rows = await db.select().from(workOrders).where(eq(workOrders.callId, call.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ priority: "emergency", category: "safety" });
    expect(rows[0]?.triageId).not.toBeNull();
  });

  it("fails without retry when the call does not exist", async () => {
    const { triage, run } = fakeRunner(async () => result());
    expect(await processTriageForCall(deps(triage), "00000000-0000-0000-0000-000000000000")).toBe(
      "failed",
    );
    expect(run).not.toHaveBeenCalled();
  });
});

describe("startTriageWorker", () => {
  it("releases a claimed call for a backed-off retry when loading it throws", async () => {
    const { call } = await seedClaimedCall([{ role: "caller", content: "No hot water." }]);
    await db
      .update(calls)
      .set({ triageNextAttemptAt: new Date(0) })
      .where(eq(calls.id, call.id));
    const controller = new AbortController();
    const spy = vi.spyOn(callStore, "loadContext").mockImplementation(async () => {
      controller.abort();
      throw new Error("database is locked");
    });
    const { triage, run } = fakeRunner(async () => result());
    const before = Date.now();
    try {
      await startTriageWorker(deps(triage), { pollMs: 20, signal: controller.signal });
    } finally {
      spy.mockRestore();
    }
    const row = await loadCall(call.id);
    expect(run).not.toHaveBeenCalled();
    expect(row).toMatchObject({
      triageStatus: "failed",
      triageAttempts: 2,
      triageError: "database is locked",
    });
    const retryInMs = (row.triageNextAttemptAt?.getTime() ?? 0) - before;
    expect(retryInMs).toBeGreaterThanOrEqual(triageBackoffMs(2) - 1_000);
    expect(retryInMs).toBeLessThanOrEqual(triageBackoffMs(2) + 5_000);
  });

  it("leaves a call to its lease when the failure cannot be recorded, and keeps polling", async () => {
    const { call } = await seedClaimedCall([{ role: "caller", content: "No hot water." }]);
    await db
      .update(calls)
      .set({ triageNextAttemptAt: new Date(0) })
      .where(eq(calls.id, call.id));
    const controller = new AbortController();
    const load = vi.spyOn(callStore, "loadContext").mockImplementation(async () => {
      controller.abort();
      throw new Error("disk I/O error");
    });
    const finish = vi
      .spyOn(callStore, "finishTriage")
      .mockRejectedValue(new Error("disk I/O error"));
    const { triage } = fakeRunner(async () => result());
    const before = Date.now();
    try {
      await startTriageWorker(deps(triage), { pollMs: 20, signal: controller.signal });
      expect(finish).toHaveBeenCalledOnce();
    } finally {
      load.mockRestore();
      finish.mockRestore();
    }
    const row = await loadCall(call.id);
    expect(row).toMatchObject({ triageStatus: "running", triageAttempts: 2, triageError: null });
    const releaseInMs = (row.triageNextAttemptAt?.getTime() ?? 0) - before;
    expect(releaseInMs).toBeGreaterThan(triageBackoffMs(2) + 5_000);
    expect(releaseInMs).toBeLessThanOrEqual(TRIAGE_LEASE_MS + 5_000);
    const claimedAgain = await db.transaction((tx) => callStore.claimForTriage(tx));
    expect(claimedAgain).toBeNull();
  });

  it("logs a reclaimed lease with its actual prior state", async () => {
    const { call } = await seedClaimedCall([]);
    await db
      .update(calls)
      .set({ triageNextAttemptAt: new Date(0) })
      .where(eq(calls.id, call.id));
    const { triage } = fakeRunner(async () => result());
    const { logger, entries } = captureLogs();
    const controller = new AbortController();
    const done = startTriageWorker(
      { ...deps(triage), log: logger },
      { pollMs: 20, signal: controller.signal },
    );
    await vi.waitFor(async () => expect((await loadCall(call.id)).triageStatus).toBe("skipped"));
    controller.abort();
    await done;
    expect(entries.filter((entry) => entry.machine === "triage")).toEqual([
      expect.objectContaining({
        id: call.id,
        from: "running",
        event: "reclaim",
        to: "running",
        actor: "triage-worker",
      }),
      expect.objectContaining({
        id: call.id,
        from: "running",
        event: "skip",
        to: "skipped",
        actor: "triage-worker",
      }),
    ]);
  });

  it("does not log a claim rolled back before commit", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const call = await callStore.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA-rollback",
      fromNumber: "+15550000002",
      toNumber: "+15550001000",
    });
    await callStore.close("CA-rollback", "completed", 30);
    const original = callStore.claimForTriage.bind(callStore);
    const controller = new AbortController();
    const spy = vi.spyOn(callStore, "claimForTriage").mockImplementation(async (tx, onClaim) => {
      await original(tx, onClaim);
      controller.abort();
      throw new Error("rollback");
    });
    const { triage } = fakeRunner(async () => result());
    const { logger, entries } = captureLogs();
    try {
      await startTriageWorker(
        { ...deps(triage), log: logger },
        { pollMs: 20, signal: controller.signal },
      );
    } finally {
      spy.mockRestore();
    }
    expect((await loadCall(call.id)).triageStatus).toBe("pending");
    expect(entries.filter((entry) => entry.machine === "triage")).toEqual([]);
  });

  it("finishes the call in flight before resolving on abort", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const created = await callStore.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA201",
      fromNumber: "+15550000002",
      toNumber: "+15550001000",
    });
    await callStore.appendTurn(created.id, { role: "caller", content: "The heat is out." });
    await callStore.close("CA201", "completed", 30);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { triage, run } = fakeRunner(async () => {
      await gate;
      return result({ urgency: "emergency", category: "hvac" });
    });
    const controller = new AbortController();
    let resolved = false;
    const done = startTriageWorker(deps(triage), { pollMs: 20, signal: controller.signal }).then(
      () => {
        resolved = true;
      },
    );
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(resolved).toBe(false);
    release();
    await done;
    expect((await loadCall(created.id)).triageStatus).toBe("completed");
  });

  it("claims due calls, processes them, and stops on abort", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const created = await callStore.createInbound({
      orgId,
      propertyId,
      twilioCallSid: "CA200",
      fromNumber: "+15550000002",
      toNumber: "+15550001000",
    });
    await callStore.appendTurn(created.id, { role: "caller", content: "The heat is out." });
    await callStore.close("CA200", "completed", 30);
    const { triage, run } = fakeRunner(async () =>
      result({ urgency: "emergency", category: "hvac" }),
    );

    const controller = new AbortController();
    const { logger, entries } = captureLogs();
    const done = startTriageWorker(
      { ...deps(triage), log: logger },
      { pollMs: 20, signal: controller.signal },
    );

    const deadline = Date.now() + 10_000;
    while ((await loadCall(created.id)).triageStatus !== "completed") {
      if (Date.now() > deadline) throw new Error("worker did not process the call");
      await new Promise((r) => setTimeout(r, 25));
    }
    controller.abort();
    await expect(done).resolves.toBeUndefined();

    expect(entries.filter((entry) => entry.machine === "triage")).toEqual([
      expect.objectContaining({
        id: created.id,
        from: "pending",
        event: "claim",
        to: "running",
        actor: "triage-worker",
      }),
      expect.objectContaining({
        id: created.id,
        from: "running",
        event: "complete",
        to: "completed",
        actor: "triage-worker",
      }),
    ]);

    expect(run).toHaveBeenCalledTimes(1);
    expect(
      await db.select().from(workOrders).where(eq(workOrders.callId, created.id)),
    ).toHaveLength(1);
  });

  it("resolves promptly when aborted while idle", async () => {
    const { triage } = fakeRunner(async () => result());
    const controller = new AbortController();
    const done = startTriageWorker(deps(triage), { pollMs: 60_000, signal: controller.signal });
    await new Promise((r) => setTimeout(r, 50));
    controller.abort();
    await expect(done).resolves.toBeUndefined();
  });
});
