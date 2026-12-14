import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import type { CallContext, VoiceAgentFactory } from "../../src/agent/types.js";
import type { CallStore } from "../../src/calls/store.js";
import { ConversationHub } from "../../src/channels/hub.js";
import { TextConversationService } from "../../src/channels/service.js";
import type { Db } from "../../src/db/client.js";
import type { CallTurn } from "../../src/db/schema.js";

describe("TextConversationService queue", () => {
  it("coalesces each pending batch in order without changing persisted caller turns", async () => {
    const turns: CallTurn[] = [];
    const inputs: string[] = [];
    const histories: CallTurn[][] = [];
    const releases: Array<() => void> = [];
    const started: Array<() => void> = [];
    const waitStarted = (index: number) =>
      new Promise<void>((resolve) => {
        started[index] = resolve;
      });
    const store = {
      ensureIdentityEpoch: async () => "epoch-test",
      runWithIdentityEpoch: async <T>(_id: string, _epoch: string, fn: () => T): Promise<T> => fn(),
      appendTurn: vi.fn(async (_callId: string, turn: Partial<CallTurn>) => {
        const saved = { ...turn, id: String(turns.length), seq: turns.length } as CallTurn;
        turns.push(saved);
        return saved;
      }),
      loadContext: vi.fn(async () => ({
        call: {
          id: "call",
          channel: "sms",
          orgId: "org",
          propertyId: "property",
          sessionConfigSnapshot: null,
          pendingEmergencyCallback: false,
          historyBoundary: JSON.stringify({ version: 1, kind: "fresh" }),
        },
        property: {},
        resident: null,
        unit: null,
        openWorkOrders: [],
        recognition: {},
      })),
      listTurns: vi.fn(async () => [...turns]),
      claimGenerationLease: vi.fn(async () => true),
      releaseGenerationLease: vi.fn(async () => {}),
      touchTextCall: vi.fn(async () => {}),
    };
    const factory = {
      create: (ctx: CallContext) => ({
        async *respond(text: string) {
          const index = inputs.length;
          inputs.push(text);
          histories.push(ctx.priorTurns);
          started[index]?.();
          await new Promise<void>((resolve) => {
            releases[index] = resolve;
          });
          yield { type: "text" as const, delta: "reply" };
        },
      }),
    } as unknown as VoiceAgentFactory;
    const service = new TextConversationService({
      db: {} as Db,
      log: pino({ enabled: false }),
      callStore: store as unknown as CallStore,
      voiceAgentFactory: factory,
      hub: new ConversationHub(),
    });

    const firstStarted = waitStarted(0);
    await service.enqueue("call", "first", "epoch-test");
    await firstStarted;
    await service.enqueue("call", "second", "epoch-test");
    await service.enqueue("call", "third", "epoch-test");
    await service.enqueue("call", "fourth", "epoch-test");
    const secondStarted = waitStarted(1);
    releases[0]?.();
    await secondStarted;
    expect(inputs).toEqual(["first", "second\nthird\nfourth"]);
    expect(
      histories[1]?.filter((turn) => turn.role === "caller").map((turn) => turn.content),
    ).toEqual(["first"]);

    await service.enqueue("call", "fifth", "epoch-test");
    const thirdStarted = waitStarted(2);
    releases[1]?.();
    await thirdStarted;
    releases[2]?.();
    await service.waitFor("call");
    expect(inputs).toEqual(["first", "second\nthird\nfourth", "fifth"]);
    expect(turns.filter((turn) => turn.role === "caller").map((turn) => turn.content)).toEqual([
      "first",
      "second",
      "third",
      "fourth",
      "fifth",
    ]);
    expect(store.claimGenerationLease).toHaveBeenCalledTimes(3);
    expect(store.releaseGenerationLease).toHaveBeenCalledTimes(3);
    expect(store.releaseGenerationLease.mock.invocationCallOrder[0]).toBeLessThan(
      store.claimGenerationLease.mock.invocationCallOrder[1] as number,
    );
    expect(store.releaseGenerationLease.mock.invocationCallOrder[1]).toBeLessThan(
      store.claimGenerationLease.mock.invocationCallOrder[2] as number,
    );
  });
});

describe("TextConversationService turn durability", () => {
  function build(channel: "sms" | "web_chat", appendGate?: Promise<void>) {
    const turns: CallTurn[] = [];
    const started: string[] = [];
    const contexts: CallContext[] = [];
    const store = {
      ensureIdentityEpoch: async () => "epoch-test",
      runWithIdentityEpoch: async <T>(_id: string, _epoch: string, fn: () => T): Promise<T> => fn(),
      appendTurn: vi.fn(async (_callId: string, turn: Partial<CallTurn>) => {
        if (appendGate) await appendGate;
        const saved = { ...turn, id: String(turns.length), seq: turns.length } as CallTurn;
        turns.push(saved);
        return saved;
      }),
      loadContext: vi.fn(async () => ({
        call: {
          id: "call",
          channel,
          orgId: "org",
          propertyId: "property",
          sessionConfigSnapshot: null,
          pendingEmergencyCallback: false,
          historyBoundary: JSON.stringify({ version: 1, kind: "fresh" }),
        },
        property: {},
        resident: null,
        unit: null,
        openWorkOrders: [],
        recognition: {},
      })),
      listTurns: vi.fn(async () => [...turns]),
      claimGenerationLease: vi.fn(async () => true),
      releaseGenerationLease: vi.fn(async () => {}),
      touchTextCall: vi.fn(async () => {}),
    };
    const factory = {
      create: (ctx: CallContext) => ({
        async *respond(text: string, opts: { signal: AbortSignal }) {
          contexts.push(ctx);
          started.push(text);
          if (text === "add a note") {
            yield {
              type: "tool" as const,
              name: "add_work_order_note",
              input: { note: "Leak is worse" },
              output: "Noted.",
              isError: false,
              durationMs: 5,
            };
          }
          if (text !== "first") {
            yield { type: "text" as const, delta: "Fresh answer." };
            return;
          }
          yield { type: "text" as const, delta: "Partial answer" };
          await new Promise<void>((resolve) => {
            if (opts.signal.aborted) resolve();
            opts.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      }),
    } as unknown as VoiceAgentFactory;
    const service = new TextConversationService({
      db: {} as Db,
      log: pino({ enabled: false }),
      callStore: store as unknown as CallStore,
      voiceAgentFactory: factory,
      hub: new ConversationHub(),
    });
    return { service, turns, started, contexts };
  }

  const agentTurns = (turns: CallTurn[]) =>
    turns.filter((turn) => turn.role === "agent").map((turn) => [turn.content, turn.interrupted]);

  it("keeps a superseded web chat reply as an interrupted turn", async () => {
    const { service, turns, started } = build("web_chat");
    await service.enqueue("call", "first", "epoch-test");
    await vi.waitFor(() => expect(started).toEqual(["first"]));
    await service.enqueue("call", "second", "epoch-test");
    await service.waitFor("call");
    expect(agentTurns(turns)).toEqual([
      ["Partial answer", true],
      ["Fresh answer.", undefined],
    ]);
  });

  it("discards a superseded SMS reply because nothing was sent yet", async () => {
    const { service, turns, started } = build("sms");
    await service.enqueue("call", "first", "epoch-test");
    await vi.waitFor(() => expect(started).toEqual(["first"]));
    await service.enqueue("call", "second", "epoch-test");
    await service.waitFor("call");
    expect(agentTurns(turns)).toEqual([["Fresh answer.", undefined]]);
  });

  it("hands the agent its persisted tool turns under the single-call work order policy", async () => {
    const { service, turns, contexts } = build("sms");
    turns.push({
      id: "tool-0",
      seq: 0,
      role: "tool",
      content: "Noted.",
      toolName: "add_work_order_note",
      toolInput: {},
      toolOutput: { output: "Noted.", isError: false },
    } as unknown as CallTurn);
    await service.enqueue("call", "second", "epoch-test");
    await service.waitFor("call");
    expect(contexts[0]?.toolPolicy).toBe("single_call_work_order");
    expect(contexts[0]?.priorToolTurns?.map((turn) => turn.id)).toEqual(["tool-0"]);
  });

  it("stores a tool the agent runs as a tool turn the next message receives", async () => {
    const { service, turns, contexts } = build("sms");
    await service.enqueue("call", "add a note", "epoch-test");
    await service.waitFor("call");
    const toolTurns = turns.filter((turn) => turn.role === "tool");
    expect(
      toolTurns.map((turn) => [turn.content, turn.toolName, turn.toolInput, turn.toolOutput]),
    ).toEqual([
      [
        "Noted.",
        "add_work_order_note",
        { note: "Leak is worse" },
        { output: "Noted.", isError: false },
      ],
    ]);
    await service.enqueue("call", "second", "epoch-test");
    await service.waitFor("call");
    expect(contexts[1]?.priorToolTurns?.map((turn) => turn.id)).toEqual(
      toolTurns.map((turn) => turn.id),
    );
  });

  it("resolves enqueue only once the caller turn is stored", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { service, turns } = build("sms", gate);
    let acknowledged = false;
    const enqueued = service.enqueue("call", "hello", "epoch-test").then(() => {
      acknowledged = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(acknowledged).toBe(false);
    release();
    await enqueued;
    expect(turns.filter((turn) => turn.role === "caller").map((turn) => turn.content)).toEqual([
      "hello",
    ]);
    await service.waitFor("call");
  });
});
