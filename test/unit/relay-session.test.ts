import pino from "pino";
import type { Twilio } from "twilio";
import { describe, expect, it, vi } from "vitest";
import type {
  AgentEvent,
  CallContext,
  VoiceAgent,
  VoiceAgentFactory,
} from "../../src/agent/types.js";
import type { CallWithContext, NewTurn } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import type { Call, CallTurn, Property } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import type { Logger } from "../../src/logger.js";
import { createMetrics } from "../../src/metrics.js";
import { startRecording } from "../../src/twilio/recording.js";
import type { OutboundMessage } from "../../src/twilio/relay/protocol.js";
import { APOLOGY_TEXT, type RelayCallStore, RelaySession } from "../../src/twilio/relay/session.js";
import { mintRelayToken } from "../../src/twilio/relay/token.js";
import { installOtelMetrics } from "../fakes/otel-metrics.js";

const log = pino({ level: "silent" });
const CALL_ID = "11111111-1111-4111-8111-111111111111";
const CALL_SID = "CA0000000000000000000000000000001";
const SECRET = "test_auth_token";

function fixtureContext(overrides: Partial<Call> = {}): CallWithContext {
  const now = new Date("2026-11-02T10:00:00Z");
  const property: Property = {
    id: "22222222-2222-4222-8222-222222222222",
    orgId: "33333333-3333-4333-8333-333333333333",
    name: "Maple Court",
    address: "100 Maple St",
    phoneNumber: "+15550001000",
    timezone: "America/New_York",
    emergencyContactPhone: "+15550009999",
    fireSafetyNoticeEnabled: true,
    fireSafetyNoticeText: null,
    notes: null,
    createdAt: now,
    updatedAt: now,
  };
  const call: Call = {
    id: CALL_ID,
    orgId: property.orgId,
    propertyId: property.id,
    unitId: null,
    residentId: null,
    pmsIdentityStamp: null,
    lookupEvidence: null,
    lookupAttempts: 0,
    historyBoundary: null,
    identityEpoch: null,
    sessionConfigSnapshot: null,
    statedLeasingPreferences: null,
    recognizedResidentId: null,
    recognitionRejected: false,
    twilioCallSid: CALL_SID,
    provider: "twilio",
    providerCallId: CALL_SID,
    channel: "voice",
    smsNumberId: null,
    fromNumber: "+15551234567",
    toNumber: "+15550001000",
    direction: "inbound",
    status: "in_progress",
    triageStatus: "pending",
    reviewState: "unreviewed",
    triageAttempts: 0,
    triageNextAttemptAt: null,
    triageError: null,
    startedAt: now,
    lastActivityAt: now,
    endedAt: null,
    durationSeconds: null,
    recordingSid: null,
    recordingUrl: null,
    handoffReason: null,
    handoffData: null,
    pendingEmergencyCallback: false,
    generationLeaseId: null,
    generationLeaseExpiresAt: null,
    summary: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  return {
    call,
    property,
    resident: null,
    unit: null,
    openWorkOrders: [],
    recognition: { tier: "anonymous", reason: "not_recognized" },
  };
}

function fakeStore(ctx: CallWithContext | null) {
  let seq = 0;
  const runWithIdentityEpoch = vi.fn(async <T>(_id: string, _epoch: string, fn: () => T) => fn());
  const appendTurn = vi.fn(async (callId: string, turn: NewTurn): Promise<CallTurn> => {
    const row: CallTurn = {
      id: `turn-${seq}`,
      callId,
      seq,
      role: turn.role,
      content: turn.content,
      lang: turn.lang ?? null,
      interrupted: turn.interrupted ?? false,
      toolName: turn.toolName ?? null,
      toolInput: turn.toolInput ?? null,
      toolOutput: turn.toolOutput ?? null,
      durationMs: null,
      createdAt: new Date(),
    };
    seq += 1;
    return row;
  });
  const store = {
    loadContext: vi.fn(async (_callId: string) => ctx),
    listTurns: vi.fn(async (_callId: string): Promise<CallTurn[]> => []),
    authorizeIdentity: vi.fn(async () => true),
    ensureIdentityEpoch: vi.fn(async () => "epoch-1"),
    runWithIdentityEpoch: runWithIdentityEpoch as typeof runWithIdentityEpoch &
      RelayCallStore["runWithIdentityEpoch"],
    appendTurn,
    truncateTurn: vi.fn(async (_turnId: string, _spoken: string) => undefined),
    recordHandoff: vi.fn(
      async (_callId: string, _reason: string, _data: Record<string, unknown> | null) => undefined,
    ),
    recordModelRequest: vi.fn(async () => undefined),
  } satisfies RelayCallStore;
  return store;
}

function fakeSocket() {
  const sent: OutboundMessage[] = [];
  return { sent, send: (msg: OutboundMessage) => sent.push(msg), close: vi.fn() };
}

type ScriptItem = AgentEvent | { wait: number } | { block: number } | { fail: Error };

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function scriptedAgent(script: ScriptItem[]) {
  const interrupted = vi.fn((_spokenText: string) => undefined);
  const noteDtmf = vi.fn((_digit: string) => undefined);
  const prompts: string[] = [];
  const agent: VoiceAgent = {
    async *respond(callerText, opts) {
      prompts.push(callerText);
      for (const item of script) {
        if ("wait" in item) {
          await sleep(item.wait, opts.signal);
          continue;
        }
        if ("block" in item) {
          await new Promise((resolve) => setTimeout(resolve, item.block));
          continue;
        }
        if ("fail" in item) throw item.fail;
        if (opts.signal.aborted && item.type === "text") return;
        if (item.type === "tool_start" && !opts.toolEvents) continue;
        yield item;
      }
    },
    interrupted,
    noteDtmf,
  };
  const create = vi.fn((_ctx: CallContext, _log: Logger): VoiceAgent => agent);
  const factory: VoiceAgentFactory = { create };
  return { factory, create, interrupted, noteDtmf, prompts };
}

function frame(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

const SETUP_BODY = {
  type: "setup",
  sessionId: "VX1",
  accountSid: "AC1",
  callSid: CALL_SID,
  from: "+15551234567",
  to: "+15550001000",
  direction: "inbound",
  customParameters: { callId: CALL_ID, token: mintRelayToken(SECRET, CALL_ID, CALL_SID) },
  connectionType: "initial",
};
const SETUP = frame(SETUP_BODY);

const prompt = (text: string) =>
  frame({ type: "prompt", voicePrompt: text, lang: "en-US", last: true });
const interrupt = (utteranceUntilInterrupt: string) =>
  frame({ type: "interrupt", utteranceUntilInterrupt });

function build(opts: {
  ctx?: CallWithContext | null;
  script?: ScriptItem[];
  firstHoldPhraseMs?: number;
  secondHoldPhraseMs?: number;
  onSetup?: (callSid: string) => void | Promise<void>;
  log?: Logger;
}) {
  const socket = fakeSocket();
  const store = fakeStore(opts.ctx === undefined ? fixtureContext() : opts.ctx);
  const agent = scriptedAgent(opts.script ?? []);
  const otel = installOtelMetrics();
  const metrics = createMetrics(otel.meter);
  const session = new RelaySession({
    socket,
    agentFactory: agent.factory,
    callStore: store,
    log: opts.log ?? log,
    metrics,
    model: "claude-sonnet-5-5",
    relayTokenSecret: SECRET,
    firstHoldPhraseMs: opts.firstHoldPhraseMs ?? 10_000,
    ...(opts.secondHoldPhraseMs ? { secondHoldPhraseMs: opts.secondHoldPhraseMs } : {}),
    ...(opts.onSetup ? { onSetup: opts.onSetup } : {}),
  });
  return { socket, store, agent, otel, session };
}

function tokens(sent: OutboundMessage[]): string[] {
  return sent.map((m) => (m.type === "text" ? m.token : m.type));
}

function agentTurns(store: ReturnType<typeof fakeStore>): NewTurn[] {
  return store.appendTurn.mock.calls.filter(([, t]) => t.role === "agent").map(([, t]) => t);
}

function gateAgentRow(store: ReturnType<typeof fakeStore>) {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = store.appendTurn.getMockImplementation();
  if (!original) throw new Error("appendTurn has no implementation");
  store.appendTurn.mockImplementation(async (callId, turn) => {
    if (turn.role === "agent") await gate;
    return original(callId, turn);
  });
  return release;
}

describe("RelaySession setup", () => {
  it("closes the socket when initial context loading rejects", async () => {
    const { session, store, socket, agent } = build({});
    store.loadContext.mockRejectedValueOnce(new Error("invalid session snapshot"));
    await session.handleMessage(SETUP);
    await vi.waitFor(() => expect(socket.close).toHaveBeenCalled());
    expect(agent.factory.create).not.toHaveBeenCalled();
    expect(socket.sent).toHaveLength(0);
  });
  it("drops private reconnect history after failed reauthorization and continues an emergency", async () => {
    const ctx = fixtureContext({
      handoffReason: "emergency",
      handoffData: { emergencyType: "property", callbackNumber: null },
    });
    ctx.property.emergencyContactPhone = null;
    ctx.resident = { id: "resident" } as CallWithContext["resident"];
    ctx.unit = { id: "unit" } as CallWithContext["unit"];
    ctx.call.lookupEvidence = JSON.stringify({
      residentId: "resident",
      unitId: "unit",
      verifiedAt: Date.now(),
      nonce: "11111111-1111-4111-8111-111111111111",
    });
    ctx.call.historyBoundary = JSON.stringify({ version: 1, kind: "db", afterSeq: -1 });
    const { session, store, agent } = build({ ctx });
    const row = await store.appendTurn(CALL_ID, {
      role: "tool",
      content: "private",
      toolName: "lookup_resident",
      toolOutput: { output: "Caller confirmed for unit 4B.", isError: false },
      durationMs: null,
    });
    store.listTurns.mockResolvedValue([row]);
    store.authorizeIdentity.mockResolvedValue(false);
    await session.handleMessage(frame({ ...SETUP_BODY, connectionType: "reconnect" }));
    await session.handleMessage(prompt("There is a fire"));
    expect(store.authorizeIdentity).toHaveBeenCalledTimes(1);
    expect(agent.create.mock.calls[0]?.[0]).toMatchObject({
      callerVerified: false,
      resident: null,
      unit: null,
      openWorkOrders: [],
      priorTurns: [],
      priorToolTurns: [],
      pendingEmergencyCallback: true,
    });
    expect(agent.prompts).toEqual(["There is a fire"]);
  });
  it.each([
    { emergencyType: "fire", callbackNumber: null, destination: null },
    { emergencyType: "property", callbackNumber: "+15551234567", destination: null },
    { emergencyType: "property", callbackNumber: null, destination: "+15550009999" },
  ])(
    "replays a ready durable emergency on reconnect without another model decision ($emergencyType, $destination)",
    async ({ emergencyType, callbackNumber, destination }) => {
      const data = { emergencyType, callbackNumber };
      const ctx = fixtureContext({ handoffReason: "emergency", handoffData: data });
      ctx.property.emergencyContactPhone = destination;
      const { socket, session, agent } = build({ ctx });
      await session.handleMessage(
        frame({ ...SETUP_BODY, connectionType: "reconnect", reconnectAttempt: 1 }),
      );
      expect(agent.create).not.toHaveBeenCalled();
      const end = socket.sent.find((message) => message.type === "end");
      expect(end?.type === "end" && JSON.parse(end.handoffData ?? "")).toEqual({
        reason: "emergency",
        ...data,
      });
    },
  );

  it("restores a pending property callback on reconnect instead of ending before confirmation", async () => {
    const ctx = fixtureContext({
      handoffReason: "emergency",
      handoffData: { emergencyType: "property", callbackNumber: null },
    });
    ctx.property.emergencyContactPhone = null;
    const { socket, session, agent } = build({ ctx });
    await session.handleMessage(frame({ ...SETUP_BODY, connectionType: "reconnect" }));
    expect(agent.create.mock.calls[0]?.[0].pendingEmergencyCallback).toBe(true);
    expect(socket.sent.some((message) => message.type === "end")).toBe(false);
  });

  it("ends the relay when the call is unknown", async () => {
    const { socket, session, agent } = build({ ctx: null });
    await session.handleMessage(SETUP);
    expect(socket.sent).toEqual([]);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(agent.create).not.toHaveBeenCalled();
    expect(session.callId).toBeNull();
    await session.handleMessage(prompt("hello"));
    expect(socket.sent).toHaveLength(0);
  });

  it("ends the relay when the CallSid does not match the call row", async () => {
    const { socket, session } = build({ ctx: fixtureContext({ twilioCallSid: "CAother" }) });
    await session.handleMessage(SETUP);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(session.callId).toBeNull();
  });

  it("ends the relay when the call is no longer in progress", async () => {
    const { socket, session } = build({ ctx: fixtureContext({ status: "completed" }) });
    await session.handleMessage(SETUP);
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("ends the relay when no callId parameter was sent", async () => {
    const { socket, session, store } = build({});
    await session.handleMessage(frame({ ...SETUP_BODY, customParameters: {} }));
    expect(socket.close).toHaveBeenCalledOnce();
    expect(store.loadContext).not.toHaveBeenCalled();
  });

  it("rejects a correct callId and CallSid without the per-call token", async () => {
    const { socket, session, store } = build({});
    await session.handleMessage(frame({ ...SETUP_BODY, customParameters: { callId: CALL_ID } }));
    expect(socket.close).toHaveBeenCalledOnce();
    expect(session.callId).toBeNull();
    expect(store.loadContext).not.toHaveBeenCalled();
  });

  it("rejects a token minted for another call or with another secret", async () => {
    for (const token of [
      mintRelayToken(SECRET, CALL_ID, "CAother"),
      mintRelayToken(SECRET, "other-call", CALL_SID),
      mintRelayToken("other_secret", CALL_ID, CALL_SID),
      "",
    ]) {
      const { socket, session, store } = build({});
      await session.handleMessage(
        frame({ ...SETUP_BODY, customParameters: { callId: CALL_ID, token } }),
      );
      expect(socket.close).toHaveBeenCalledOnce();
      expect(session.callId).toBeNull();
      expect(store.loadContext).not.toHaveBeenCalled();
    }
  });

  it("binds the call, creates the agent with prior turns and calls onSetup", async () => {
    const onSetup = vi.fn(async (_sid: string) => undefined);
    const { session, agent, store, socket } = build({ onSetup });
    await session.handleMessage(SETUP);
    expect(session.callId).toBe(CALL_ID);
    expect(store.listTurns).toHaveBeenCalledWith(CALL_ID);
    expect(agent.create).toHaveBeenCalledTimes(1);
    expect(agent.create.mock.calls[0]?.[0]).toMatchObject({
      callId: CALL_ID,
      callSid: CALL_SID,
      priorTurns: [],
      fromNumber: "+15551234567",
      channel: "voice",
      profile: profileFor("voice"),
      callerVerified: false,
    });
    expect(onSetup).toHaveBeenCalledWith(CALL_SID);
    expect(socket.sent).toEqual([]);
  });

  it("ignores a prompt before setup", async () => {
    const { session, socket, store } = build({ script: [{ type: "text", delta: "Hi." }] });
    await session.handleMessage(prompt("hello"));
    expect(socket.sent).toEqual([]);
    expect(store.appendTurn).not.toHaveBeenCalled();
  });

  it("handles a prompt that arrives while setup is still loading the call", async () => {
    const { session, socket, store } = build({ script: [{ type: "text", delta: "Hi." }] });
    const ctx = fixtureContext();
    store.loadContext.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(ctx), 20)),
    );
    const setup = session.handleMessage(SETUP);
    const turn = session.handleMessage(prompt("hello"));
    await Promise.all([setup, turn]);
    expect(tokens(socket.sent)).toEqual(["Hi.", ""]);
  });

  it("does not start a session after the socket closes during setup", async () => {
    const { session, store, agent } = build({});
    let release: (ctx: CallWithContext) => void = () => undefined;
    store.loadContext.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const setup = session.handleMessage(SETUP);
    await session.handleClose();
    release(fixtureContext());
    await setup;
    expect(agent.create).not.toHaveBeenCalled();
  });
});

describe("RelaySession prompt", () => {
  it("speaks the emergency number in words and stores the written text", async () => {
    const { session, socket, store } = build({
      script: [{ type: "text", delta: "Leave now and call 911." }],
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("there is smoke in the hall"));
    expect(socket.sent).toEqual([
      { type: "text", token: "Leave now and call nine one one.", last: false },
      { type: "text", token: "", last: true },
    ]);
    expect(agentTurns(store).map((turn) => turn.content)).toEqual(["Leave now and call 911."]);
  });

  it("streams sentences as they complete and closes the talk cycle", async () => {
    const { session, socket, store, otel } = build({
      script: [
        { type: "text", delta: "Hello there. How can" },
        { type: "text", delta: " I help?" },
      ],
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("my sink leaks"));
    expect(socket.sent).toEqual([
      { type: "text", token: "Hello there. ", last: false },
      { type: "text", token: "How can I help?", last: false },
      { type: "text", token: "", last: true },
    ]);
    expect(store.appendTurn.mock.calls.map(([, t]) => [t.role, t.content, t.lang])).toEqual([
      ["caller", "my sink leaks", "en-US"],
      ["agent", "Hello there. How can I help?", "en-US"],
    ]);
    expect(
      await otel.histogramCount("tangerine.llm.first_token", {
        model: "claude-sonnet-5-5",
      }),
    ).toBe(1);
  });

  it("ignores partial prompts", async () => {
    const { session, socket } = build({ script: [{ type: "text", delta: "Hi." }] });
    await session.handleMessage(SETUP);
    await session.handleMessage(frame({ type: "prompt", voicePrompt: "my si", last: false }));
    expect(socket.sent).toEqual([]);
  });

  it("persists tool turns and counts them", async () => {
    const { session, store } = build({
      script: [
        {
          type: "tool",
          name: "search_documents",
          input: { query: "water heater" },
          output: [{ chunkId: "c1" }],
          isError: false,
        },
        { type: "tool", name: "lookup_resident", input: {}, output: "boom", isError: true },
        { type: "text", delta: "Found it." },
      ],
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("hot water"));
    const toolTurns = store.appendTurn.mock.calls
      .filter(([, t]) => t.role === "tool")
      .map(([, t]) => t);
    expect(toolTurns).toHaveLength(2);
    expect(toolTurns[0]).toMatchObject({
      toolName: "search_documents",
      toolInput: { query: "water heater" },
      toolOutput: [{ chunkId: "c1" }],
      durationMs: null,
    });
    expect(toolTurns[0]?.content).toContain("search_documents ok");
    expect(toolTurns[1]?.content).toContain("lookup_resident failed");
  });

  it("sends no hold phrase when a tool ran and the answer starts before the first hold time", async () => {
    const { session, socket, store } = build({
      firstHoldPhraseMs: 200,
      script: [
        {
          type: "tool",
          name: "lookup_resident",
          input: {},
          output: "Caller confirmed for unit 4B.",
          isError: false,
        },
        { wait: 80 },
        { type: "text", delta: "Done." },
      ],
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("status?"));
    expect(tokens(socket.sent)).toEqual(["Done.", ""]);
    expect(agentTurns(store)[0]?.content).toBe("Done.");
  });

  it("sends no hold phrase for a turn with no tool that answers before the first hold time", async () => {
    const { session, socket } = build({
      firstHoldPhraseMs: 200,
      script: [{ wait: 80 }, { type: "text", delta: "Done." }],
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("status?"));
    expect(tokens(socket.sent)).toEqual(["Done.", ""]);
  });

  it("says one hold phrase on a stall, one more with other words, none after, and strips both on interrupt", async () => {
    const { session, socket, agent } = build({
      firstHoldPhraseMs: 30,
      secondHoldPhraseMs: 60,
      script: [{ wait: 400 }, { type: "text", delta: "Done." }],
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("status?"));
    expect(tokens(socket.sent)).toEqual(["One moment. ", "Still working on that. ", "Done.", ""]);
    await session.handleMessage(interrupt("One moment. Still working on that. Do"));
    expect(agent.interrupted).toHaveBeenCalledWith("Do");
  });

  it("waits the second hold time after the first hold phrase before the second", async () => {
    const { session, socket } = build({
      firstHoldPhraseMs: 30,
      secondHoldPhraseMs: 300,
      script: [{ wait: 150 }, { type: "text", delta: "Done." }],
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("status?"));
    expect(tokens(socket.sent)).toEqual(["One moment. ", "Done.", ""]);
  });

  it.each([
    ["escalate_emergency", []],
    ["end_call", []],
    ["transfer_department", ["One moment. "]],
  ])("after the model starts %s first, says %j before the answer", async (tool, phrases) => {
    const { session, socket } = build({
      firstHoldPhraseMs: 30,
      secondHoldPhraseMs: 1000,
      script: [
        { type: "tool_start", names: [tool], emergencyWorkflow: false },
        { wait: 150 },
        { type: "text", delta: "Closing." },
      ] as never,
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("help"));
    expect(tokens(socket.sent)).toEqual([...phrases, "Closing.", ""]);
  });

  it("says no second hold phrase once an emergency escalation starts after the first", async () => {
    const { session, socket } = build({
      firstHoldPhraseMs: 30,
      secondHoldPhraseMs: 60,
      script: [
        { wait: 50 },
        { type: "tool_start", names: ["escalate_emergency"], emergencyWorkflow: false },
        { wait: 200 },
        { type: "text", delta: "Leave the area now." },
      ] as never,
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("there is smoke"));
    expect(tokens(socket.sent)).toEqual(["One moment. ", "Leave the area now.", ""]);
  });

  it("says no hold phrase once the answer has started", async () => {
    const { session, socket } = build({
      firstHoldPhraseMs: 60,
      secondHoldPhraseMs: 60,
      script: [
        { wait: 20 },
        { type: "text", delta: "Quick. " },
        { wait: 200 },
        { type: "text", delta: "Then slow." },
      ],
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("hi"));
    expect(tokens(socket.sent)).toEqual(["Quick. ", "Then slow.", ""]);
  });

  it("does not send a hold phrase when the first token arrived in time but the sentence completes late", async () => {
    const { session, socket, store } = build({
      firstHoldPhraseMs: 30,
      script: [
        { wait: 10 },
        { type: "text", delta: "Hi Jane, what seems to be the problem" },
        { wait: 70 },
        { type: "text", delta: "?" },
      ],
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("hi"));
    expect(tokens(socket.sent)).toEqual(["Hi Jane, what seems to be the problem?", ""]);
    expect(agentTurns(store)[0]?.content).toBe("Hi Jane, what seems to be the problem?");
  });

  it("runs one turn when two prompts arrive while a turn is still unwinding", async () => {
    const { session, socket, store, agent } = build({
      script: [
        { type: "text", delta: "Old answer. " },
        { block: 60 },
        { type: "text", delta: "Done." },
      ],
    });
    await session.handleMessage(SETUP);
    const first = session.handleMessage(prompt("one"));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    const second = session.handleMessage(prompt("two"));
    const third = session.handleMessage(prompt("three"));
    await Promise.all([first, second, third]);
    expect(agent.prompts).toEqual(["one", "three"]);
    expect(socket.sent.filter((m) => m.type === "text" && m.last)).toHaveLength(1);
    expect(tokens(socket.sent)).toEqual(["Old answer. ", "Old answer. ", "Done.", ""]);
    expect(
      store.appendTurn.mock.calls.map(([, t]) => [t.role, t.content, t.interrupted ?? false]),
    ).toEqual([
      ["caller", "one", false],
      ["agent", "Old answer. ", true],
      ["caller", "two", false],
      ["caller", "three", false],
      ["agent", "Old answer. Done.", false],
    ]);
  });

  it("continues the call when persistence fails", async () => {
    const { session, socket, store } = build({ script: [{ type: "text", delta: "Still here." }] });
    store.appendTurn.mockRejectedValue(new Error("db down"));
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("hello"));
    expect(socket.sent).toEqual([
      { type: "text", token: "Still here.", last: false },
      { type: "text", token: "", last: true },
    ]);
  });
});

describe("RelaySession interrupt", () => {
  it("aborts the in-flight turn, persists it as interrupted and sends nothing more", async () => {
    const { session, socket, store, agent } = build({
      script: [
        { type: "text", delta: "First sentence. Second" },
        { wait: 2_000 },
        { type: "text", delta: " part." },
      ],
    });
    await session.handleMessage(SETUP);
    const turn = session.handleMessage(prompt("hello"));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    await session.handleMessage(interrupt("First sen"));
    await turn;
    expect(socket.sent).toEqual([{ type: "text", token: "First sentence. ", last: false }]);
    expect(agent.interrupted).toHaveBeenCalledWith("First sen");
    expect(agentTurns(store)).toEqual([{ role: "agent", content: "First sen", interrupted: true }]);
    expect(store.truncateTurn).not.toHaveBeenCalled();
  });

  it("falls back to the streamed text when Twilio sends an empty utterance", async () => {
    const { session, socket, store, agent } = build({
      script: [{ type: "text", delta: "Hello there. " }, { wait: 2_000 }],
    });
    await session.handleMessage(SETUP);
    const turn = session.handleMessage(prompt("hello"));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    await session.handleMessage(frame({ type: "interrupt" }));
    await turn;
    expect(agent.interrupted).toHaveBeenCalledWith("Hello there. ");
    expect(agentTurns(store)[0]).toEqual({
      role: "agent",
      content: "Hello there. ",
      interrupted: true,
    });
  });

  it("truncates the persisted turn when the interrupt lands after streaming finished", async () => {
    const { session, store, agent } = build({
      script: [{ type: "text", delta: "A long answer here." }],
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("hello"));
    await session.handleMessage(interrupt("A long"));
    expect(store.truncateTurn).toHaveBeenCalledWith("turn-1", "A long", "epoch-1");
    expect(agent.interrupted).toHaveBeenCalledWith("A long");
    await session.handleMessage(interrupt("A"));
    expect(store.truncateTurn).toHaveBeenCalledTimes(1);
  });

  it("truncates the row when the interrupt lands while the agent turn is being written", async () => {
    const { session, socket, store, agent } = build({
      script: [{ type: "text", delta: "First sentence. Second sentence." }],
    });
    await session.handleMessage(SETUP);
    const release = gateAgentRow(store);
    const turn = session.handleMessage(prompt("hello"));
    await vi.waitFor(() => expect(tokens(socket.sent)).toContain(""));
    const cut = session.handleMessage(interrupt("First sen"));
    release();
    await Promise.all([turn, cut]);
    expect(agent.interrupted).toHaveBeenCalledWith("First sen");
    expect(agentTurns(store)).toHaveLength(1);
    expect(store.truncateTurn).toHaveBeenCalledWith("turn-1", "First sen", "epoch-1");
    await session.handleMessage(interrupt("First"));
    expect(store.truncateTurn).toHaveBeenCalledTimes(1);
  });

  it("keeps the hold phrase out of what the agent is told was spoken", async () => {
    const { session, socket, store, agent } = build({
      firstHoldPhraseMs: 20,
      script: [
        {
          type: "tool",
          name: "lookup_resident",
          input: {},
          output: "Caller confirmed for unit 4B.",
          isError: false,
        },
        { wait: 60 },
        { type: "text", delta: "Hi Jane, what seems" },
        { wait: 2_000 },
      ],
    });
    await session.handleMessage(SETUP);
    const turn = session.handleMessage(prompt("hi"));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    await vi.waitFor(() => expect(agent.prompts).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 60));
    await session.handleMessage(interrupt("One moment. Hi J"));
    await turn;
    expect(agent.interrupted).toHaveBeenCalledWith("Hi J");
    expect(agentTurns(store)).toEqual([
      { role: "agent", content: "One moment. Hi J", interrupted: true },
    ]);
  });

  it("strips the hold phrase for a finished turn and keeps it in the transcript", async () => {
    const { session, socket, store, agent } = build({
      firstHoldPhraseMs: 20,
      script: [
        {
          type: "tool",
          name: "lookup_resident",
          input: {},
          output: "Caller confirmed for unit 4B.",
          isError: false,
        },
        { wait: 60 },
        { type: "text", delta: "Hi Jane." },
      ],
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("hi"));
    expect(tokens(socket.sent)).toEqual(["One moment. ", "Hi Jane.", ""]);
    await session.handleMessage(interrupt("One moment. Hi"));
    expect(agent.interrupted).toHaveBeenCalledWith("Hi");
    expect(store.truncateTurn).toHaveBeenCalledWith("turn-2", "One moment. Hi", "epoch-1");
  });

  it("aborts the previous turn when a new prompt arrives mid-stream", async () => {
    const { session, socket, store } = build({
      script: [
        { type: "text", delta: "Old answer. " },
        { wait: 2_000 },
        { type: "text", delta: "Never." },
      ],
    });
    await session.handleMessage(SETUP);
    const first = session.handleMessage(prompt("one"));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    await session.handleMessage(prompt("two"));
    await first;
    const turns = store.appendTurn.mock.calls.map(([, t]) => [
      t.role,
      t.content,
      t.interrupted ?? false,
    ]);
    expect(turns).toContainEqual(["agent", "Old answer. ", true]);
    expect(turns.filter(([role]) => role === "caller")).toHaveLength(2);
  });

  it("aborts the in-flight turn on socket close", async () => {
    const { session, socket, store } = build({
      script: [{ type: "text", delta: "Hi. " }, { wait: 2_000 }, { type: "text", delta: "Bye." }],
    });
    await session.handleMessage(SETUP);
    const turn = session.handleMessage(prompt("hello"));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    await session.handleClose();
    await turn;
    expect(socket.sent).toHaveLength(1);
    expect(agentTurns(store)[0]).toMatchObject({ content: "Hi. ", interrupted: true });
  });
});

describe("RelaySession end and errors", () => {
  it("sends the apology and ends the relay when the agent throws", async () => {
    const { session, socket, store, otel } = build({
      script: [{ type: "text", delta: "Let me" }, { fail: new Error("upstream 529") }],
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("hello"));
    expect(socket.sent).toEqual([
      { type: "text", token: APOLOGY_TEXT, last: false },
      { type: "text", token: "", last: true },
      {
        type: "end",
        handoffData: JSON.stringify({ detail: "upstream 529", reason: "agent_error" }),
      },
    ]);
    expect(store.recordHandoff).toHaveBeenCalledWith(
      CALL_ID,
      "agent_error",
      {
        detail: "upstream 529",
      },
      undefined,
      "epoch-1",
    );
    expect(agentTurns(store)[0]?.content).toBe(APOLOGY_TEXT);
    expect(await otel.counter("tangerine.llm.turn.errors", { kind: "other" })).toBe(1);
    await session.handleMessage(prompt("still there?"));
    expect(socket.sent).toHaveLength(3);
  });

  it("sends end with handoffData after the text on end_call", async () => {
    const { session, socket, store } = build({
      script: [
        { type: "text", delta: "Connecting you now." },
        {
          type: "end_call",
          reason: "emergency",
          handoffData: { contact: "+15550009999", reason: "ignored" },
        },
      ],
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("there is a fire"));
    expect(socket.sent.map((m) => m.type)).toEqual(["text", "text", "end"]);
    const end = socket.sent[2];
    expect(end?.type === "end" && JSON.parse(end.handoffData ?? "")).toEqual({
      contact: "+15550009999",
      reason: "emergency",
    });
    expect(store.recordHandoff).toHaveBeenCalledWith(
      CALL_ID,
      "emergency",
      {
        contact: "+15550009999",
        reason: "ignored",
      },
      undefined,
      "epoch-1",
    );
  });

  const escalation: ScriptItem[] = [
    { type: "text", delta: "Understood. " },
    { block: 60 },
    { type: "tool", name: "escalate_emergency", input: {}, output: "logged", isError: false },
    { type: "end_call", reason: "emergency", handoffData: { workOrderId: "wo_1" } },
    { type: "text", delta: "Connecting you now." },
  ];

  it("still ends the relay when the caller interrupts while the escalation tool runs", async () => {
    const { session, socket, store } = build({ script: escalation });
    await session.handleMessage(SETUP);
    const turn = session.handleMessage(prompt("gas smell"));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    await session.handleMessage(interrupt("Under"));
    await turn;
    expect(socket.sent).toEqual([
      { type: "text", token: "Understood. ", last: false },
      { type: "end", handoffData: JSON.stringify({ workOrderId: "wo_1", reason: "emergency" }) },
    ]);
    expect(store.recordHandoff).toHaveBeenCalledWith(
      CALL_ID,
      "emergency",
      { workOrderId: "wo_1" },
      undefined,
      "epoch-1",
    );
    expect(store.appendTurn.mock.calls.map(([, t]) => [t.role, t.content])).toEqual([
      ["caller", "gas smell"],
      ["agent", "Under"],
      ["tool", "escalate_emergency ok: logged"],
    ]);
  });

  it("does not run a prompt that arrived while the aborted turn was ending the relay", async () => {
    const { session, socket, store, agent } = build({ script: escalation });
    await session.handleMessage(SETUP);
    const first = session.handleMessage(prompt("gas smell"));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    const second = session.handleMessage(prompt("hello?"));
    await Promise.all([first, second]);
    expect(agent.prompts).toEqual(["gas smell"]);
    expect(socket.sent.filter((m) => m.type === "end")).toHaveLength(1);
    expect(store.appendTurn.mock.calls.map(([, t]) => [t.role, t.content])).toContainEqual([
      "caller",
      "hello?",
    ]);
  });
});

describe("RelaySession other frames", () => {
  it("persists dtmf as a caller turn and tells the agent", async () => {
    const { session, store, agent } = build({});
    await session.handleMessage(SETUP);
    await session.handleMessage(frame({ type: "dtmf", digit: "5" }));
    expect(agent.noteDtmf).toHaveBeenCalledWith("5");
    expect(store.appendTurn).toHaveBeenCalledWith(
      CALL_ID,
      { role: "caller", content: "[DTMF 5]" },
      undefined,
      "epoch-1",
    );
  });

  it("ignores malformed and unknown frames", async () => {
    const { session, socket, store } = build({});
    await session.handleMessage(SETUP);
    await session.handleMessage("not json {");
    await session.handleMessage(frame({ type: "bogus" }));
    await session.handleMessage(frame({ type: "prompt" }));
    await session.handleMessage(frame({ type: "error", description: "tts failed" }));
    await session.handleMessage(frame({ type: "info", name: "x" }));
    expect(socket.sent).toEqual([]);
    expect(store.appendTurn).not.toHaveBeenCalled();
  });
});

describe("RelaySession identity epochs", () => {
  it("closes an idle relay after its identity epoch changes", async () => {
    const { session, store, socket } = build({});
    let epoch = "epoch-1";
    store.runWithIdentityEpoch.mockImplementation(async (_id, expected, fn) => {
      if (expected !== epoch) throw new Error("Identity epoch mismatch");
      return fn();
    });
    await session.handleMessage(SETUP);
    epoch = "epoch-2";
    await vi.waitFor(() => expect(socket.close).toHaveBeenCalled(), { timeout: 2500 });
    await session.handleClose();
  });

  it("publishes the reset line under the new epoch and discards old output", async () => {
    const { session, socket, store, agent } = build({
      script: [
        { type: "text", delta: "Unfinished private output" },
        { type: "identity_reset", epoch: "epoch-2" },
        { type: "text", delta: "Late private output." },
      ],
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("hello"));
    expect(agent.create.mock.calls[0]?.[0].identityEpoch).toBe("epoch-1");
    expect(socket.sent).toEqual([
      {
        type: "text",
        token: "Thanks for clarifying. Could you repeat what you need help with?",
        last: false,
      },
      { type: "text", token: "", last: true },
    ]);
    expect(store.runWithIdentityEpoch.mock.calls.slice(-2).map((call) => call[1])).toEqual([
      "epoch-2",
      "epoch-2",
    ]);
    expect(agentTurns(store)).toEqual([]);
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("closes a stale connection instead of publishing late output or an apology", async () => {
    const { session, socket, store } = build({
      script: [
        { block: 40 },
        { type: "text", delta: "Private output." },
        { fail: new Error("private failure") },
      ],
    });
    let epoch = "epoch-1";
    store.runWithIdentityEpoch.mockImplementation(async (_id, expected, fn) => {
      if (expected !== epoch) throw new Error("Identity epoch mismatch");
      return fn();
    });
    await session.handleMessage(SETUP);
    const response = session.handleMessage(prompt("hello"));
    await vi.waitFor(() => expect(store.appendTurn).toHaveBeenCalled(), { interval: 1 });
    epoch = "epoch-2";
    await response;
    expect(socket.sent).toEqual([]);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(agentTurns(store)).toEqual([]);
    expect(store.recordHandoff).not.toHaveBeenCalled();
  });

  it("fences a delayed hold phrase and another connection after an identity switch", async () => {
    const first = build({
      firstHoldPhraseMs: 20,
      script: [
        { type: "tool", name: "lookup", input: {}, output: "ok", isError: false },
        { block: 80 },
      ],
    });
    const second = build({ script: [{ block: 40 }, { fail: new Error("private failure") }] });
    let epoch = "epoch-1";
    for (const store of [first.store, second.store]) {
      store.runWithIdentityEpoch.mockImplementation(async (_id, expected, fn) => {
        if (expected !== epoch) throw new Error("Identity epoch mismatch");
        return fn();
      });
    }
    await Promise.all([first.session.handleMessage(SETUP), second.session.handleMessage(SETUP)]);
    const responses = [
      first.session.handleMessage(prompt("one")),
      second.session.handleMessage(prompt("two")),
    ];
    await vi.waitFor(
      () =>
        expect(first.store.appendTurn.mock.calls.some(([, turn]) => turn.role === "tool")).toBe(
          true,
        ),
      { interval: 1 },
    );
    epoch = "epoch-2";
    await Promise.all(responses);
    for (const { socket, store } of [first, second]) {
      expect(socket.sent).toEqual([]);
      expect(socket.close).toHaveBeenCalledOnce();
      expect(agentTurns(store)).toEqual([]);
      expect(store.recordHandoff).not.toHaveBeenCalled();
    }
  });

  it("rejects a stale interruption without changing agent history or truncating a turn", async () => {
    const { session, socket, store, agent } = build({
      script: [{ type: "text", delta: "Hello there." }],
    });
    let epoch = "epoch-1";
    store.runWithIdentityEpoch.mockImplementation(async (_id, expected, fn) => {
      if (expected !== epoch) throw new Error("Identity epoch mismatch");
      return fn();
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("hello"));
    epoch = "epoch-2";
    await session.handleMessage(interrupt("Hello"));
    expect(agent.interrupted).not.toHaveBeenCalled();
    expect(store.truncateTurn).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledOnce();
  });
});

describe("RelaySession secrets and side effects", () => {
  it("never logs the per-call token, accepted or rejected", async () => {
    const lines: string[] = [];
    const capture = pino({ level: "trace" }, { write: (line: string) => lines.push(line) });
    const valid = mintRelayToken(SECRET, CALL_ID, CALL_SID);
    const forged = mintRelayToken("other_secret", CALL_ID, CALL_SID);
    const accepted = build({ log: capture, script: [{ type: "text", delta: "Hi." }] });
    await accepted.session.handleMessage(SETUP);
    await accepted.session.handleMessage(prompt("hello"));
    await accepted.session.handleClose();
    const rejected = build({ log: capture });
    await rejected.session.handleMessage(
      frame({ ...SETUP_BODY, customParameters: { callId: CALL_ID, token: forged } }),
    );
    expect(accepted.session.callId).toBe(CALL_ID);
    expect(rejected.socket.close).toHaveBeenCalledOnce();
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((line) => line.includes(valid) || line.includes(forged))).toEqual([]);
  });

  it("hands the agent no caller-ID attributed resident before lookup confirms one", async () => {
    const base = fixtureContext({ residentId: "resident-1", unitId: "unit-1" });
    const ctx: CallWithContext = {
      ...base,
      resident: { id: "resident-1", name: "Marcus Bell" } as CallWithContext["resident"],
      unit: { id: "unit-1", label: "5D" } as CallWithContext["unit"],
    };
    const { session, agent } = build({ ctx });
    await session.handleMessage(SETUP);
    expect(agent.create.mock.calls[0]?.[0]).toMatchObject({
      resident: null,
      unit: null,
      openWorkOrders: [],
      callerVerified: false,
    });
  });

  it("keeps the call going when the recording request fails", async () => {
    const failing = {
      calls: () => ({
        recordings: {
          create: async () => {
            throw new Error("twilio 500");
          },
        },
      }),
    } as unknown as Twilio;
    const deps = {
      twilio: failing,
      config: { PUBLIC_BASE_URL: "https://tangerine.example.test" } as Deps["config"],
      log,
    };
    await expect(startRecording(deps, CALL_SID)).resolves.toBeUndefined();
    const { session, socket } = build({
      onSetup: (callSid) => startRecording(deps, callSid),
      script: [{ type: "text", delta: "Hi." }],
    });
    await session.handleMessage(SETUP);
    await session.handleMessage(prompt("hello"));
    expect(tokens(socket.sent)).toEqual(["Hi.", ""]);
  });
});

describe("scripted agent", () => {
  it("stops text once the signal fires but still hands over tool and end_call events", async () => {
    const tool: AgentEvent = {
      type: "tool",
      name: "create_work_order",
      input: {},
      output: "ok",
      isError: false,
    };
    const end: AgentEvent = { type: "end_call", reason: "resolved", handoffData: {} };
    const { factory } = scriptedAgent([
      { type: "text", delta: "Filing it. " },
      tool,
      end,
      { type: "text", delta: "Anything else?" },
    ]);
    const agent = factory.create({} as CallContext, pino({ level: "silent" }));
    const controller = new AbortController();
    const events: AgentEvent[] = [];
    for await (const event of agent.respond("my sink leaks", { signal: controller.signal })) {
      events.push(event);
      if (event.type === "text") controller.abort();
    }
    expect(events.map((event) => event.type)).toEqual(["text", "tool", "end_call"]);
  });
});
