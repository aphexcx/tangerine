import type Anthropic from "@anthropic-ai/sdk";
import { APIUserAbortError } from "@anthropic-ai/sdk";
import { logs, trace } from "@opentelemetry/api";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { CUT_OFF_TEXT } from "../../src/agent/history.js";
import type { AgentEvent, CallContext } from "../../src/agent/types.js";
import { ClaudeVoiceAgentFactory } from "../../src/agent/voice-agent.js";
import type { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import type { Db } from "../../src/db/client.js";
import type { CallTurn, Property, TurnRole, WorkOrder } from "../../src/db/schema.js";
import { configureUsage, resetUsage } from "../../src/telemetry/usage.js";

const now = new Date("2026-11-02T15:04:00Z");
const property: Property = {
  id: "prop_1",
  orgId: "org_1",
  name: "Maple Court",
  address: "100 Maple St",
  phoneNumber: "+15550001000",
  timezone: "America/New_York",
  emergencyContactPhone: null,
  fireSafetyNoticeEnabled: true,
  fireSafetyNoticeText: null,
  notes: "Office hours 9 to 5.",
  createdAt: now,
  updatedAt: now,
};
const workOrder: WorkOrder = {
  id: "wo_1",
  orgId: "org_1",
  propertyId: "prop_1",
  unitId: null,
  residentId: null,
  callId: "call_0",
  triageId: null,
  status: "open",
  priority: "routine",
  category: "plumbing",
  title: "Fix leaking faucet",
  description: "drips",
  externalRef: null,
  createdAt: now,
  updatedAt: now,
};
function turn(role: TurnRole, content: string, seq: number): CallTurn {
  return {
    id: `turn_${seq}`,
    callId: "call_1",
    seq,
    role,
    content,
    lang: null,
    interrupted: false,
    toolName: null,
    toolInput: null,
    toolOutput: null,
    durationMs: null,
    createdAt: now,
  };
}
function callContext(over: Partial<CallContext> = {}): CallContext {
  return {
    callId: "call_1",
    callSid: "CA1",
    orgId: "org_1",
    property,
    resident: over.callerVerified ? ({ id: "res_1" } as CallContext["resident"]) : null,
    unit: over.callerVerified ? ({ id: "unit_1" } as CallContext["unit"]) : null,
    openWorkOrders: [],
    recognition: { tier: "anonymous", reason: "disabled" },
    channel: "voice",
    profile: profileFor("voice"),
    callerVerified: false,
    priorTurns: [],
    fromNumber: "+15550002000",
    startedAt: now,
    identityEpoch: "epoch-test",
    legacySessionValidated: true,
    ...over,
  };
}

const textBlock = (text: string): Anthropic.TextBlock => ({ type: "text", text, citations: null });
const toolUseBlock = (id: string, name: string, input: unknown): Anthropic.ToolUseBlock => ({
  type: "tool_use",
  id,
  name,
  input,
  caller: { type: "direct" },
});

type Scripted = {
  deltas: string[];
  content: Anthropic.ContentBlock[];
  stopReason: Anthropic.StopReason;
  error?: Error;
  /** Emit content_block_start and content_block_stop events around the blocks, as the API does. */
  announceBlocks?: boolean;
  toolInputDeltas?: string[];
  thinkingTokens?: number;
};

function message(s: Scripted): Anthropic.Message {
  return {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: s.content,
    stop_reason: s.stopReason,
    stop_sequence: null,
    stop_details: null,
    container: null,
    diagnostics: null,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation: null,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      inference_geo: null,
      output_tokens_details:
        s.thinkingTokens === undefined ? null : { thinking_tokens: s.thinkingTokens },
      server_tool_use: null,
      service_tier: null,
      speed: null,
    },
  };
}

class FakeStream {
  abortCalled = false;
  finalMessageCalled = false;
  constructor(
    private readonly script: Scripted,
    private readonly signal: AbortSignal | undefined,
  ) {}
  private checkAbort(): void {
    if (this.signal?.aborted) throw new APIUserAbortError();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<Anthropic.MessageStreamEvent> {
    for (const text of this.script.deltas) {
      this.checkAbort();
      yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } };
    }
    if (this.script.announceBlocks) {
      if (this.script.deltas.length > 0) yield { type: "content_block_stop", index: 0 };
      for (const [index, block] of this.script.content.entries()) {
        if (block.type !== "tool_use") continue;
        this.checkAbort();
        yield { type: "content_block_start", index, content_block: block };
        for (const partial_json of this.script.toolInputDeltas ?? [])
          yield {
            type: "content_block_delta",
            index,
            delta: { type: "input_json_delta", partial_json },
          };
        yield { type: "content_block_stop", index };
      }
    }
    this.checkAbort();
    if (this.script.error) throw this.script.error;
  }
  async finalMessage(): Promise<Anthropic.Message> {
    this.finalMessageCalled = true;
    this.checkAbort();
    return message(this.script);
  }
  abort(): void {
    this.abortCalled = true;
  }
}

function fakeAnthropic(scripts: Scripted[]) {
  const calls: Anthropic.MessageStreamParams[] = [];
  const streams: FakeStream[] = [];
  const client = {
    messages: {
      stream(params: Anthropic.MessageStreamParams, opts?: { signal?: AbortSignal }) {
        calls.push(params);
        const script = scripts.shift();
        if (!script) throw new Error("no scripted response left");
        const stream = new FakeStream(script, opts?.signal);
        streams.push(stream);
        return stream;
      },
    },
  };
  return { anthropic: client as unknown as Anthropic, calls, streams };
}

function makeAgent(
  scripts: Scripted[],
  ctx = callContext(),
  authorized = true,
  log = pino({ level: "silent" }),
) {
  const fake = fakeAnthropic(scripts);
  const factory = new ClaudeVoiceAgentFactory({
    anthropic: fake.anthropic,
    db: {
      select: () => ({
        from: () => ({ where: async () => [{ id: ctx.callId, sessionConfigSnapshot: null }] }),
      }),
    } as unknown as Db,
    callStore: {
      authorizeIdentity: async () => authorized,
      runWithIdentityEpoch: async (_id: string, _epoch: string, fn: () => unknown) => fn(),
    } as unknown as CallStore,
    model: "claude-opus-5-5",
  });
  const agent = factory.create(ctx, log);
  return { agent, ...fake };
}

async function collect(
  iterable: AsyncIterable<AgentEvent>,
  onEvent?: (e: AgentEvent) => void,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const e of iterable) {
    events.push(e);
    onEvent?.(e);
  }
  return events;
}

const OPEN_ORDERS =
  "Work order wo_1: Fix leaking faucet (status open, created Nov 2, 2026)\nTo add the caller's new information to one of these, call add_work_order_note with its id. Never say an id aloud.";

const endTurn = (text: string, deltas = [text]): Scripted => ({
  deltas,
  content: [textBlock(text)],
  stopReason: "end_turn",
});

describe("ClaudeVoiceAgent request shape", () => {
  it.each(["voice", "sms"] as const)(
    "sanitizes reverified identity and private history while invalidation is pending on %s",
    async (channel) => {
      const ctx = callContext({
        channel,
        profile: profileFor(channel),
        callerVerified: true,
        identityInvalidated: true,
        openWorkOrders: [workOrder],
        toolPolicy: "single_call_work_order",
        priorTurns: [turn("caller", "private previous identity", 0)],
        priorToolTurns: [
          {
            ...turn("tool", "private tool content", 1),
            toolName: "get_open_work_orders",
            toolOutput: { output: "private previous orders", isError: false },
            durationMs: null,
          },
        ],
      });
      const fake = fakeAnthropic([endTurn("Okay.")]);
      const factory = new ClaudeVoiceAgentFactory({
        anthropic: fake.anthropic,
        db: {} as Db,
        callStore: {
          runWithIdentityEpoch: async (_id: string, _epoch: string, fn: () => unknown) => fn(),
          authorizeIdentity: async () => {
            throw new Error("pending invalidation should short-circuit authorization");
          },
        } as unknown as CallStore,
        model: "test",
      });
      const agent = factory.create(ctx, pino({ level: "silent" }));
      await collect(agent.respond("New request", { signal: new AbortController().signal }));
      expect(ctx).toMatchObject({
        callerVerified: false,
        identityInvalidated: false,
        resident: null,
        unit: null,
        openWorkOrders: [],
        priorTurns: [],
        priorToolTurns: [],
      });
      const request = JSON.stringify(fake.calls[0]);
      expect(request).toContain("New request");
      expect(request).not.toContain("private previous identity");
      expect(request).not.toContain("private previous orders");
      expect(request).not.toContain("Fix leaking faucet");
    },
  );

  it("drops private history on failed reauthorization and accepts an emergency", async () => {
    const ctx = callContext({
      callerVerified: true,
      openWorkOrders: [workOrder],
      priorTurns: [
        turn("caller", "private history", 0),
        turn("agent", "Should the office call +15551234567?", 1),
      ],
      pendingEmergencyCallback: true,
    });
    const { agent, calls } = makeAgent([endTurn("Tell me more.")], ctx, false);
    await collect(agent.respond("There is a fire", { signal: new AbortController().signal }));
    expect(ctx).toMatchObject({
      callerVerified: false,
      resident: null,
      unit: null,
      openWorkOrders: [],
      priorTurns: [],
      pendingEmergencyCallback: true,
    });
    expect(JSON.stringify(calls[0])).not.toContain("private history");
    expect(JSON.stringify(calls[0])).not.toContain("Fix leaking faucet");
    expect(JSON.stringify(calls[0])).toContain("There is a fire");
    expect(JSON.stringify(calls[0])).toContain("property emergency has already been logged");
    expect(JSON.stringify(calls[0])).toContain(
      "the office will follow up on other questions, then go on with the emergency",
    );
    expect(JSON.stringify(calls[0])).not.toContain("+15551234567");
  });

  it("propagates an unexpected authorization exception before requesting the model", async () => {
    const ctx = callContext({ callerVerified: true });
    const fake = fakeAnthropic([endTurn("Okay.")]);
    const factory = new ClaudeVoiceAgentFactory({
      anthropic: fake.anthropic,
      db: {} as Db,
      callStore: {
        authorizeIdentity: async () => {
          throw new Error("authorization failed unexpectedly");
        },
      } as unknown as CallStore,
      model: "test",
    });
    const agent = factory.create(ctx, pino({ level: "silent" }));
    await expect(
      collect(agent.respond("New request", { signal: new AbortController().signal })),
    ).rejects.toThrow("authorization failed unexpectedly");
    expect(fake.calls).toHaveLength(0);
    expect(ctx.callerVerified).toBe(true);
  });

  it("sends a cached system block, strict tools, low effort and the opening message", async () => {
    const { agent, calls } = makeAgent([endTurn("Hi.")]);
    await collect(agent.respond("hello", { signal: new AbortController().signal }));
    const [params] = calls;
    expect(params).toBeDefined();
    if (!params) return;
    expect(params.model).toBe("claude-opus-5-5");
    expect(params.max_tokens).toBe(1024);
    expect(params.output_config).toEqual({ effort: "low" });
    expect(Array.isArray(params.system)).toBe(true);
    const system = params.system as Anthropic.TextBlockParam[];
    expect(system[0]?.cache_control).toEqual({ type: "ephemeral" });
    expect(system[0]?.text).toContain("Maple Court at 100 Maple St");
    expect(system[0]?.text).toContain("Office hours 9 to 5.");
    expect(params.tools?.map((t) => ("name" in t ? t.name : ""))).toContain("end_call");
    expect(params.messages).toHaveLength(1);
    const first = params.messages[0];
    expect(first?.role).toBe("user");
    expect(first?.content).toContain("Caller number: +15550002000.");
    expect(first?.content).toContain(
      "Caller not identified. Address the problem and any emergency first",
    );
    expect(first?.content).toMatch(/The caller's first words follow\.\nhello$/);
    expect("thinking" in params).toBe(false);
    expect("tool_choice" in params).toBe(false);
  });
});

describe("ClaudeVoiceAgent.respond", () => {
  it.each([true, false])(
    "emits the first tool start at the correct time with streamed blocks %s",
    async (announceBlocks) => {
      const { agent, streams } = makeAgent([
        {
          deltas: [],
          content: [toolUseBlock("tu_1", "get_open_work_orders", {})],
          stopReason: "tool_use",
          announceBlocks,
        },
        endTurn("Done."),
      ]);
      const events = agent
        .respond("Check status", {
          signal: new AbortController().signal,
          toolEvents: true,
        })
        [Symbol.asyncIterator]();
      expect((await events.next()).value).toEqual({
        type: "tool_start",
        names: ["get_open_work_orders"],
        emergencyWorkflow: false,
      });
      expect(streams[0]?.finalMessageCalled).toBe(!announceBlocks);
      const remaining: AgentEvent[] = [];
      for await (const event of { [Symbol.asyncIterator]: () => events }) remaining.push(event);
      expect(remaining.filter((event) => event.type === "tool_start")).toEqual([]);
      expect(remaining.some((event) => event.type === "tool")).toBe(true);
    },
  );

  it.each([true, false])(
    "reports only the first tool in a mixed response, streamed %s",
    async (announceBlocks) => {
      const { agent } = makeAgent([
        {
          deltas: [],
          content: [
            toolUseBlock("tu_1", "get_open_work_orders", {}),
            toolUseBlock("tu_2", "search_documents", { query: "hours" }),
          ],
          stopReason: "tool_use",
          announceBlocks,
        },
        endTurn("Done."),
      ]);
      const events = await collect(
        agent.respond("Check", {
          signal: new AbortController().signal,
          toolEvents: true,
        }),
      );
      expect(events.filter((event) => event.type === "tool_start")).toEqual([
        { type: "tool_start", names: ["get_open_work_orders"], emergencyWorkflow: false },
      ]);
      expect(events.filter((event) => event.type === "tool").map((event) => event.name)).toEqual([
        "get_open_work_orders",
        "search_documents",
      ]);
    },
  );

  it("runs the tool and requests the next model response while playback remains pending", async () => {
    const { agent, calls } = makeAgent([
      {
        deltas: [],
        content: [toolUseBlock("tu_1", "get_open_work_orders", {})],
        stopReason: "tool_use",
        announceBlocks: true,
      },
      endTurn("Done."),
    ]);
    let finishPlayback = () => {};
    let playbackFinished = false;
    const playback = new Promise<void>((resolve) => {
      finishPlayback = resolve;
    }).then(() => {
      playbackFinished = true;
    });
    const executed: string[] = [];
    const events = await collect(
      agent.respond("Check", {
        signal: new AbortController().signal,
        toolEvents: true,
        onToolExecution: (name) => executed.push(name),
      }),
      (event) => {
        if (event.type === "tool_start") void playback;
      },
    );
    expect(playbackFinished).toBe(false);
    expect(executed).toEqual(["get_open_work_orders"]);
    expect(events.some((event) => event.type === "tool")).toBe(true);
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1]?.messages)).toContain("tu_1");
    finishPlayback();
    await playback;
  });
  it("records a streamed acknowledgement in the next model request", async () => {
    const { agent, calls } = makeAgent([
      {
        deltas: [],
        content: [toolUseBlock("tu_1", "get_open_work_orders", {})],
        stopReason: "tool_use",
        announceBlocks: true,
      },
      endTurn("Done."),
    ]);
    await collect(
      agent.respond("Check", { signal: new AbortController().signal, toolEvents: true }),
      (event) => {
        if (event.type === "tool_start") agent.acknowledged?.("Let me check on that.");
      },
    );
    expect(JSON.stringify(calls[1]?.messages)).toContain("Let me check on that.");
  });
  it("does not expose rejected message arguments in persisted tool events", async () => {
    const { agent } = makeAgent([
      {
        deltas: [],
        content: [toolUseBlock("tu_1", "save_custom_message", { body: "password secret" })],
        stopReason: "tool_use",
      },
      endTurn("I could not save that message."),
    ]);
    const events = await collect(
      agent.respond("please save it", { signal: new AbortController().signal }),
    );
    expect(events.find((event) => event.type === "tool")).toMatchObject({
      name: "save_custom_message",
      isError: true,
      input: {},
    });
  });
  it("yields text deltas in order and records the final message", async () => {
    const { agent, calls } = makeAgent([
      endTurn("Hello, what is the problem?", ["Hello, ", "what is ", "the problem?"]),
      endTurn("Ok."),
    ]);
    const signal = new AbortController().signal;
    const events = await collect(agent.respond("hi", { signal }));
    expect(events).toEqual([
      { type: "text", delta: "Hello, " },
      { type: "text", delta: "what is " },
      { type: "text", delta: "the problem?" },
    ]);
    await collect(agent.respond("the sink", { signal }));
    expect(calls[1]?.messages.slice(1)).toEqual([
      { role: "assistant", content: [textBlock("Hello, what is the problem?")] },
      { role: "user", content: "the sink" },
    ]);
  });

  it("runs a tool round trip, keeps its own holding line from the caller and appends the tool_result before the next request", async () => {
    const ctx = callContext({ openWorkOrders: [workOrder], callerVerified: true });
    const { agent, calls } = makeAgent(
      [
        {
          deltas: ["Let me check."],
          content: [textBlock("Let me check."), toolUseBlock("tu_1", "get_open_work_orders", {})],
          stopReason: "tool_use",
        },
        endTurn("You have one open request for the faucet."),
      ],
      ctx,
    );
    const events = await collect(
      agent.respond("any open requests?", { signal: new AbortController().signal }),
    );
    expect(events).toEqual([
      {
        type: "tool",
        name: "get_open_work_orders",
        input: {},
        output: OPEN_ORDERS,
        isError: false,
        durationMs: expect.any(Number),
      },
      { type: "text", delta: "You have one open request for the faucet." },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.messages.slice(1)).toEqual([
      {
        role: "assistant",
        content: [textBlock("Let me check."), toolUseBlock("tu_1", "get_open_work_orders", {})],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_1",
            content: OPEN_ORDERS,
            is_error: false,
          },
        ],
      },
    ]);
  });

  it("feeds unknown tools and bad input back as error results instead of failing the turn", async () => {
    const { agent, calls } = makeAgent([
      {
        deltas: [],
        content: [
          toolUseBlock("tu_1", "dial_vendor", { who: "plumber" }),
          toolUseBlock("tu_2", "end_call", { reason: "later" }),
        ],
        stopReason: "tool_use",
      },
      endTurn("Sorry, let me try again."),
    ]);
    const events = await collect(agent.respond("x", { signal: new AbortController().signal }));
    expect(events[0]).toMatchObject({
      type: "tool",
      name: "dial_vendor",
      input: { who: "plumber" },
      isError: true,
    });
    expect(events[1]).toMatchObject({ type: "tool", name: "end_call", isError: true });
    expect(events[2]).toEqual({ type: "text", delta: "Sorry, let me try again." });
    const results = calls[1]?.messages[2]?.content;
    expect(results).toHaveLength(2);
    expect(results?.[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "tu_1",
      is_error: true,
    });
  });

  it("speaks the end_call farewell itself, without a second model request", async () => {
    const { agent, calls } = makeAgent([
      {
        deltas: [],
        content: [
          toolUseBlock("tu_1", "end_call", {
            reason: "resolved",
            farewell: "You're welcome, Robert. Take care.",
            summary: null,
          }),
        ],
        stopReason: "tool_use",
      },
      endTurn("never requested"),
    ]);
    const signal = new AbortController().signal;
    const events = await collect(agent.respond("That's all. Thank you.", { signal }));
    expect(calls).toHaveLength(1);
    expect(events.map((e) => e.type)).toEqual(["tool", "text", "end_call"]);
    expect(events[1]).toEqual({ type: "text", delta: "You're welcome, Robert. Take care." });
    await collect(agent.respond("bye", { signal }));
    expect(calls[1]?.messages.slice(-3)).toEqual([
      {
        role: "user",
        content: [expect.objectContaining({ type: "tool_result", tool_use_id: "tu_1" })],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "You're welcome, Robert. Take care." }],
      },
      { role: "user", content: "bye" },
    ]);
  });

  it("leaves the farewell to the model when end_call runs beside another tool", async () => {
    const { agent, calls } = makeAgent([
      {
        deltas: [],
        content: [
          toolUseBlock("tu_1", "dial_vendor", {}),
          toolUseBlock("tu_2", "end_call", {
            reason: "resolved",
            farewell: "Thanks for calling.",
            summary: null,
          }),
        ],
        stopReason: "tool_use",
      },
      endTurn("Thanks for calling."),
    ]);
    await collect(agent.respond("that is all", { signal: new AbortController().signal }));
    expect(calls).toHaveLength(2);
  });

  it("emits end_call only after the model has spoken its farewell", async () => {
    const { agent } = makeAgent([
      {
        deltas: [],
        content: [
          toolUseBlock("tu_1", "end_call", {
            reason: "resolved",
            farewell: "Thanks for calling, goodbye.",
            summary: null,
          }),
        ],
        stopReason: "tool_use",
      },
      endTurn("Thanks for calling, goodbye."),
    ]);
    const events = await collect(
      agent.respond("that is all", { signal: new AbortController().signal }),
    );
    expect(events.map((e) => e.type)).toEqual(["tool", "text", "end_call"]);
    expect(events[2]).toEqual({
      type: "end_call",
      reason: "resolved",
      handoffData: { farewell: "Thanks for calling, goodbye." },
    });
  });

  it.each([
    ["Your request is saved.", "Thanks for calling.", "Your request is saved. Thanks for calling."],
    [
      "Your request is saved. ",
      "Thanks for calling.",
      "Your request is saved. Thanks for calling.",
    ],
    [
      "Your request is saved.",
      " Thanks for calling.",
      "Your request is saved. Thanks for calling.",
    ],
    ["", "Thanks for calling.", "Thanks for calling."],
  ])(
    "joins speech across a closing tool without changing delta boundaries",
    async (before, after, expected) => {
      const { agent } = makeAgent([
        {
          deltas: before ? [before] : [],
          content: [
            ...(before ? [textBlock(before)] : []),
            toolUseBlock("tu_1", "end_call", {
              reason: "resolved",
              farewell: "Thanks for calling.",
              summary: null,
            }),
          ],
          stopReason: "tool_use",
        },
        endTurn(after, [after.slice(0, 4), after.slice(4)]),
      ]);
      const events = await collect(
        agent.respond("that is all", { signal: new AbortController().signal }),
      );
      expect(
        events
          .filter((event) => event.type === "text")
          .map((event) => event.delta)
          .join(""),
      ).toBe(expected);
      expect(events.at(-1)).toMatchObject({ type: "end_call" });
    },
  );

  it("speaks a fixed line and stops on refusal", async () => {
    const { agent, calls } = makeAgent([
      { deltas: [], content: [], stopReason: "refusal" },
      endTurn("Ok."),
    ]);
    const signal = new AbortController().signal;
    const events = await collect(agent.respond("something off limits", { signal }));
    expect(events).toEqual([{ type: "text", delta: "I cannot help with that on this line." }]);
    await collect(agent.respond("fine", { signal }));
    expect(calls[1]?.messages[1]).toEqual({
      role: "assistant",
      content: "I cannot help with that on this line.",
    });
  });

  it("stops on max_tokens and drops an unfinished tool_use from the history", async () => {
    const { agent, calls } = makeAgent([
      {
        deltas: ["I will log"],
        content: [textBlock("I will log"), toolUseBlock("tu_1", "create_work_order", {})],
        stopReason: "max_tokens",
      },
      endTurn("Ok."),
    ]);
    const signal = new AbortController().signal;
    const events = await collect(agent.respond("x", { signal }));
    expect(events).toEqual([{ type: "text", delta: "I will log" }]);
    await collect(agent.respond("y", { signal }));
    expect(calls[1]?.messages[1]).toEqual({
      role: "assistant",
      content: [textBlock("I will log")],
    });
  });

  it("drops an empty text block from the recorded response", async () => {
    const { agent, calls } = makeAgent([
      { deltas: ["Okay."], content: [textBlock(""), textBlock("Okay.")], stopReason: "end_turn" },
      endTurn("Sure."),
    ]);
    const signal = new AbortController().signal;
    await collect(agent.respond("x", { signal }));
    await collect(agent.respond("y", { signal }));
    expect(calls[1]?.messages[1]).toEqual({ role: "assistant", content: [textBlock("Okay.")] });
  });

  it("records partial text and aborts the stream when the signal fires mid-stream", async () => {
    const { agent, calls, streams } = makeAgent([
      endTurn("Hello there, how can I help?", ["Hello ", "there, ", "how can I help?"]),
      endTurn("Ok."),
    ]);
    const ac = new AbortController();
    const events = await collect(agent.respond("hi", { signal: ac.signal }), () => ac.abort());
    expect(events).toEqual([{ type: "text", delta: "Hello " }]);
    expect(streams[0]?.abortCalled).toBe(true);
    await collect(agent.respond("again", { signal: new AbortController().signal }));
    expect(calls[1]?.messages.slice(1)).toEqual([
      { role: "assistant", content: "Hello " },
      { role: "user", content: "again" },
    ]);
  });

  it("records the placeholder when aborted before any text", async () => {
    const { agent, calls } = makeAgent([endTurn("Hello", ["Hello"]), endTurn("Ok.")]);
    const ac = new AbortController();
    ac.abort();
    const events = await collect(agent.respond("hi", { signal: ac.signal }));
    expect(events).toEqual([]);
    expect(calls).toHaveLength(0);
    await collect(agent.respond("again", { signal: new AbortController().signal }));
    expect(calls[0]?.messages).toEqual([
      { role: "user", content: expect.stringMatching(/follow\.\nhi\nagain$/) },
    ]);
  });

  it("stops after running tools when the signal fires during them", async () => {
    const { agent, calls } = makeAgent([
      {
        deltas: ["Checking."],
        content: [textBlock("Checking."), toolUseBlock("tu_1", "get_open_work_orders", {})],
        stopReason: "tool_use",
      },
      endTurn("never requested"),
    ]);
    const ac = new AbortController();
    const events = await collect(agent.respond("x", { signal: ac.signal }), (e) => {
      if (e.type === "tool") ac.abort();
    });
    expect(events.map((e) => e.type)).toEqual(["text", "tool"]);
    expect(calls).toHaveLength(1);
    await collect(agent.respond("y", { signal: new AbortController().signal }));
    const last = calls[1]?.messages.at(-1);
    expect(last?.role).toBe("user");
    expect(last?.content).toEqual([
      expect.objectContaining({ type: "tool_result", tool_use_id: "tu_1" }),
      { type: "text", text: "y" },
    ]);
  });

  it("closes the model call span and log line when the consumer abandons the stream", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    expect(trace.setGlobalTracerProvider(provider)).toBe(true);
    try {
      const lines: string[] = [];
      const { agent } = makeAgent(
        [endTurn("Hello there.", ["Hello ", "there."])],
        callContext(),
        true,
        pino({}, { write: (line: string) => lines.push(line) }),
      );
      for await (const e of agent.respond("hi", { signal: new AbortController().signal })) {
        if (e.type === "text") break;
      }
      expect(exporter.getFinishedSpans().map((span) => span.name)).toContain("llm.generate");
      const modelCalls = lines
        .map((line) => JSON.parse(line))
        .filter((record) => record.msg === "model call");
      expect(modelCalls).toEqual([expect.objectContaining({ outcome: "aborted" })]);
    } finally {
      trace.disable();
      await provider.shutdown();
    }
  });

  it("closes an interrupted model call exactly once", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    expect(trace.setGlobalTracerProvider(provider)).toBe(true);
    try {
      const lines: string[] = [];
      const { agent } = makeAgent(
        [endTurn("Hello there, how can I help?", ["Hello ", "there, ", "how can I help?"])],
        callContext(),
        true,
        pino({}, { write: (line: string) => lines.push(line) }),
      );
      const ac = new AbortController();
      await collect(agent.respond("hi", { signal: ac.signal }), () => ac.abort());
      expect(
        exporter.getFinishedSpans().filter((span) => span.name === "llm.generate"),
      ).toHaveLength(1);
      expect(
        lines.map((line) => JSON.parse(line)).filter((record) => record.msg === "model call"),
      ).toHaveLength(1);
    } finally {
      trace.disable();
      await provider.shutdown();
    }
  });

  it("keeps the caller's words, the answer and tool arguments out of the model call span", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    expect(trace.setGlobalTracerProvider(provider)).toBe(true);
    try {
      const { agent } = makeAgent([
        {
          deltas: [],
          content: [toolUseBlock("tu_1", "get_open_work_orders", { note: "private plumber note" })],
          stopReason: "tool_use",
        },
        endTurn("Private answer text."),
      ]);
      await collect(
        agent.respond("Private caller words", { signal: new AbortController().signal }),
      );
      const spans = exporter.getFinishedSpans().filter((span) => span.name === "llm.generate");
      expect(spans).toHaveLength(2);
      const recorded = JSON.stringify(
        spans.map((span) => ({ attributes: span.attributes, events: span.events })),
      );
      for (const secret of ["Private caller words", "private plumber note", "Private answer text"])
        expect(recorded).not.toContain(secret);
    } finally {
      trace.disable();
      await provider.shutdown();
    }
  });

  it("restores the lookup attempt count from persisted tool turns when the agent is rebuilt", async () => {
    const lookup = (seq: number): CallTurn => ({
      ...turn("tool", "lookup_resident: not confirmed", seq),
      toolName: "lookup_resident",
    });
    const { agent, calls } = makeAgent(
      [endTurn("Okay.")],
      callContext({ priorToolTurns: [lookup(0), lookup(1)] }),
    );
    await collect(agent.respond("hi", { signal: new AbortController().signal }));
    expect(JSON.stringify(calls[0]?.messages)).toContain("The lookup limit is reached.");
  });

  it("propagates API errors", async () => {
    const { agent } = makeAgent([
      { deltas: [], content: [], stopReason: "end_turn", error: new Error("boom") },
    ]);
    await expect(
      collect(agent.respond("x", { signal: new AbortController().signal })),
    ).rejects.toThrow("boom");
  });

  it("answers every tool_use even when the consumer stops iterating at a tool event", async () => {
    const { agent, calls } = makeAgent([
      {
        deltas: ["Checking."],
        content: [
          textBlock("Checking."),
          toolUseBlock("tu_1", "get_open_work_orders", {}),
          toolUseBlock("tu_2", "get_open_work_orders", {}),
        ],
        stopReason: "tool_use",
      },
      endTurn("Ok."),
    ]);
    const ac = new AbortController();
    for await (const e of agent.respond("x", { signal: ac.signal })) {
      if (e.type === "tool") {
        ac.abort();
        break;
      }
    }
    await collect(agent.respond("y", { signal: new AbortController().signal }));
    expect(calls).toHaveLength(2);
    expect(calls[1]?.messages.slice(1)).toEqual([
      {
        role: "assistant",
        content: [
          textBlock("Checking."),
          toolUseBlock("tu_1", "get_open_work_orders", {}),
          toolUseBlock("tu_2", "get_open_work_orders", {}),
        ],
      },
      {
        role: "user",
        content: [
          expect.objectContaining({ type: "tool_result", tool_use_id: "tu_1" }),
          {
            type: "tool_result",
            tool_use_id: "tu_2",
            content: expect.stringContaining("Not run"),
            is_error: true,
          },
          { type: "text", text: "y" },
        ],
      },
    ]);
  });

  it("yields a pending end_call and skips the remaining tools when aborted after a tool ran", async () => {
    const { agent, calls } = makeAgent([
      {
        deltas: [],
        content: [
          toolUseBlock("tu_1", "end_call", { reason: "resolved", farewell: "Bye.", summary: null }),
          toolUseBlock("tu_2", "get_open_work_orders", {}),
        ],
        stopReason: "tool_use",
      },
      endTurn("never requested"),
    ]);
    const ac = new AbortController();
    const events = await collect(agent.respond("x", { signal: ac.signal }), (e) => {
      if (e.type === "tool") ac.abort();
    });
    expect(events.map((e) => e.type)).toEqual(["tool", "end_call"]);
    expect(calls).toHaveLength(1);
    await collect(agent.respond("y", { signal: new AbortController().signal }));
    expect(calls[1]?.messages.at(-1)?.content).toEqual([
      expect.objectContaining({ type: "tool_result", tool_use_id: "tu_1", is_error: false }),
      expect.objectContaining({ type: "tool_result", tool_use_id: "tu_2", is_error: true }),
      { type: "text", text: "y" },
    ]);
  });

  it("caps tool iterations and still emits a pending end_call", async () => {
    const toolTurn = (): Scripted => ({
      deltas: [],
      content: [
        toolUseBlock("tu", "end_call", { reason: "resolved", farewell: "Bye.", summary: null }),
        toolUseBlock("tu_2", "dial_vendor", {}),
      ],
      stopReason: "tool_use",
    });
    const { agent, calls } = makeAgent([
      toolTurn(),
      toolTurn(),
      toolTurn(),
      toolTurn(),
      toolTurn(),
      toolTurn(),
      toolTurn(),
    ]);
    const events = await collect(agent.respond("x", { signal: new AbortController().signal }));
    expect(calls).toHaveLength(6);
    expect(events.filter((e) => e.type === "tool")).toHaveLength(12);
    expect(events.at(-1)).toMatchObject({ type: "end_call", reason: "resolved" });
  });
});

describe("ClaudeVoiceAgent spoken form", () => {
  it("speaks digits as words across delta boundaries and records the spoken form", async () => {
    const { agent, calls } = makeAgent([
      {
        ...endTurn("Is 843-555-0104 the best number for unit 4B?", [
          "Is 84",
          "3-555-01",
          "04 the best number for unit 4",
          "B?",
        ]),
        announceBlocks: true,
      },
      endTurn("Ok."),
    ]);
    const signal = new AbortController().signal;
    const events = await collect(agent.respond("hi", { signal }));
    const spoken = events.map((e) => (e.type === "text" ? e.delta : "")).join("");
    expect(spoken).toBe(
      "Is eight four three, five five five, zero one zero four the best number for unit four B?",
    );
    expect(spoken).not.toMatch(/\d/);
    await collect(agent.respond("yes", { signal }));
    expect(calls[1]?.messages[1]).toEqual({ role: "assistant", content: [textBlock(spoken)] });
  });
});

describe("ClaudeVoiceAgent.interrupted", () => {
  it("truncates the last assistant message to what was spoken", async () => {
    const { agent, calls } = makeAgent([endTurn("I will check the policy now."), endTurn("Ok.")]);
    const signal = new AbortController().signal;
    await collect(agent.respond("hi", { signal }));
    agent.interrupted("I will check");
    await collect(agent.respond("hurry", { signal }));
    expect(calls[1]?.messages.slice(1)).toEqual([
      { role: "assistant", content: [{ type: "text", text: "I will check" }] },
      { role: "user", content: "hurry" },
    ]);
  });

  it("drops a later message the caller never heard but keeps the tool pair", async () => {
    const { agent, calls } = makeAgent([
      {
        deltas: ["Let me check."],
        content: [textBlock("Let me check."), toolUseBlock("tu_1", "get_open_work_orders", {})],
        stopReason: "tool_use",
      },
      endTurn("You have none."),
      endTurn("Ok."),
    ]);
    const signal = new AbortController().signal;
    await collect(agent.respond("hi", { signal }));
    agent.interrupted("Let me ch");
    await collect(agent.respond("wait", { signal }));
    expect(calls[2]?.messages.slice(1)).toEqual([
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me ch" },
          toolUseBlock("tu_1", "get_open_work_orders", {}),
        ],
      },
      {
        role: "user",
        content: [
          expect.objectContaining({ type: "tool_result", tool_use_id: "tu_1" }),
          { type: "text", text: "wait" },
        ],
      },
    ]);
  });

  it("records the in-flight partial text when called before the abort reaches the stream", async () => {
    const { agent, calls } = makeAgent([
      endTurn("Hello there, how can I help?", ["Hello ", "there, ", "how can I help?"]),
      endTurn("Ok."),
    ]);
    const ac = new AbortController();
    const events = await collect(agent.respond("hi", { signal: ac.signal }), () => {
      ac.abort();
      agent.interrupted("Hel");
    });
    expect(events).toEqual([{ type: "text", delta: "Hello " }]);
    await collect(agent.respond("again", { signal: new AbortController().signal }));
    expect(calls[1]?.messages.slice(1)).toEqual([
      { role: "assistant", content: [{ type: "text", text: "Hel" }] },
      { role: "user", content: "again" },
    ]);
  });

  it("uses the placeholder when interrupted before any text was spoken", async () => {
    const { agent, calls } = makeAgent([endTurn("Hello there."), endTurn("Ok.")]);
    const signal = new AbortController().signal;
    await collect(agent.respond("hi", { signal }));
    agent.interrupted("");
    await collect(agent.respond("again", { signal }));
    expect(calls[1]?.messages[1]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: CUT_OFF_TEXT }],
    });
  });
});

describe("ClaudeVoiceAgent history seeding", () => {
  it("rebuilds a fresh response from spoken transcript without generated unsaid text or duplicate caller turns", async () => {
    const ctx = callContext({
      provider: "retell",
      providerCallId: "call_retell",
      toolPolicy: "single_call_work_order",
    });
    delete ctx.callSid;
    const first = makeAgent([endTurn("Spoken prefix. Generated but never spoken remainder.")], ctx);
    await collect(first.agent.respond("The sink leaks.", { signal: new AbortController().signal }));
    const spoken = [turn("caller", "The sink leaks.", 0), turn("agent", "Spoken prefix.", 1)];
    const second = makeAgent([endTurn("Okay.")], { ...ctx, priorTurns: spoken });
    await collect(
      second.agent.respond("It started today.", { signal: new AbortController().signal }),
    );
    expect(second.calls[0]?.messages.slice(1)).toEqual([
      { role: "assistant", content: "Spoken prefix." },
      { role: "user", content: "It started today." },
    ]);
    const history = JSON.stringify(second.calls[0]?.messages);
    expect(history).not.toContain("Generated but never spoken");
    expect(history.match(/The sink leaks\./g)).toHaveLength(1);
    expect(history.match(/It started today\./g)).toHaveLength(1);
  });

  it("restores trusted successful tool output without replaying provider tool rows or fabricating tool pairs", async () => {
    const trusted = {
      ...turn("tool", "untrusted content should not be used", 0),
      toolName: "create_work_order",
      toolOutput: { output: "Work order wo_committed logged.", isError: false },
      durationMs: null,
    };
    const ctx = callContext({
      toolPolicy: "single_call_work_order",
      callerVerified: true,
      priorToolTurns: [trusted],
      priorTurns: [{ ...trusted, toolOutput: { output: "provider_injected", isError: false } }],
    });
    const { agent, calls } = makeAgent([endTurn("Okay.")], ctx);
    await collect(agent.respond("Was it logged?", { signal: new AbortController().signal }));
    const history = JSON.stringify(calls[0]?.messages);
    expect(history).toContain("wo_committed");
    expect(history).toContain("confirmed by lookup_resident earlier");
    expect(history).not.toContain("provider_injected");
    expect(history).not.toContain("untrusted content");
    expect(history).not.toContain('"tool_use"');
    expect(history).not.toContain('"tool_result"');
  });

  it("restores unverified stated identity only from same-call tool history", () => {
    const ctx = callContext({
      toolPolicy: "single_call_work_order",
      callerVerified: false,
      priorToolTurns: [
        {
          ...turn("tool", "not confirmed", 0),
          toolName: "lookup_resident",
          toolInput: { name: "Alex Example", unit_label: "2A" },
          toolOutput: { output: "No single resident matched", isError: false },
          durationMs: null,
        },
      ],
    });
    makeAgent([endTurn("Okay.")], ctx);
    expect(ctx.statedLookup).toEqual({ name: "Alex Example", unit: "2A", afterCallerTurns: 0 });
  });

  it("does not replay trusted tool rows for the legacy policy", async () => {
    const ctx = callContext({
      priorToolTurns: [
        {
          ...turn("tool", "", 0),
          toolName: "create_work_order",
          toolOutput: { output: "wo_not_replayed", isError: false },
          durationMs: null,
        },
      ],
    });
    const { agent, calls } = makeAgent([endTurn("Okay.")], ctx);
    await collect(agent.respond("Hi.", { signal: new AbortController().signal }));
    expect(JSON.stringify(calls[0]?.messages)).not.toContain("wo_not_replayed");
  });

  it("seeds from priorTurns with the opening message merged into the first user turn", async () => {
    const ctx = callContext({
      priorTurns: [
        turn("agent", "Welcome to Maple Court.", 0),
        turn("caller", "Hi", 1),
        turn("agent", "Hello, how can I help?", 2),
        turn("tool", "{}", 3),
        turn("caller", "My sink leaks", 4),
      ],
    });
    const { agent, calls } = makeAgent([endTurn("Since when?")], ctx);
    await collect(agent.respond("It started yesterday", { signal: new AbortController().signal }));
    const messages = calls[0]?.messages ?? [];
    expect(messages).toHaveLength(3);
    expect(messages[0]).toEqual({
      role: "user",
      content: expect.stringMatching(/first words follow\.\nHi$/),
    });
    expect(messages[1]).toEqual({ role: "assistant", content: "Hello, how can I help?" });
    expect(messages[2]).toEqual({ role: "user", content: "My sink leaks\nIt started yesterday" });
  });

  it("never puts the resident on file or their work orders in the opening message", async () => {
    const ctx = callContext({
      resident: {
        id: "res_1",
        orgId: "org_1",
        unitId: "unit_4b",
        name: "Jane Doe",
        firstName: null,
        phone: "+15550002000",
        email: null,
        createdAt: now,
        updatedAt: now,
      },
      unit: { id: "unit_4b", propertyId: "prop_1", label: "4B", createdAt: now },
      openWorkOrders: [workOrder],
    });
    const { agent, calls } = makeAgent([endTurn("Hi.")], ctx);
    await collect(agent.respond("hello", { signal: new AbortController().signal }));
    const opening = String(calls[0]?.messages[0]?.content);
    expect(opening).not.toContain("Jane");
    expect(opening).not.toContain("4B");
    expect(opening).not.toContain("faucet");
    expect(opening).toContain("Caller not identified. Address the problem and any emergency first");
    expect(opening).toContain(
      "Local time: Monday, November 2, 2026 at 10:04 AM (America/New_York).",
    );
  });

  it("records DTMF digits as a caller turn", async () => {
    const { agent, calls } = makeAgent([endTurn("Got it.")]);
    agent.noteDtmf("1");
    await collect(agent.respond("yes", { signal: new AbortController().signal }));
    expect(calls[0]?.messages[0]?.content).toMatch(/follow\.\n\[Caller pressed 1\]\nyes$/);
  });
});

describe("ClaudeVoiceAgent model call record", () => {
  const modelCalls = (lines: string[]) =>
    lines.map((line) => JSON.parse(line)).filter((record) => record.msg === "model call");

  it("logs the reasoning tokens the model spent apart from its output", async () => {
    const lines: string[] = [];
    const { agent } = makeAgent(
      [{ ...endTurn("Got it."), thinkingTokens: 42 }, endTurn("Okay.")],
      callContext(),
      true,
      pino({}, { write: (line: string) => lines.push(line) }),
    );
    await collect(agent.respond("hi", { signal: new AbortController().signal }));
    await collect(agent.respond("and", { signal: new AbortController().signal }));
    expect(modelCalls(lines).map((record) => record.thinkingTokens)).toEqual([42, null]);
  });

  it("records a provider stop reason the catalog does not name as other", async () => {
    const exporter = new InMemoryLogRecordExporter();
    const provider = new LoggerProvider({
      processors: [new SimpleLogRecordProcessor({ exporter })],
    });
    expect(logs.setGlobalLoggerProvider(provider)).toBe(true);
    configureUsage({ salt: null, enabled: true, logger: null });
    try {
      const { agent } = makeAgent([
        { deltas: [], content: [textBlock("No.")], stopReason: "refusal" },
      ]);
      await collect(agent.respond("x", { signal: new AbortController().signal }));
      const turns = exporter
        .getFinishedLogRecords()
        .filter((record) => record.eventName === "tangerine.llm.turn");
      expect(turns.map((record) => record.attributes.stop_reason)).toEqual(["other"]);
    } finally {
      resetUsage();
      logs.disable();
      await provider.shutdown();
    }
  });

  it("marks a model call that raised as an error and one the caller interrupted as aborted", async () => {
    const failedLines: string[] = [];
    const failing = makeAgent(
      [{ deltas: ["Hel"], content: [], stopReason: "end_turn", error: new Error("boom") }],
      callContext(),
      true,
      pino({}, { write: (line: string) => failedLines.push(line) }),
    );
    await expect(
      collect(failing.agent.respond("x", { signal: new AbortController().signal })),
    ).rejects.toThrow("boom");

    const interruptedLines: string[] = [];
    const interrupted = makeAgent(
      [endTurn("Hello there, how can I help?", ["Hello ", "there, ", "how can I help?"])],
      callContext(),
      true,
      pino({}, { write: (line: string) => interruptedLines.push(line) }),
    );
    const ac = new AbortController();
    await collect(interrupted.agent.respond("hi", { signal: ac.signal }), () => ac.abort());

    expect(
      [failedLines, interruptedLines].map((lines) => modelCalls(lines).map((r) => r.outcome)),
    ).toEqual([["error"], ["aborted"]]);
  });
});

describe("ClaudeVoiceAgent emergency turns", () => {
  const sparking = {
    summary: "Outlet sparking with a burning smell",
    category: "electrical",
    emergency_type: "property",
    callback_number: null,
    caller_name: "Robert",
    caller_unit: "101",
  };

  it("announces a property emergency as soon as its streamed type is known", async () => {
    const { agent, streams } = makeAgent([
      {
        deltas: [],
        content: [toolUseBlock("tu_1", "escalate_emergency", sparking)],
        stopReason: "tool_use",
        announceBlocks: true,
        toolInputDeltas: [
          '{"summary":"Outlet sparking with a burning smell","category":"electrical","emergency_',
          'type":"property","callback_number":null,"caller_name":"Robert","caller_unit":"101"}',
        ],
      },
      endTurn("What number should the office call?"),
    ]);
    let streamingWhenAnnounced: boolean | null = null;
    const events = await collect(
      agent.respond("Yes. All three.", { signal: new AbortController().signal, toolEvents: true }),
      (event) => {
        if (event.type === "emergency_classified")
          streamingWhenAnnounced = streams[0]?.finalMessageCalled === false;
      },
    );
    const kinds = events.map((event) => event.type);
    expect(events.filter((event) => event.type === "emergency_classified")).toEqual([
      { type: "emergency_classified", emergencyType: "property", emergencyLogged: false },
    ]);
    expect(streamingWhenAnnounced).toBe(true);
    expect(kinds.indexOf("tool_start")).toBeLessThan(kinds.indexOf("emergency_classified"));
    expect(kinds.indexOf("emergency_classified")).toBeLessThan(kinds.indexOf("tool"));
  });

  it("announces the type from the finished input when tool input is not streamed", async () => {
    const { agent } = makeAgent(
      [
        {
          deltas: [],
          content: [
            toolUseBlock("tu_1", "escalate_emergency", { ...sparking, emergency_type: "gas" }),
          ],
          stopReason: "tool_use",
        },
        endTurn("Okay."),
      ],
      callContext({ pendingEmergencyCallback: true }),
    );
    const events = await collect(
      agent.respond("I smell gas.", { signal: new AbortController().signal, toolEvents: true }),
    );
    expect(events.filter((event) => event.type === "emergency_classified")).toEqual([
      { type: "emergency_classified", emergencyType: "gas", emergencyLogged: true },
    ]);
  });

  it("announces nothing when the transport does not ask for tool events", async () => {
    const { agent } = makeAgent([
      {
        deltas: [],
        content: [toolUseBlock("tu_1", "escalate_emergency", sparking)],
        stopReason: "tool_use",
        announceBlocks: true,
        toolInputDeltas: [JSON.stringify(sparking)],
      },
      endTurn("Okay."),
    ]);
    const events = await collect(agent.respond("Yes.", { signal: new AbortController().signal }));
    expect(events.some((event) => event.type === "emergency_classified")).toBe(false);
  });
});
