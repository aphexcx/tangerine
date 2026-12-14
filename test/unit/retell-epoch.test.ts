import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import type { VoiceAgentFactory } from "../../src/agent/types.js";
import type { CallStore } from "../../src/calls/store.js";
import { retellHistoryBoundary } from "../../src/channels/history-boundary.js";
import { resolveLineRevision } from "../../src/lines/config.js";
import { RetellSession } from "../../src/retell/session.js";

describe("Retell identity epochs", () => {
  it.each([
    ["response_required", [{ role: "user", content: "My sink leaks" }], [], "My sink leaks"],
    [
      "response_required",
      [{ role: "agent", content: "How can I help?" }],
      ["How can I help?"],
      "[Continue briefly from the spoken transcript.]",
    ],
    [
      "reminder_required",
      [{ role: "user", content: "My sink leaks" }],
      ["My sink leaks"],
      "[The caller has gone quiet. Check in briefly; do not repeat completed actions.]",
    ],
  ])(
    "preserves legacy history for %s with %j",
    async (interaction, transcript, expectedPrior, expectedText) => {
      const respond = vi.fn(async function* (_text: string) {});
      const create = vi.fn((_ctx: unknown) => ({
        respond,
        interrupted: vi.fn(),
        noteDtmf: vi.fn(),
      }));
      const send = vi.fn();
      const store = {
        syncRetellTranscript: vi.fn(async () => true),
        runWithIdentityEpoch: vi.fn(async (_id: string, _epoch: string, fn: () => void) => fn()),
        loadContext: vi.fn(async () => ({
          call: {
            id: "call",
            propertyId: "property",
            orgId: "org",
            status: "in_progress",
            startedAt: new Date(),
            lookupEvidence: null,
            handoffReason: null,
            handoffData: null,
            sessionConfigSnapshot: null,
            historyBoundary: '{"version":1,"kind":"fresh"}',
          },
          property: {},
          resident: null,
          unit: null,
          openWorkOrders: [],
          recognition: { tier: "anonymous" },
        })),
        listTurns: vi.fn(async () => []),
      };
      const session = new RetellSession({
        callId: "call",
        providerCallId: "provider",
        identityEpoch: "epoch",
        socket: { send, close: vi.fn() },
        store: store as unknown as CallStore,
        factory: { create } as unknown as VoiceAgentFactory,
        log: pino({ level: "silent" }),
      });
      session.receive(
        JSON.stringify({ interaction_type: interaction, response_id: 1, transcript }),
      );
      await vi.waitFor(() => expect(send).toHaveBeenCalled());
      const context = create.mock.calls[0]?.[0] as {
        priorTurns: { content: string }[];
        retellTranscript: unknown;
      };
      expect(context.priorTurns.map((turn) => turn.content)).toEqual(expectedPrior);
      expect(context.retellTranscript).toEqual(transcript);
      expect(respond.mock.calls[0]?.[0]).toBe(expectedText);
      await session.drain();
    },
  );
  it("continues the initiating request immediately after workflow selection", async () => {
    let epoch = "old";
    const utterances = [
      { role: "user" as const, content: "Please tell the office my gate is broken" },
    ];
    const call = {
      id: "call",
      propertyId: "property",
      orgId: "org",
      status: "in_progress",
      startedAt: new Date(),
      lookupEvidence: null,
      handoffReason: null,
      handoffData: null,
      sessionConfigSnapshot: JSON.stringify({
        kind: "configured",
        revision: resolveLineRevision(undefined, "property"),
      }),
      historyBoundary: '{"version":1,"kind":"fresh"}',
    };
    const send = vi.fn();
    const contexts: Array<{ carriedCallerInputs?: string[] }> = [];
    const prompts: string[] = [];
    const store = {
      runWithIdentityEpoch: vi.fn(async (_id: string, expected: string, fn: () => void) => {
        if (expected !== epoch) throw new Error("Identity epoch mismatch");
        fn();
      }),
      syncRetellTranscript: vi.fn(async () => true),
      loadContext: vi.fn(async () => ({
        call,
        property: {},
        resident: null,
        unit: null,
        openWorkOrders: [],
        recognition: { tier: "anonymous" },
      })),
      listTurns: vi.fn(async () => []),
      findById: vi.fn(async () => call),
    };
    const factory = {
      create: (ctx: { carriedCallerInputs?: string[] }) => {
        contexts.push(ctx);
        const first = contexts.length === 1;
        return {
          respond: async function* (text: string) {
            prompts.push(text);
            if (first) {
              yield {
                type: "tool_start" as const,
                names: ["select_workflow"],
                emergencyWorkflow: false,
              };
              epoch = "new";
              call.historyBoundary = JSON.stringify(
                retellHistoryBoundary(utterances, [], [utterances[0]?.content ?? ""]),
              );
              yield { type: "identity_reset" as const, epoch, workflow: true };
            } else {
              yield {
                type: "tool_start" as const,
                names: ["save_custom_message"],
                emergencyWorkflow: false,
              };
              yield { type: "text" as const, delta: "I can take that message." };
            }
          },
          interrupted: vi.fn(),
          noteDtmf: vi.fn(),
        };
      },
    };
    const session = new RetellSession({
      callId: "call",
      configured: true,
      providerCallId: "provider",
      identityEpoch: epoch,
      socket: { send, close: vi.fn() },
      store: store as unknown as CallStore,
      factory: factory as unknown as VoiceAgentFactory,
      log: pino({ level: "silent" }),
    });
    session.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 1,
        transcript: utterances,
      }),
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ content: "I can take that message." }),
      ),
    );
    expect(contexts[1]?.carriedCallerInputs).toBeUndefined();
    expect(
      send.mock.calls.filter(
        ([message]) => message.response_type === "response" && message.content_complete === false,
      ),
    ).toEqual([[expect.objectContaining({ content: "I can take that message." })]]);
    expect(prompts).toEqual([utterances[0]?.content, utterances[0]?.content]);
    expect(send.mock.calls.filter(([message]) => message.content_complete)).toHaveLength(1);
    await session.drain();
  });
  it("restores only same-epoch spoken turns and tools with caller-only transition carry", async () => {
    const transcript = [
      { role: "user" as const, content: "My name is Alex" },
      { role: "agent" as const, content: "Private order details" },
      { role: "user" as const, content: "Please send a message" },
    ];
    const oldTool = { id: "old", role: "tool", content: "private status" };
    const newTool = { id: "new", role: "tool", content: "message draft" };
    const call = {
      id: "call",
      propertyId: "property",
      orgId: "org",
      status: "in_progress",
      startedAt: new Date(),
      lookupEvidence: null,
      handoffReason: null,
      handoffData: null,
      sessionConfigSnapshot: JSON.stringify({
        kind: "configured",
        revision: resolveLineRevision(undefined, "property"),
      }),
      historyBoundary: JSON.stringify(
        retellHistoryBoundary(transcript, [oldTool], ["My name is Alex", "Please send a message"]),
      ),
    };
    const create = vi.fn((_ctx: unknown) => ({
      respond: async function* () {},
      interrupted: vi.fn(),
      noteDtmf: vi.fn(),
    }));
    const send = vi.fn();
    const store = {
      runWithIdentityEpoch: vi.fn(async (_id: string, _epoch: string, fn: () => void) => fn()),
      syncRetellTranscript: vi.fn(async () => true),
      loadContext: vi.fn(async () => ({
        call,
        property: {},
        resident: null,
        unit: null,
        openWorkOrders: [],
        recognition: { tier: "anonymous" },
      })),
      listTurns: vi.fn(async () => [oldTool, newTool]),
      findById: vi.fn(async () => call),
    };
    const session = new RetellSession({
      callId: "call",
      configured: true,
      providerCallId: "provider",
      identityEpoch: "epoch",
      socket: { send, close: vi.fn() },
      store: store as unknown as CallStore,
      factory: { create } as unknown as VoiceAgentFactory,
      log: pino({ level: "silent" }),
    });
    session.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [
          ...transcript,
          { role: "agent", content: "What is the message?" },
          { role: "user", content: "The gate is broken" },
        ],
      }),
    );
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    const ctx = create.mock.calls[0]?.[0] as unknown as {
      carriedCallerInputs: string[];
      priorTurns: { content: string }[];
      priorToolTurns: { id: string }[];
    };
    expect(ctx.carriedCallerInputs).toBeUndefined();
    expect(ctx.priorTurns.map((turn) => turn.content)).toEqual([
      "Please send a message",
      "What is the message?",
    ]);
    expect(ctx.priorToolTurns.map((turn) => turn.id)).toEqual(["new"]);
    expect(
      JSON.stringify([ctx.priorTurns, ctx.priorToolTurns, ctx.carriedCallerInputs]),
    ).not.toContain("private");
    session.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 2,
        transcript: [
          ...transcript,
          { role: "agent", content: "What is the message?" },
          { role: "user", content: "The gate is broken" },
          { role: "agent", content: "What unit?" },
          { role: "user", content: "Unit 4B" },
        ],
      }),
    );
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    const next = create.mock.calls[1]?.[0] as typeof ctx;
    expect(next.carriedCallerInputs).toBeUndefined();
    expect(next.priorTurns.map((turn) => turn.content)).toEqual([
      "Please send a message",
      "What is the message?",
      "The gate is broken",
      "What unit?",
    ]);
    await session.drain();
  });
  it("does not feed a delayed provider transcript or old tool turns to a discarded history", async () => {
    const create = vi.fn((_ctx: unknown) => ({
      respond: vi.fn(async function* () {}),
      interrupted: vi.fn(),
      noteDtmf: vi.fn(),
    }));
    const send = vi.fn();
    const close = vi.fn();
    const store = {
      runWithIdentityEpoch: vi.fn(async (_id: string, _epoch: string, fn: () => void) => fn()),
      syncRetellTranscript: vi.fn(async () => true),
      loadContext: vi.fn(async () => ({
        call: {
          id: "call",
          sessionConfigSnapshot: null,
          status: "in_progress",
          historyBoundary: '{"version":1,"kind":"discard"}',
          handoffReason: "emergency",
          handoffData: { emergencyType: "fire" },
          orgId: "org",
          startedAt: new Date(),
        },
        property: {},
        resident: null,
        unit: null,
        openWorkOrders: [],
        recognition: { tier: "anonymous" },
      })),
      listTurns: vi.fn(async () => [{ id: "old", role: "tool", content: "private" }]),
      findById: vi.fn(async () => null),
    };
    const session = new RetellSession({
      callId: "call",
      providerCallId: "provider",
      identityEpoch: "new",
      emergencyTransferNumber: "+15550000001",
      socket: { send, close },
      store: store as unknown as CallStore,
      factory: { create } as unknown as VoiceAgentFactory,
      log: pino({ level: "silent" }),
    });
    session.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: "old private speech" }],
      }),
    );
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
    expect(create).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        transfer_number: "+15550000001",
        content: expect.stringContaining("Please contact the office directly for assistance."),
      }),
    );
    await session.drain();
  });

  it("stops a stale session without publishing or persisting its delayed output", async () => {
    let epoch = "old";
    let release = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = vi.fn();
    const close = vi.fn();
    const store = {
      runWithIdentityEpoch: vi.fn(async (_id: string, expected: string, fn: () => void) => {
        if (epoch !== expected) throw new Error("Identity epoch mismatch");
        fn();
      }),
      syncRetellTranscript: vi.fn(
        async (_id: string, _turns: unknown, _fence: unknown, expected: string) => {
          if (epoch !== expected) throw new Error("Identity epoch mismatch");
          return true;
        },
      ),
      loadContext: vi.fn(async () => ({
        call: {
          id: "call",
          sessionConfigSnapshot: null,
          status: "in_progress",
          historyBoundary: '{"version":1,"kind":"fresh"}',
          orgId: "org",
          startedAt: new Date(),
        },
        property: {},
        resident: null,
        unit: null,
        openWorkOrders: [],
        recognition: { tier: "anonymous" },
      })),
      listTurns: vi.fn(async () => []),
      appendTurn: vi.fn(),
      recordHandoff: vi.fn(),
      findById: vi.fn(async () => null),
    };
    const factory = {
      create: () => ({
        respond: async function* () {
          await waiting;
          yield {
            type: "tool" as const,
            name: "search_documents",
            input: {},
            output: "private",
            isError: false,
          };
          yield { type: "text" as const, delta: "private" };
        },
        interrupted: vi.fn(),
        noteDtmf: vi.fn(),
      }),
    };
    const session = new RetellSession({
      callId: "call",
      providerCallId: "provider",
      identityEpoch: "old",
      socket: { send, close },
      store: store as unknown as CallStore,
      factory: factory as VoiceAgentFactory,
      log: pino({ level: "silent" }),
    });
    session.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: "hello" }],
      }),
    );
    await vi.waitFor(() => expect(store.loadContext).toHaveBeenCalled());
    epoch = "new";
    store.appendTurn.mockImplementation(async () => {
      throw new Error("Identity epoch mismatch");
    });
    release();
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
    expect(send).not.toHaveBeenCalled();
    expect(store.appendTurn).toHaveBeenCalledWith("call", expect.anything(), undefined, "old");
    expect(store.recordHandoff).not.toHaveBeenCalled();
    await session.drain();
  });

  it.each([
    {
      name: "ordinary call",
      reason: null,
      destination: "+15550000001",
      expectedTransfer: false,
      emergencyType: "fire",
      callbackNumber: null,
    },
    {
      name: "life-safety without destination",
      reason: "emergency",
      destination: undefined,
      expectedTransfer: false,
      emergencyType: "fire",
      callbackNumber: null,
    },
    {
      name: "life-safety with destination",
      reason: "emergency",
      destination: "+15550000001",
      expectedTransfer: true,
      emergencyType: "fire",
      callbackNumber: null,
    },
    {
      name: "property emergency without callback ends instead of requesting one",
      reason: "emergency",
      destination: undefined,
      expectedTransfer: false,
      emergencyType: "property",
      callbackNumber: null,
    },
    {
      name: "property emergency with old callback ends without using or promising it",
      reason: "emergency",
      destination: undefined,
      expectedTransfer: false,
      emergencyType: "property",
      callbackNumber: "+15551112222",
    },
  ])(
    "handles identity reset safely for $name",
    async ({ reason, destination, expectedTransfer, emergencyType, callbackNumber }) => {
      let epoch = "old";
      const send = vi.fn();
      const close = vi.fn();
      const store = {
        runWithIdentityEpoch: vi.fn(async (_id: string, expected: string, fn: () => void) => {
          if (epoch !== expected) throw new Error("Identity epoch mismatch");
          fn();
        }),
        syncRetellTranscript: vi.fn(async () => true),
        loadContext: vi.fn(async () => ({
          call: {
            id: "call",
            sessionConfigSnapshot: null,
            status: "in_progress",
            historyBoundary: '{"version":1,"kind":"fresh"}',
            orgId: "org",
            startedAt: new Date(),
          },
          property: {},
          resident: null,
          unit: null,
          openWorkOrders: [],
          recognition: { tier: "anonymous" },
        })),
        listTurns: vi.fn(async () => []),
        findById: vi.fn(async () => ({
          handoffReason: reason,
          handoffData: { emergencyType, callbackNumber },
        })),
      };
      const factory = {
        create: () => ({
          respond: async function* () {
            epoch = "new";
            yield { type: "identity_reset" as const, epoch };
            yield { type: "text" as const, delta: "old output" };
          },
          interrupted: vi.fn(),
          noteDtmf: vi.fn(),
        }),
      };
      const session = new RetellSession({
        callId: "call",
        providerCallId: "provider",
        identityEpoch: "old",
        ...(destination ? { emergencyTransferNumber: destination } : {}),
        socket: { send, close },
        store: store as unknown as CallStore,
        factory: factory as VoiceAgentFactory,
        log: pino({ level: "silent" }),
      });
      session.receive(
        JSON.stringify({
          interaction_type: "response_required",
          response_id: 1,
          transcript: [{ role: "user", content: "hello" }],
        }),
      );
      await vi.waitFor(() => expect(close).toHaveBeenCalled());
      expect(send).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("Thanks for clarifying."),
          response_id: 1,
          no_interruption_allowed: true,
        }),
      );
      const message = send.mock.calls[0]?.[0];
      expect(message.content).not.toContain("Could you repeat");
      expect(message.content).toContain("Please contact the office directly for assistance.");
      expect(message.transfer_number).toBe(expectedTransfer ? destination : undefined);
      expect(message.end_call).toBe(expectedTransfer ? undefined : true);
      if (reason === "emergency" && emergencyType === "fire")
        expect(message.content).toContain("Leave the area and call nine one one now.");
      if (reason === "emergency" && emergencyType === "property") {
        expect(message.content).not.toMatch(/callback|call you back|number should/i);
        expect(message.content).not.toContain("+15551112222");
      }
      session.receive(
        JSON.stringify({
          interaction_type: "update_only",
          transcript: [{ role: "user", content: "delayed" }],
          turntaking: "user_turn",
        }),
      );
      await session.drain();
      expect(store.syncRetellTranscript).toHaveBeenCalledOnce();
      expect(store.runWithIdentityEpoch).toHaveBeenCalledWith("call", "new", expect.any(Function));
    },
  );
});
