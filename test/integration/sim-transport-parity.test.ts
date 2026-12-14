import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { retellLifecycleTurn } from "../../sim/conversation.js";
import { SIM_LINE_NUMBER, seedWorld } from "../../sim/world.js";
import type { CallContext, VoiceAgent, VoiceAgentFactory } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { retellHistoryBoundary } from "../../src/channels/history-boundary.js";
import { calls, workOrders } from "../../src/db/schema.js";
import type { RetellOutbound, Utterance } from "../../src/retell/protocol.js";
import { RetellSession } from "../../src/retell/session.js";
import { testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const log = pino({ level: "silent" });
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

async function verifiedCall(store: CallStore) {
  const world = await seedWorld(db, "sim transport parity");
  const unit = world.units.get("4B");
  const resident = world.residents.get("Dana Whitfield");
  const other = world.residents.get("Tom Becker");
  if (!unit || !resident || !other) throw new Error("missing seeded identity");
  const call = await store.createRetellInbound({
    orgId: world.orgId,
    propertyId: world.property.id,
    providerCallId: "sim-parity",
    fromNumber: "+18435550105",
    toNumber: SIM_LINE_NUMBER,
    startedAt: new Date("2026-11-04T02:40:00Z"),
  });
  if (!call.identityEpoch) throw new Error("missing identity epoch");
  await store.appendTurn(call.id, {
    role: "tool",
    content: "Caller confirmed for unit 4B.",
    toolName: "lookup_resident",
    toolInput: { name: "Dana Whitfield", unit_label: "4B" },
    toolOutput: { output: "Caller confirmed for unit 4B.", isError: false },
    durationMs: 12,
  });
  await db
    .update(calls)
    .set({
      residentId: resident.id,
      unitId: unit.id,
      lookupEvidence: JSON.stringify({
        residentId: resident.id,
        unitId: unit.id,
        verifiedAt: Date.now(),
        nonce: randomUUID(),
      }),
      historyBoundary: JSON.stringify(retellHistoryBoundary([], [])),
    })
    .where(eq(calls.id, call.id));
  await db.insert(workOrders).values([
    {
      orgId: world.orgId,
      propertyId: world.property.id,
      unitId: unit.id,
      residentId: resident.id,
      callId: call.id,
      title: "Fix dripping kitchen faucet",
      description: "Kitchen faucet drips.",
    },
    {
      orgId: world.orgId,
      propertyId: world.property.id,
      unitId: null,
      residentId: other.id,
      callId: call.id,
      title: "Earlier caller's order",
      description: "Recorded for another resident on this call.",
    },
  ]);
  return { call: { ...call, identityEpoch: call.identityEpoch }, unit, resident };
}

async function transportTurn(
  store: CallStore,
  call: { id: string; identityEpoch: string },
  transcript: Utterance[],
) {
  const seen: { context: CallContext; callerText: string }[] = [];
  let settle: () => void = () => undefined;
  const responded = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const factory: VoiceAgentFactory = {
    create(context) {
      return {
        async *respond(callerText) {
          seen.push({ context, callerText });
          yield { type: "text", delta: "Okay." };
        },
        interrupted() {},
        noteDtmf() {},
      } as VoiceAgent;
    },
  };
  const session = new RetellSession({
    callId: call.id,
    identityEpoch: call.identityEpoch,
    providerCallId: "sim-parity",
    store,
    factory,
    log,
    socket: {
      send(frame: RetellOutbound) {
        if (frame.response_type === "response" && frame.response_id === 1 && frame.content_complete)
          settle();
      },
      close() {},
    },
  });
  session.receive(
    JSON.stringify({ interaction_type: "response_required", response_id: 1, transcript }),
  );
  await responded;
  await session.drain();
  const [turn] = seen;
  if (!turn) throw new Error("transport built no context");
  return turn;
}

describe("sim and Retell transport parity", () => {
  it("builds the same response context from the same call state", async () => {
    const store = new CallStore(db);
    const { call, resident, unit } = await verifiedCall(store);
    const transcript: Utterance[] = [
      {
        role: "agent",
        content: "Thanks for calling the maintenance line. What can I help you with?",
      },
      { role: "user", content: "Hi, this is Dana Whitfield in four B." },
      { role: "agent", content: "Thanks. What is wrong?" },
      { role: "user", content: "My kitchen faucet drips." },
    ];

    const transport = await transportTurn(store, call, transcript);
    const sim = await retellLifecycleTurn(
      { store, callId: call.id, providerCallId: "sim-parity", identityEpoch: call.identityEpoch },
      transcript,
      1,
    );

    expect(sim.context).toEqual(transport.context);
    expect(sim.callerText).toBe(transport.callerText);
    expect(sim.callerText).toBe("My kitchen faucet drips.");
    expect(sim.context.callerVerified).toBe(true);
    expect(sim.context.resident?.id).toBe(resident.id);
    expect(sim.context.openWorkOrders.map((order) => order.title)).toEqual([
      "Fix dripping kitchen faucet",
    ]);
    expect(sim.context.unit?.id).toBe(unit.id);
    expect(sim.context.priorTurns.map((turn) => [turn.role, turn.content])).toEqual([
      ["agent", "Thanks for calling the maintenance line. What can I help you with?"],
      ["caller", "Hi, this is Dana Whitfield in four B."],
      ["agent", "Thanks. What is wrong?"],
    ]);
    expect((sim.context.priorToolTurns ?? []).map((turn) => turn.toolName)).toEqual([
      "lookup_resident",
    ]);
  });
});
