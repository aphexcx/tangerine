import type Anthropic from "@anthropic-ai/sdk";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTools } from "../../src/agent/tools.js";
import type { AgentEvent, CallContext } from "../../src/agent/types.js";
import { ClaudeVoiceAgentFactory } from "../../src/agent/voice-agent.js";
import { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import {
  calls,
  properties,
  residents,
  units,
  webhookDeliveries,
  webhookEndpoints,
  workOrders,
} from "../../src/db/schema.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const log = pino({ level: "silent" });
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const request = {
  title: "Fix leaking faucet",
  description: "Kitchen faucet drips since Monday.",
  category: "plumbing",
  priority: "routine",
  access_notes: null,
};
const emergency = { summary: "Burst pipe flooding the kitchen.", category: "plumbing" };

async function seed() {
  const { orgId, propertyId } = await seedOrg(db);
  const [property] = await db.select().from(properties).where(eq(properties.id, propertyId));
  const call = await new CallStore(db).createInbound({
    orgId,
    propertyId,
    twilioCallSid: "CA_replay",
    fromNumber: "+15550002000",
    toNumber: "+15550001000",
  });
  if (!property || !call) throw new Error("missing fixtures");
  await db.insert(webhookEndpoints).values({
    orgId,
    url: "https://example.com/events",
    secret: "test-secret",
    events: ["work_order.created"],
  });
  const context = (): CallContext => ({
    callId: call.id,
    identityEpoch: call.identityEpoch ?? undefined,
    orgId,
    property,
    resident: null,
    unit: null,
    openWorkOrders: [],
    recognition: { tier: "anonymous", reason: "disabled" },
    channel: "voice",
    profile: profileFor("voice"),
    callerVerified: false,
    priorTurns: [],
    fromNumber: call.fromNumber,
    startedAt: call.startedAt,
    toolPolicy: "single_call_work_order",
  });
  const tools = (ctx = context()) => buildTools({ db, callStore: new CallStore(db), ctx, log });
  const orders = () => db.select().from(workOrders).where(eq(workOrders.callId, call.id));
  const deliveries = () =>
    db.select().from(webhookDeliveries).where(eq(webhookDeliveries.orgId, orgId));
  return { call, context, tools, orders, deliveries };
}

describe("durable single-call work-order policy", () => {
  it.each([true, false])(
    "logs property emergencies before callback confirmation, then reuses the order (single-call policy %s)",
    async (singleCall) => {
      const { context, tools, orders, call } = await seed();
      const ctx = context();
      if (!singleCall) delete ctx.toolPolicy;
      ctx.property = { ...ctx.property, emergencyContactPhone: null };
      const pending = await tools(ctx).run("escalate_emergency", {
        ...emergency,
        emergency_type: "property",
        callback_number: null,
      });
      expect(pending.isError).toBe(false);
      expect(pending.endCall).toBeUndefined();
      expect(ctx.pendingEmergencyCallback).toBe(true);
      expect((await orders())[0]?.priority).toBe("emergency");
      expect(
        (
          await tools(ctx).run("end_call", {
            reason: "resolved",
            farewell: "Goodbye",
            summary: null,
          })
        ).isError,
      ).toBe(true);
      const afterPending = await db.query.calls.findFirst({ where: eq(calls.id, call.id) });
      expect(afterPending?.handoffData).toMatchObject({
        emergencyType: "property",
        callbackNumber: null,
      });
      expect(afterPending?.pendingEmergencyCallback).toBe(true);
      const confirmed = await tools(ctx).run("escalate_emergency", {
        ...emergency,
        emergency_type: "property",
        callback_number: "+15551234567",
      });
      expect(confirmed.endCall).toMatchObject({
        reason: "emergency",
        handoffData: { emergencyType: "property", callbackNumber: "+15551234567" },
      });
      expect(ctx.pendingEmergencyCallback).toBe(false);
      expect(
        (await db.query.calls.findFirst({ where: eq(calls.id, call.id) }))
          ?.pendingEmergencyCallback,
      ).toBe(false);
      expect(await orders()).toHaveLength(1);
      expect((await orders())[0]?.description).toContain(
        "Callback number the caller gave: +15551234567",
      );
      expect(confirmed.output).toContain(
        "Someone from the office will call you back right away. Goodbye.",
      );
      expect(confirmed.output).not.toMatch(/nine one one|\b911\b|leave the area/i);
    },
  );

  it("does not downgrade committed life-safety intent on a rephrased property emergency", async () => {
    const { context, tools, call } = await seed();
    const ctx = context();
    ctx.property = { ...ctx.property, emergencyContactPhone: null };
    const first = await tools(ctx).run("escalate_emergency", {
      summary: "Fire in kitchen",
      category: "safety",
      emergency_type: "fire",
      callback_number: null,
    });
    expect(first.endCall?.handoffData.emergencyType).toBe("fire");
    const repeated = await tools(ctx).run("escalate_emergency", {
      ...emergency,
      emergency_type: "property",
      callback_number: null,
    });
    expect(repeated.endCall?.handoffData.emergencyType).toBe("fire");
    expect(repeated.output).toContain("call nine one one");
    expect(
      (await db.query.calls.findFirst({ where: eq(calls.id, call.id) }))?.handoffData
        ?.emergencyType,
    ).toBe("fire");
  });

  it("refuses stale tools after call finalization", async () => {
    const { call, tools, orders } = await seed();
    await db.update(calls).set({ status: "completed" }).where(eq(calls.id, call.id));
    const result = await tools().run("create_work_order", request);
    expect(result.isError).toBe(true);
    expect(await orders()).toHaveLength(0);
  });
  it("serializes overlapping tools from independent contexts and emits only one creation event", async () => {
    const { tools, orders, deliveries } = await seed();
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        tools().run("create_work_order", {
          ...request,
          title: i % 2 ? " Kitchen faucet is leaking " : request.title,
        }),
      ),
    );
    const rows = await orders();
    expect(rows).toHaveLength(1);
    for (const result of results) {
      expect(result.isError).toBe(false);
      expect(result.output).toContain(rows[0]?.id);
    }
    expect(results.filter((r) => r.output.includes("created with priority"))).toHaveLength(1);
    expect(await deliveries()).toHaveLength(1);
  });

  it("upgrades a committed routine request and never overwrites or downgrades a repeated emergency", async () => {
    const { tools, orders, deliveries } = await seed();
    await tools().run("create_work_order", request);
    const [original] = await orders();
    const escalated = await tools().run("escalate_emergency", emergency);
    expect(escalated.endCall?.handoffData.workOrderId).toBe(original?.id);
    expect(escalated.output).toContain(original?.id);
    const [upgraded] = await orders();
    expect(upgraded).toMatchObject({
      id: original?.id,
      priority: "emergency",
      title: request.title,
    });
    expect(upgraded?.description).toContain(request.description);
    expect(upgraded?.description).toContain(emergency.summary);
    const replay = await tools().run("escalate_emergency", {
      summary: "Rephrased emergency",
      category: "other",
    });
    expect(replay.endCall).toEqual(escalated.endCall);
    expect((await tools().run("create_work_order", request)).output).toContain(
      "priority emergency",
    );
    expect(await orders()).toEqual([upgraded]);
    expect(await deliveries()).toHaveLength(1);
  });

  it("converges overlapping create, emergency and callback to one emergency order", async () => {
    const { context, tools, orders, deliveries } = await seed();
    const initial = context();
    const [unit] = await db
      .insert(units)
      .values({ propertyId: initial.property.id, label: "1A" })
      .returning();
    if (!unit) throw new Error("no unit");
    const [resident] = await db
      .insert(residents)
      .values({ orgId: initial.orgId, unitId: unit.id, name: "Resident" })
      .returning();
    if (!resident) throw new Error("no resident");
    const verified = context();
    const lookup = await tools(verified).run("lookup_resident", {
      name: resident.name,
      unit_label: unit.label,
    });
    expect(lookup.output).toContain("Caller confirmed");
    const confirmed = () => ({ ...verified });
    const results = await Promise.all([
      tools(confirmed()).run("create_work_order", request),
      tools(confirmed()).run("escalate_emergency", emergency),
      tools(confirmed()).run("end_call", {
        reason: "callback",
        farewell: "Goodbye.",
        summary: null,
      }),
      tools(confirmed()).run("escalate_emergency", emergency),
    ]);
    expect(results.every((r) => !r.isError)).toBe(true);
    const rows = await orders();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.priority).toBe("emergency");
    expect(results[1]?.endCall?.handoffData.workOrderId).toBe(rows[0]?.id);
    expect(results[2]?.endCall?.handoffData.workOrderId).toBe(rows[0]?.id);
    expect(results[3]?.endCall?.handoffData.workOrderId).toBe(rows[0]?.id);
    expect(await deliveries()).toHaveLength(1);
  });

  it("recovers a committed side effect after its result was lost before tool audit persistence", async () => {
    const { tools, orders, deliveries } = await seed();
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, "transaction").mockImplementationOnce(async (fn, config) => {
      await transaction(fn, config);
      throw new Error("connection lost after commit before tool output");
    });
    const interrupted = await tools().run("escalate_emergency", emergency);
    spy.mockRestore();
    expect(interrupted.isError).toBe(true);
    const [committed] = await orders();
    expect(committed?.priority).toBe("emergency");
    const replay = await tools().run("escalate_emergency", emergency);
    expect(replay.isError).toBe(false);
    expect(replay.endCall?.handoffData.workOrderId).toBe(committed?.id);
    expect(await orders()).toHaveLength(1);
    expect(await deliveries()).toHaveLength(1);
  });

  it("retains committed emergency effects when a response is interrupted during the tool", async () => {
    const { context, tools, orders, deliveries } = await seed();
    const controller = new AbortController();
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, "transaction");
    const anthropic = {
      messages: {
        stream: () => ({
          async *[Symbol.asyncIterator]() {
            yield {
              type: "content_block_delta",
              delta: { type: "text_delta", text: "Logging it." },
            };
          },
          finalMessage: async () => {
            spy.mockImplementationOnce(async (fn, config) => {
              const result = await transaction(fn, config);
              controller.abort();
              return result;
            });
            return {
              stop_reason: "tool_use",
              content: [
                { type: "tool_use", id: "tool_1", name: "escalate_emergency", input: emergency },
              ],
            };
          },
          abort() {},
        }),
      },
    } as unknown as Anthropic;
    const agent = new ClaudeVoiceAgentFactory({
      anthropic,
      db,
      callStore: new CallStore(db),
      model: "test-model",
    }).create(context(), log);
    const events: AgentEvent[] = [];
    for await (const event of agent.respond("There is flooding.", { signal: controller.signal })) {
      events.push(event);
    }
    spy.mockRestore();
    expect(events.map((event) => event.type)).toEqual(["text", "tool", "end_call"]);
    expect(events.at(-1)).toMatchObject({ type: "end_call", reason: "emergency" });
    const [committed] = await orders();
    const replay = await tools().run("escalate_emergency", emergency);
    expect(replay.endCall?.handoffData.workOrderId).toBe(committed?.id);
    expect(await orders()).toHaveLength(1);
    expect(await deliveries()).toHaveLength(1);
  });

  it("rolls back both order and event on failure and permits a clean retry", async () => {
    const { tools, orders, deliveries } = await seed();
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, "transaction").mockImplementationOnce(async (fn, config) =>
      transaction(async (tx) => {
        await fn(tx);
        throw new Error("failure before commit");
      }, config),
    );
    const failed = await tools().run("create_work_order", request);
    spy.mockRestore();
    expect(failed.isError).toBe(true);
    expect(await orders()).toHaveLength(0);
    expect(await deliveries()).toHaveLength(0);
    expect((await tools().run("create_work_order", request)).isError).toBe(false);
    expect(await orders()).toHaveLength(1);
    expect(await deliveries()).toHaveLength(1);
  });

  it("reuses a closed order after reconnect rather than opening another", async () => {
    const { tools, orders, call, context } = await seed();
    await tools().run("create_work_order", request);
    await db.update(workOrders).set({ status: "resolved" }).where(eq(workOrders.callId, call.id));
    const ctx = context();
    const replay = await tools(ctx).run("create_work_order", request);
    expect(replay.output).toContain("already logged");
    expect(await orders()).toHaveLength(1);
    expect((await orders())[0]?.status).toBe("resolved");
    expect(ctx.openWorkOrders).toEqual([]);
  });

  it("does not reuse another tenant's order even if its call reference is inconsistent", async () => {
    const { tools, orders, call } = await seed();
    const other = await seedOrg(db, { phoneNumber: "+15550001001" });
    await db.insert(workOrders).values({
      orgId: other.orgId,
      propertyId: other.propertyId,
      callId: call.id,
      title: "Private other tenant order",
      description: "Private detail",
    });
    const result = await tools().run("create_work_order", request);
    expect(result.isError).toBe(false);
    expect(result.output).toContain("created with priority routine");
    expect(await orders()).toHaveLength(2);
  });

  it("leaves legacy multi-issue behavior unchanged without the policy", async () => {
    const { tools, context, orders } = await seed();
    const ctx = context();
    delete ctx.toolPolicy;
    await tools(ctx).run("create_work_order", request);
    await tools(ctx).run("create_work_order", { ...request, title: "Fix another faucet" });
    expect(await orders()).toHaveLength(2);
  });
});
