import { getExampleNumber } from "libphonenumber-js/max";
import examples from "libphonenumber-js/mobile/examples";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModelProvider, type ModelRequestHooks } from "../../src/agent/providers.js";
import { RoutingSafetyError } from "../../src/agent/routing-safety-error.js";
import type { CallContext, VoiceAgentFactory } from "../../src/agent/types.js";
import { type ClaudeVoiceAgentDeps, ClaudeVoiceAgentFactory } from "../../src/agent/voice-agent.js";
import type { CallStore } from "../../src/calls/store.js";
import { retellHistoryBoundary } from "../../src/channels/history-boundary.js";
import { resolveLineRevision } from "../../src/lines/config.js";
import { RetellSession } from "../../src/retell/session.js";

function fixture(
  open: boolean,
  allowed: boolean,
  check: (
    callerStatements: readonly string[],
    signal: AbortSignal,
    hooks?: ModelRequestHooks,
  ) => Promise<boolean> = async () => false,
  emitTransfer = true,
  emergencyStatement = "A pipe burst and water is rising.",
  beginHandoff: () => Promise<boolean> = async () => true,
  responseTimeoutMs = 30_000,
  initialAnswer = "Yes",
  modelEmergency = false,
  log = pino({ level: "silent" }),
  sessionOptions: {
    firstHoldPhraseMs?: number;
    secondHoldPhraseMs?: number;
    emergencyDelayMs?: number;
    emergencyTool?: boolean;
    emergencyWorkflow?: boolean;
    emergencyWorkflowDelayMs?: number;
    textDelayMs?: number;
    workflowTool?: boolean;
  } = {},
) {
  const number = getExampleNumber("US", examples)?.number;
  if (!number) throw new Error("Missing example number");
  const call = {
    id: "call",
    orgId: "org",
    propertyId: "property",
    status: "in_progress",
    handoffReason: null as string | null,
    handoffData: null as Record<string, unknown> | null,
    startedAt: new Date(),
    historyBoundary: JSON.stringify(
      retellHistoryBoundary([{ role: "user", content: emergencyStatement }], []),
    ),
    sessionConfigSnapshot: JSON.stringify({
      kind: "configured",
      revision: {
        ...resolveLineRevision(undefined, "property"),
        routing: { departments: [{ id: "leasing", label: "Leasing office", number }] },
      },
    }),
  };
  const send = vi.fn();
  let inEmergency = false;
  const store = {
    syncRetellTranscript: vi.fn(async () => true),
    runWithIdentityEpoch: vi.fn(async (_id: string, _epoch: string, fn: () => void) => fn()),
    loadContext: vi.fn(async () => ({
      call,
      property: {},
      resident: null,
      unit: null,
      openWorkOrders: [],
    })),
    findById: vi.fn(async () => call),
    routingDecision: vi.fn(async () =>
      inEmergency
        ? null
        : {
            open,
            department: { id: "leasing", label: "Leasing office", number: "+15555550123" },
            snapshot: "snapshot",
            call,
          },
    ),
    beginRoutingHandoff: vi.fn(beginHandoff),
    cancelUnsentRoutingHandoff: vi.fn(async () => {}),
    routeToEmergency: vi.fn(async () => {
      inEmergency = true;
      return { epoch: "epoch" };
    }),
    recordHandoff: vi.fn(async (_id: string, reason: string, data: Record<string, unknown>) => {
      call.handoffReason = reason;
      call.handoffData = data;
    }),
    listTurns: vi.fn(async () => []),
    appendTurn: vi.fn(async () => {}),
    isEmergencyWorkflow: vi.fn(async () => {
      if (sessionOptions.emergencyWorkflowDelayMs)
        await new Promise((resolve) =>
          setTimeout(resolve, sessionOptions.emergencyWorkflowDelayMs),
        );
      return sessionOptions.emergencyWorkflow ?? false;
    }),
  };
  let created = 0;
  const contexts: CallContext[] = [];
  const classify = vi.fn(check);
  const counter = { add: vi.fn() };
  const session = new RetellSession({
    callId: "call",
    configured: true,
    identityEpoch: "epoch",
    providerCallId: "provider",
    socket: { send, close: vi.fn() },
    store: store as unknown as CallStore,
    factory: {
      classifyRoutingEmergency: classify,
      create: (context: CallContext) => {
        contexts.push(context);
        return {
          respond: async function* () {
            if (modelEmergency)
              yield {
                type: "end_call" as const,
                reason: "emergency" as const,
                handoffData: { emergencyType: "fire" },
              };
            else if (++created === 1 && emitTransfer && !inEmergency)
              yield {
                type: "end_call" as const,
                reason: "routing_transfer" as const,
                handoffData: {},
              };
            else if (!emitTransfer) {
              if (sessionOptions.workflowTool)
                yield {
                  type: "tool" as const,
                  name: "lookup_resident",
                  input: {},
                  output: "found",
                  isError: false,
                };
              if (sessionOptions.textDelayMs)
                await new Promise((resolve) => setTimeout(resolve, sessionOptions.textDelayMs));
              yield { type: "text" as const, delta: "How can I help?" };
            } else {
              if (sessionOptions.emergencyDelayMs)
                await new Promise((resolve) =>
                  setTimeout(resolve, sessionOptions.emergencyDelayMs),
                );
              if (sessionOptions.emergencyTool)
                yield {
                  type: "tool" as const,
                  name: "escalate_emergency",
                  input: {},
                  output: "logged",
                  isError: false,
                };
              yield {
                type: "end_call" as const,
                reason: "emergency" as const,
                handoffData: {
                  emergencyType: context.priorTurns.some((turn) => /fire/i.test(turn.content))
                    ? "fire"
                    : "property",
                },
              };
            }
          },
          interrupted: vi.fn(),
          noteDtmf: vi.fn(),
        };
      },
    } as unknown as VoiceAgentFactory,
    log,
    destinationAllowed: async () => allowed,
    routingSafetyCounter: counter,
    responseTimeoutMs,
    ...(sessionOptions.firstHoldPhraseMs
      ? { firstHoldPhraseMs: sessionOptions.firstHoldPhraseMs }
      : {}),
    ...(sessionOptions.secondHoldPhraseMs
      ? { secondHoldPhraseMs: sessionOptions.secondHoldPhraseMs }
      : {}),
  });
  session.receive(
    JSON.stringify({
      interaction_type: "response_required",
      response_id: 1,
      transcript: [
        { role: "user", content: emergencyStatement },
        { role: "agent", content: "Would you like me to connect you to Leasing office?" },
        { role: "user", content: initialAnswer },
      ],
    }),
  );
  return { session, send, store, classify, counter, contexts };
}

describe("Retell routing", () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each(["openai", "openrouter"] as const)(
    "fails closed on incomplete %s adapter responses",
    async (name) => {
      for (const [finish, reason] of [
        ["unexpected", "unknown_stop"],
        ["length", "max_tokens"],
      ]) {
        vi.stubGlobal(
          "fetch",
          vi.fn().mockResolvedValue(
            new Response(
              JSON.stringify({
                choices: [{ finish_reason: finish, message: { content: '{"emergency":false}' } }],
              }),
            ),
          ),
        );
        const provider = createModelProvider({
          TANGERINE_LLM_PROVIDER: name,
          OPENAI_API_KEY: "test",
          OPENROUTER_API_KEY: "test",
        });
        const factory = new ClaudeVoiceAgentFactory({
          provider,
          model: "test",
        } as ClaudeVoiceAgentDeps);
        const lines: string[] = [];
        const log = pino({}, { write: (line: string) => lines.push(line) });
        const { session, send, store } = fixture(
          true,
          true,
          (statements, signal) => factory.classifyRoutingEmergency(statements, signal),
          true,
          "private caller statement",
          undefined,
          30_000,
          "Yes",
          false,
          log,
        );
        await vi.waitFor(() =>
          expect(send).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining("take a message") }),
          ),
        );
        expect(store.beginRoutingHandoff).not.toHaveBeenCalled();
        expect(lines.map((line) => JSON.parse(line))).toContainEqual(
          expect.objectContaining({ callId: "call", reason }),
        );
        await session.drain();
      }
    },
  );
  it.each(["No.", "No thanks, I'll leave a message", "not yet", "Wait, I have a question first"])(
    "lets the model respond to a decline: %s",
    async (answer) => {
      const { session, send, store, classify, contexts } = fixture(
        true,
        true,
        async () => false,
        false,
        "Earlier speech",
        undefined,
        30_000,
        answer,
      );
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith(expect.objectContaining({ content: "How can I help?" })),
      );
      expect(contexts).toHaveLength(1);
      expect(store.beginRoutingHandoff).not.toHaveBeenCalled();
      expect(classify).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalledWith(
        expect.objectContaining({ content: "Should I connect you to Leasing office, yes or no?" }),
      );
      await session.drain();
    },
  );
  it("lets the model handle a declined transfer that reports a fire", async () => {
    const { session, send, store, classify, contexts } = fixture(
      true,
      true,
      async () => false,
      true,
      "Earlier speech",
      undefined,
      30_000,
      "Yes, but there is a fire",
      true,
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining("nine one one") }),
      ),
    );
    expect(contexts).toHaveLength(1);
    expect(store.recordHandoff).toHaveBeenCalledWith(
      "call",
      "emergency",
      { emergencyType: "fire" },
      undefined,
      "epoch",
    );
    expect(store.beginRoutingHandoff).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith(
      expect.objectContaining({ content: "Should I connect you to Leasing office, yes or no?" }),
    );
    await session.drain();
  });
  it.each(["yes, let's do that", "uh huh", "I guess so", ""])(
    "clarifies an unclear answer once, then offers a message: %j",
    async (answer) => {
      const { session, send, store, classify } = fixture(
        true,
        true,
        async () => false,
        true,
        "Earlier speech",
        undefined,
        30_000,
        answer,
      );
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({
            content: "Should I connect you to Leasing office, yes or no?",
          }),
        ),
      );
      session.receive(
        JSON.stringify({
          interaction_type: "response_required",
          response_id: 2,
          transcript: [
            { role: "user", content: "Earlier speech" },
            { role: "agent", content: "Would you like me to connect you to Leasing office?" },
            { role: "user", content: answer },
            { role: "agent", content: "Should I connect you to Leasing office, yes or no?" },
            { role: "user", content: "I guess so" },
          ],
        }),
      );
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({ content: "I can take a message for the office." }),
        ),
      );
      expect(store.beginRoutingHandoff).not.toHaveBeenCalled();
      expect(classify).toHaveBeenCalledTimes(2);
      await session.drain();
    },
  );
  it("handles an emergency before clarifying an unclear answer", async () => {
    const { session, send, store } = fixture(
      true,
      true,
      async () => true,
      true,
      "There is a fire.",
      undefined,
      30_000,
      "Maybe",
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining("nine one one") }),
      ),
    );
    expect(store.routeToEmergency).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalledWith(
      expect.objectContaining({ content: "Should I connect you to Leasing office, yes or no?" }),
    );
    await session.drain();
  });
  it("allows a clear affirmative after clarification", async () => {
    const { session, send, store } = fixture(
      true,
      true,
      async () => false,
      true,
      "Earlier speech",
      undefined,
      30_000,
      "yes, let's do that",
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ content: "Should I connect you to Leasing office, yes or no?" }),
      ),
    );
    session.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 2,
        transcript: [
          { role: "user", content: "Earlier speech" },
          { role: "agent", content: "Would you like me to connect you to Leasing office?" },
          { role: "user", content: "yes, let's do that" },
          { role: "agent", content: "Should I connect you to Leasing office, yes or no?" },
          { role: "user", content: "yes" },
        ],
      }),
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ transfer_number: "+15555550123" }),
      ),
    );
    expect(store.beginRoutingHandoff).toHaveBeenCalledOnce();
    await session.drain();
  });
  it("does not clarify again if the original offer is repeated", async () => {
    const { session, send } = fixture(
      true,
      true,
      async () => false,
      true,
      "Earlier speech",
      undefined,
      30_000,
      "Maybe",
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ content: "Should I connect you to Leasing office, yes or no?" }),
      ),
    );
    session.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 2,
        transcript: [
          { role: "agent", content: "Would you like me to connect you to Leasing office?" },
          { role: "user", content: "Maybe" },
          { role: "agent", content: "Should I connect you to Leasing office, yes or no?" },
          { role: "user", content: "I guess so" },
          { role: "agent", content: "Would you like me to connect you to Leasing office?" },
          { role: "user", content: "Maybe" },
        ],
      }),
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ content: "I can take a message for the office." }),
      ),
    );
    await session.drain();
  });
  it("logs how long each transfer check took and when its first byte came, once per check, without caller content", async () => {
    const lines: string[] = [];
    const log = pino({}, { write: (line: string) => lines.push(line) });
    const { session, send } = fixture(
      true,
      true,
      async (_statements, _signal, hooks) => {
        hooks?.onRequest?.();
        hooks?.onRequest?.();
        await new Promise((resolve) => setTimeout(resolve, 20));
        hooks?.onResponse?.();
        await new Promise((resolve) => setTimeout(resolve, 200));
        hooks?.onResponse?.();
        return false;
      },
      true,
      "private caller statement",
      undefined,
      30_000,
      "Yes",
      false,
      log,
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ transfer_number: "+15555550123" }),
      ),
    );
    await session.drain();
    const records = lines.map((line) => JSON.parse(line));
    expect(records).toContainEqual(
      expect.objectContaining({
        msg: "routing emergency check finished",
        callId: "call",
        responseId: 1,
        result: "clear",
        ms: expect.any(Number),
        atMs: expect.any(Number),
        retries: 1,
        firstByteMs: expect.any(Number),
      }),
    );
    const settled = records.filter((record) => record.msg === "routing emergency check settled");
    expect(settled).toEqual([
      expect.objectContaining({
        responseId: 1,
        result: "clear",
        retries: 1,
        firstByteMs: expect.any(Number),
      }),
    ]);
    expect(settled[0].firstByteMs).toBeGreaterThanOrEqual(15);
    expect(settled[0].firstByteMs).toBeLessThan(200);
    expect(records).toContainEqual(
      expect.objectContaining({
        msg: "routing transfer checks finished",
        responseId: 1,
        routeMs: expect.any(Number),
        destinationMs: expect.any(Number),
        refreshMs: expect.any(Number),
        allowed: true,
      }),
    );
    expect(records).toContainEqual(
      expect.objectContaining({ msg: "response completed", responseId: 1, transfer: true }),
    );
    expect(lines.join(" ")).not.toContain("private caller statement");
  });
  it("says no time-based phrase in the emergency workflow a routing check found", async () => {
    const { session, send } = fixture(
      true,
      true,
      async () => true,
      true,
      "A pipe burst and water is rising.",
      undefined,
      30_000,
      "Yes",
      false,
      pino({ level: "silent" }),
      { firstHoldPhraseMs: 20, secondHoldPhraseMs: 20, emergencyDelayMs: 150 },
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ content_complete: true })),
    );
    await session.drain();
    const contents = send.mock.calls.map(([message]) => message.content);
    expect(contents).not.toContain("One moment. ");
    expect(contents).not.toContain("Still working on that. ");
  });
  it("says no time-based phrase ahead of the safety instruction while the emergency turn loads", async () => {
    const { session, send, store } = fixture(
      true,
      true,
      async () => true,
      true,
      "A pipe burst and water is rising.",
      undefined,
      30_000,
      "Yes",
      false,
      pino({ level: "silent" }),
      { firstHoldPhraseMs: 20, secondHoldPhraseMs: 20, emergencyTool: true },
    );
    const load = store.loadContext.getMockImplementation();
    if (!load) throw new Error("loadContext has no implementation");
    store.loadContext.mockImplementation(async () => {
      if (store.routeToEmergency.mock.calls.length > 0)
        await new Promise((resolve) => setTimeout(resolve, 120));
      return load();
    });
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ content_complete: true })),
    );
    await session.drain();
    const contents = send.mock.calls.map(([message]) => message.content);
    expect(contents).not.toContain("One moment. ");
    expect(contents).not.toContain("Still working on that. ");
    expect(store.routeToEmergency).toHaveBeenCalledOnce();
  });
  it("says no time-based phrase on a later turn of a call already in the emergency workflow", async () => {
    const { session, send, store } = fixture(
      true,
      true,
      async () => false,
      false,
      "A pipe burst and water is rising.",
      undefined,
      30_000,
      "Yes",
      false,
      pino({ level: "silent" }),
      { firstHoldPhraseMs: 20, secondHoldPhraseMs: 20, emergencyWorkflow: true, textDelayMs: 150 },
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ content_complete: true })),
    );
    await session.drain();
    const contents = send.mock.calls.map(([message]) => message.content);
    expect(store.isEmergencyWorkflow).toHaveBeenCalled();
    expect(store.routeToEmergency).not.toHaveBeenCalled();
    expect(contents).toContain("How can I help?");
    expect(contents).not.toContain("One moment. ");
    expect(contents).not.toContain("Still working on that. ");
  });
  it("says no hold phrase after a tool result on a later emergency workflow turn", async () => {
    const { session, send } = fixture(
      true,
      true,
      async () => false,
      false,
      "A pipe burst and water is rising.",
      undefined,
      30_000,
      "Yes",
      false,
      pino({ level: "silent" }),
      {
        firstHoldPhraseMs: 20,
        secondHoldPhraseMs: 20,
        emergencyWorkflow: true,
        workflowTool: true,
        textDelayMs: 150,
      },
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ content_complete: true })),
    );
    await session.drain();
    const contents = send.mock.calls.map(([message]) => message.content);
    expect(contents).not.toContain("One moment. ");
    expect(contents).not.toContain("Still working on that. ");
  });
  it("says no time-based phrase on a transfer whose routing check finds an emergency after a slow check and load", async () => {
    const { session, send, store } = fixture(
      true,
      true,
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return true;
      },
      true,
      "A pipe burst and water is rising.",
      undefined,
      30_000,
      "Yes",
      false,
      pino({ level: "silent" }),
      { firstHoldPhraseMs: 100, secondHoldPhraseMs: 20 },
    );
    const load = store.loadContext.getMockImplementation();
    if (!load) throw new Error("loadContext has no implementation");
    store.loadContext.mockImplementation(async () => {
      if (store.routeToEmergency.mock.calls.length > 0)
        await new Promise((resolve) => setTimeout(resolve, 120));
      return load();
    });
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ content_complete: true })),
    );
    await session.drain();
    const contents = send.mock.calls.map(([message]) => message.content);
    expect(store.routeToEmergency).toHaveBeenCalledOnce();
    expect(contents).not.toContain("One moment. ");
    expect(contents).not.toContain("Still working on that. ");
  });
  it("says no time-based phrase on a later emergency workflow turn whose context loads slowly", async () => {
    const { session, send, store } = fixture(
      true,
      true,
      async () => false,
      false,
      "A pipe burst and water is rising.",
      undefined,
      30_000,
      "Yes",
      false,
      pino({ level: "silent" }),
      { firstHoldPhraseMs: 20, secondHoldPhraseMs: 20, emergencyWorkflow: true },
    );
    const load = store.loadContext.getMockImplementation();
    if (!load) throw new Error("loadContext has no implementation");
    store.loadContext.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return load();
    });
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ content_complete: true })),
    );
    await session.drain();
    const contents = send.mock.calls.map(([message]) => message.content);
    expect(contents).toContain("How can I help?");
    expect(contents).not.toContain("One moment. ");
    expect(contents).not.toContain("Still working on that. ");
  });
  it("waits for a slow emergency workflow read before it says a hold phrase", async () => {
    const { session, send } = fixture(
      true,
      true,
      async () => false,
      false,
      "A pipe burst and water is rising.",
      undefined,
      30_000,
      "Yes",
      false,
      pino({ level: "silent" }),
      {
        firstHoldPhraseMs: 20,
        secondHoldPhraseMs: 20,
        emergencyWorkflow: true,
        emergencyWorkflowDelayMs: 120,
      },
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ content_complete: true })),
    );
    await session.drain();
    const contents = send.mock.calls.map(([message]) => message.content);
    expect(contents).toContain("How can I help?");
    expect(contents).not.toContain("One moment. ");
    expect(contents).not.toContain("Still working on that. ");
  });
  it("still covers a slow context load with a hold phrase outside the emergency workflow", async () => {
    const { session, send, store } = fixture(
      true,
      true,
      async () => false,
      false,
      "A pipe burst and water is rising.",
      undefined,
      30_000,
      "Yes",
      false,
      pino({ level: "silent" }),
      { firstHoldPhraseMs: 20, secondHoldPhraseMs: 20, emergencyWorkflow: false },
    );
    const load = store.loadContext.getMockImplementation();
    if (!load) throw new Error("loadContext has no implementation");
    store.loadContext.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return load();
    });
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ content_complete: true })),
    );
    await session.drain();
    const contents = send.mock.calls.map(([message]) => message.content);
    expect(contents).toContain("How can I help?");
    expect(contents).toContain("One moment. ");
  });
  it("announces the configured department and transfers when allowed", async () => {
    const { session, send, store, contexts } = fixture(true, true);
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          transfer_number: "+15555550123",
          content: "Connecting you to Leasing office now.",
          show_transferee_as_caller: false,
        }),
      ),
    );
    expect(store.beginRoutingHandoff).toHaveBeenCalledOnce();
    expect(contexts[0]?.priorTurns.some((turn) => turn.content.includes("pipe burst"))).toBe(false);
    await session.drain();
  });
  it.each([
    [false, true],
    [true, false],
  ])("offers a message when hours or destination disallow transfer", async (open, allowed) => {
    const { session, send, store } = fixture(open, allowed);
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining("take a message") }),
      ),
    );
    expect(store.beginRoutingHandoff).not.toHaveBeenCalled();
    await session.drain();
  });
  it("passes earlier property emergency speech only to the emergency workflow", async () => {
    const { session, send, store, classify, counter, contexts } = fixture(
      true,
      true,
      async () => true,
    );
    await vi.waitFor(() => expect(store.routeToEmergency).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining("number") }),
      ),
    );
    expect(classify).toHaveBeenCalledOnce();
    expect(classify.mock.calls[0]?.[0]).toEqual(["A pipe burst and water is rising.", "Yes"]);
    expect(contexts[0]?.priorTurns.some((turn) => turn.content.includes("pipe burst"))).toBe(false);
    expect(contexts[1]?.priorTurns.some((turn) => turn.content.includes("pipe burst"))).toBe(true);
    expect(contexts[1]?.priorToolTurns).toEqual([]);
    expect(contexts[1]?.callerVerified).toBe(false);
    expect(counter.add).toHaveBeenCalledWith(1, { result: "emergency" });
    expect(store.beginRoutingHandoff).not.toHaveBeenCalled();
    await session.drain();
  });
  it("takes the life-safety branch for earlier fire speech", async () => {
    const { session, send, contexts } = fixture(
      true,
      true,
      async () => true,
      true,
      "There is a fire.",
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining("nine one one") }),
      ),
    );
    expect(contexts[1]?.priorTurns.some((turn) => turn.content === "There is a fire.")).toBe(true);
    await session.drain();
  });
  it.each([
    [false, true],
    [true, false],
  ])(
    "prioritizes an earlier emergency when the department is closed or disallowed",
    async (open, allowed) => {
      const { session, send, classify, store } = fixture(
        open,
        allowed,
        async () => true,
        true,
        "There is a fire.",
      );
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({ content: expect.stringContaining("nine one one") }),
        ),
      );
      expect(classify).toHaveBeenCalledOnce();
      expect(store.beginRoutingHandoff).not.toHaveBeenCalled();
      await session.drain();
    },
  );
  it("offers a message if the safety check errors", async () => {
    const { session, send, store, counter } = fixture(true, true, async () => {
      throw new Error("failed");
    });
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining("take a message") }),
      ),
    );
    expect(store.beginRoutingHandoff).not.toHaveBeenCalled();
    expect(counter.add).toHaveBeenCalledWith(1, { result: "error" });
    await session.drain();
  });
  it.each([
    "provider_error",
    "wrong_shape",
    "max_tokens",
    "not_json",
    "refusal",
    "unknown_stop",
  ] as const)(
    "logs a categorical %s failure without caller content and refuses transfer",
    async (reason) => {
      const lines: string[] = [];
      const log = pino({}, { write: (line: string) => lines.push(line) });
      const { session, send, store } = fixture(
        true,
        true,
        async () => {
          throw new RoutingSafetyError(reason);
        },
        true,
        "private caller statement",
        undefined,
        30_000,
        "Yes",
        false,
        log,
      );
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({ content: expect.stringContaining("take a message") }),
        ),
      );
      expect(store.beginRoutingHandoff).not.toHaveBeenCalled();
      expect(lines.map((line) => JSON.parse(line))).toContainEqual(
        expect.objectContaining({ callId: "call", reason }),
      );
      expect(lines.join(" ")).not.toContain("private caller statement");
      await session.drain();
    },
  );
  it("classifies non-boolean results as wrong shape and refuses transfer", async () => {
    const lines: string[] = [];
    const log = pino({}, { write: (line: string) => lines.push(line) });
    const { session, send, store } = fixture(
      true,
      true,
      async () => "false" as unknown as boolean,
      true,
      "private caller statement",
      undefined,
      30_000,
      "Yes",
      false,
      log,
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining("take a message") }),
      ),
    );
    expect(store.beginRoutingHandoff).not.toHaveBeenCalled();
    expect(lines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ callId: "call", reason: "wrong_shape" }),
    );
    expect(lines.join(" ")).not.toContain("private caller statement");
    await session.drain();
  });
  it("cancels an unsent handoff if the response times out during its transaction", async () => {
    let release: (value: boolean) => void = () => {};
    const pending = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const { session, send, store } = fixture(
      true,
      true,
      async () => false,
      true,
      undefined,
      () => pending,
      20,
    );
    await vi.waitFor(() => expect(store.beginRoutingHandoff).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining("trouble") }),
      ),
    );
    release(true);
    await vi.waitFor(() => expect(store.cancelUnsentRoutingHandoff).toHaveBeenCalledOnce());
    expect(send).not.toHaveBeenCalledWith(
      expect.objectContaining({ transfer_number: expect.anything() }),
    );
    await session.drain();
  });
  it("offers a message after a safety check timeout", async () => {
    const { session, send, store, counter } = fixture(true, true, () => new Promise(() => {}));
    await vi.waitFor(
      () =>
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({ content: expect.stringContaining("take a message") }),
        ),
      { timeout: 4500 },
    );
    expect(store.beginRoutingHandoff).not.toHaveBeenCalled();
    expect(counter.add).toHaveBeenCalledWith(1, { result: "timeout" });
    await session.drain();
  });
  it("does not run the safety check in a workflow that cannot route", async () => {
    const { session, send, classify, store } = fixture(true, true, async () => false, false);
    store.routingDecision.mockResolvedValue(null);
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ content: "How can I help?" })),
    );
    expect(classify).not.toHaveBeenCalled();
    await session.drain();
  });
  it("starts the safety check when an agreed offer arrives, before the model asks to transfer", async () => {
    const order: string[] = [];
    const agents: { count: number } = { count: 0 };
    const { session, send, store, contexts } = fixture(true, true, async () => {
      order.push(agents.count === 0 ? "check started before the model" : "check started late");
      await new Promise((resolve) => setTimeout(resolve, 50));
      order.push("check finished");
      return false;
    });
    Object.defineProperty(agents, "count", { get: () => contexts.length });
    store.beginRoutingHandoff.mockImplementation(async () => {
      order.push("handoff");
      return true;
    });
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ transfer_number: "+15555550123" }),
      ),
    );
    expect(order).toEqual(["check started before the model", "check finished", "handoff"]);
    await session.drain();
  });
  it("runs the early check for an agreed offer but lets the model's answer stand when it does not transfer", async () => {
    const { session, send, classify, counter, store } = fixture(
      true,
      true,
      async () => false,
      false,
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ content: "How can I help?" })),
    );
    await session.drain();
    expect(classify).toHaveBeenCalledOnce();
    expect(counter.add).not.toHaveBeenCalled();
    expect(store.beginRoutingHandoff).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("take a message") }),
    );
  });
  it("answers normally when the read that would start the early check fails", async () => {
    const { session, send, classify, store } = fixture(true, true, async () => false, false);
    store.routingDecision.mockRejectedValueOnce(new Error("database unavailable"));
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ content: "How can I help?" })),
    );
    await session.drain();
    expect(classify).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("trouble") }),
    );
  });
  it("transfers on the second request's clear answer when the first request is slow", async () => {
    const lines: string[] = [];
    let requests = 0;
    const { session, send, classify } = fixture(
      true,
      true,
      (_statements, signal) =>
        new Promise<boolean>((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          if (++requests === 2) setTimeout(() => resolve(false), 50);
        }),
      true,
      "private caller statement",
      undefined,
      30_000,
      "Yes",
      false,
      pino({}, { write: (line: string) => lines.push(line) }),
    );
    await vi.waitFor(
      () =>
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({ transfer_number: "+15555550123" }),
        ),
      { timeout: 5000 },
    );
    expect(classify).toHaveBeenCalledTimes(2);
    expect(lines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        msg: "routing emergency check finished",
        result: "clear",
        hedged: true,
        answeredBy: 2,
      }),
    );
    expect(lines.join(" ")).not.toContain("private caller statement");
    await session.drain();
  });
  it("refuses the transfer at 3 s when both requests of an early check are slow", async () => {
    const { session, send, store, classify, counter } = fixture(
      true,
      true,
      (_statements, signal) =>
        new Promise<boolean>((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
        ),
    );
    await vi.waitFor(
      () =>
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({ content: expect.stringContaining("take a message") }),
        ),
      { timeout: 5000 },
    );
    expect(classify).toHaveBeenCalledTimes(2);
    expect(store.beginRoutingHandoff).not.toHaveBeenCalled();
    expect(counter.add).toHaveBeenCalledWith(1, { result: "timeout" });
    await session.drain();
  }, 10_000);
  it("cancels an early check and never transfers when a newer request aborts the turn", async () => {
    let checkSignal: AbortSignal | undefined;
    const { session, send, store } = fixture(
      true,
      true,
      (_statements, signal) => {
        checkSignal = signal;
        return new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300));
      },
      true,
    );
    await vi.waitFor(() => expect(checkSignal).toBeDefined());
    session.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 2,
        transcript: [{ role: "user", content: "Actually, never mind." }],
      }),
    );
    await vi.waitFor(() => expect(checkSignal?.aborted).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(store.beginRoutingHandoff).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith(
      expect.objectContaining({ response_id: 1, transfer_number: expect.anything() }),
    );
    await session.drain();
  });
});
