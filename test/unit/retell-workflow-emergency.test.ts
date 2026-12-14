import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import type { VoiceAgentFactory } from "../../src/agent/types.js";
import type { CallStore } from "../../src/calls/store.js";
import { resolveLineRevision } from "../../src/lines/config.js";
import { RetellSession } from "../../src/retell/session.js";

describe("Retell workflow transition and emergency races", () => {
  it("keeps a newer request when a discard closing is queued", async () => {
    let epoch = "old";
    let release = () => {};
    let entered = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const call = {
      id: "call",
      propertyId: "property",
      orgId: "org",
      status: "in_progress",
      startedAt: new Date(),
      identityEpoch: "old",
      historyBoundary: '{"version":1,"kind":"fresh"}',
      sessionConfigSnapshot: JSON.stringify({
        kind: "configured",
        revision: resolveLineRevision(undefined, "property"),
      }),
      handoffReason: null as string | null,
      handoffData: null as Record<string, unknown> | null,
    };
    const send = vi.fn();
    const close = vi.fn();
    let blockedOnce = false;
    const store = {
      runWithIdentityEpoch: vi.fn(async (_id: string, expected: string, fn: () => void) => {
        if (expected === "new" && !blockedOnce) {
          blockedOnce = true;
          entered();
          await blocked;
        }
        if (expected !== epoch) throw new Error("Identity epoch mismatch");
        fn();
      }),
      syncRetellTranscript: vi.fn(async () => true),
      loadContext: vi.fn(async () => ({
        call: { ...call },
        property: {},
        resident: null,
        unit: null,
        openWorkOrders: [],
        recognition: { tier: "anonymous" },
      })),
      listTurns: vi.fn(async () => []),
      findById: vi.fn(async () => ({ ...call })),
    };
    const factory = {
      create: () => ({
        respond: async function* () {
          epoch = "new";
          call.identityEpoch = epoch;
          call.historyBoundary = '{"version":1,"kind":"discard"}';
          call.handoffReason = "emergency";
          call.handoffData = { emergencyType: "fire" };
          yield { type: "identity_reset" as const, epoch };
        },
        interrupted: vi.fn(),
        noteDtmf: vi.fn(),
      }),
    };
    const session = new RetellSession({
      callId: "call",
      configured: true,
      providerCallId: "provider",
      identityEpoch: "old",
      socket: { send, close },
      store: store as unknown as CallStore,
      factory: factory as unknown as VoiceAgentFactory,
      log: pino({ level: "silent" }),
    });
    session.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: "Fire" }],
      }),
    );
    await waiting;
    session.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 2,
        transcript: [{ role: "user", content: "Fire, help" }],
      }),
    );
    release();
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
    expect(send.mock.calls.some(([message]) => message.response_id === 1)).toBe(false);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        response_id: 2,
        content: expect.stringContaining("nine one one"),
        end_call: true,
      }),
    );
    await session.drain();
  });
  it("answers the newer request when discard recovery is interrupted", async () => {
    let epoch = "old";
    let release = () => {};
    let entered = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const call = {
      id: "call",
      propertyId: "property",
      orgId: "org",
      status: "in_progress",
      startedAt: new Date(),
      identityEpoch: "old",
      historyBoundary: '{"version":1,"kind":"fresh"}',
      sessionConfigSnapshot: JSON.stringify({
        kind: "configured",
        revision: resolveLineRevision(undefined, "property"),
      }),
      handoffReason: null as string | null,
      handoffData: null as Record<string, unknown> | null,
    };
    const send = vi.fn();
    const close = vi.fn();
    let reads = 0;
    const store = {
      runWithIdentityEpoch: vi.fn(async (_id: string, expected: string, fn: () => void) => {
        if (expected !== epoch) throw new Error("Identity epoch mismatch");
        fn();
      }),
      syncRetellTranscript: vi.fn(async () => true),
      loadContext: vi.fn(async () => ({
        call: { ...call },
        property: {},
        resident: null,
        unit: null,
        openWorkOrders: [],
        recognition: { tier: "anonymous" },
      })),
      listTurns: vi.fn(async () => []),
      findById: vi.fn(async () => {
        if (reads++ === 0) {
          entered();
          await blocked;
        }
        return { ...call };
      }),
    };
    const factory = {
      create: () => ({
        respond: async function* () {
          epoch = "new";
          call.identityEpoch = epoch;
          call.historyBoundary = '{"version":1,"kind":"discard"}';
          call.handoffReason = "emergency";
          call.handoffData = { emergencyType: "fire", callbackNumber: null };
          yield { type: "identity_reset" as const, epoch, workflow: true };
        },
        interrupted: vi.fn(),
        noteDtmf: vi.fn(),
      }),
    };
    const session = new RetellSession({
      callId: "call",
      configured: true,
      providerCallId: "provider",
      identityEpoch: "old",
      socket: { send, close },
      store: store as unknown as CallStore,
      factory: factory as unknown as VoiceAgentFactory,
      log: pino({ level: "silent" }),
    });
    session.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: "Fire" }],
      }),
    );
    await waiting;
    session.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 2,
        transcript: [{ role: "user", content: "Fire, help" }],
      }),
    );
    release();
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
    expect(send.mock.calls.some(([message]) => message.response_id === 1)).toBe(false);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        response_id: 2,
        content: expect.stringContaining("nine one one"),
        end_call: true,
      }),
    );
    await session.drain();
  });

  it("publishes a recovered emergency after the original response timed out", async () => {
    let epoch = "old";
    let release = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const call = {
      id: "call",
      propertyId: "property",
      orgId: "org",
      status: "in_progress",
      startedAt: new Date(),
      identityEpoch: "old",
      historyBoundary: '{"version":1,"kind":"fresh"}',
      sessionConfigSnapshot: JSON.stringify({
        kind: "configured",
        revision: resolveLineRevision(undefined, "property"),
      }),
      handoffReason: null as string | null,
      handoffData: null as Record<string, unknown> | null,
    };
    const send = vi.fn();
    const store = {
      runWithIdentityEpoch: vi.fn(async (_id: string, expected: string, fn: () => void) => {
        if (expected !== epoch) throw new Error("Identity epoch mismatch");
        fn();
      }),
      syncRetellTranscript: vi.fn(async () => true),
      loadContext: vi.fn(async () => ({
        call: { ...call },
        property: {},
        resident: null,
        unit: null,
        openWorkOrders: [],
        recognition: { tier: "anonymous" },
      })),
      listTurns: vi.fn(async () => []),
      findById: vi.fn(async () => ({ ...call })),
    };
    const factory = {
      create: () => ({
        respond: async function* () {
          epoch = "new";
          call.identityEpoch = epoch;
          call.handoffReason = "emergency";
          call.handoffData = { emergencyType: "property", callbackNumber: null };
          await blocked;
          yield { type: "text" as const, delta: "stale" };
        },
        interrupted: vi.fn(),
        noteDtmf: vi.fn(),
      }),
    };
    const session = new RetellSession({
      callId: "call",
      configured: true,
      providerCallId: "provider",
      identityEpoch: "old",
      responseTimeoutMs: 10,
      socket: { send, close: vi.fn() },
      store: store as unknown as CallStore,
      factory: factory as unknown as VoiceAgentFactory,
      log: pino({ level: "silent" }),
    });
    session.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: "Flood" }],
      }),
    );
    await vi.waitFor(() => expect(store.runWithIdentityEpoch).toHaveBeenCalledTimes(2));
    release();
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          response_id: 1,
          content: expect.stringContaining("What number"),
          content_complete: true,
        }),
      ),
    );
    expect(
      send.mock.calls.filter(([message]) => message.response_id === 1 && message.content_complete),
    ).toHaveLength(1);
    await session.drain();
  });
  it("publishes a persisted emergency when an external workflow transition advances the epoch", async () => {
    let epoch = "old";
    const call = {
      id: "call",
      propertyId: "property",
      orgId: "org",
      status: "in_progress",
      startedAt: new Date(),
      identityEpoch: epoch,
      historyBoundary: '{"version":1,"kind":"fresh"}',
      sessionConfigSnapshot: JSON.stringify({
        kind: "configured",
        revision: resolveLineRevision(undefined, "property"),
      }),
      handoffReason: null as string | null,
      handoffData: null as Record<string, unknown> | null,
    };
    const send = vi.fn();
    const close = vi.fn();
    const store = {
      runWithIdentityEpoch: vi.fn(async (_id: string, expected: string, fn: () => void) => {
        if (expected !== epoch) throw new Error("Identity epoch mismatch");
        fn();
      }),
      syncRetellTranscript: vi.fn(async () => true),
      loadContext: vi.fn(async () => ({
        call: { ...call },
        property: {},
        resident: null,
        unit: null,
        openWorkOrders: [],
        recognition: { tier: "anonymous" },
      })),
      listTurns: vi.fn(async () => []),
      findById: vi.fn(async () => ({ ...call })),
    };
    const factory = {
      create: () => ({
        respond: async function* () {
          epoch = "new";
          call.identityEpoch = epoch;
          call.handoffReason = "emergency";
          call.handoffData = { emergencyType: "property", callbackNumber: null };
          yield { type: "text" as const, delta: "stale content" };
        },
        interrupted: vi.fn(),
        noteDtmf: vi.fn(),
      }),
    };
    const session = new RetellSession({
      callId: "call",
      configured: true,
      providerCallId: "provider",
      identityEpoch: "old",
      socket: { send, close },
      store: store as unknown as CallStore,
      factory: factory as unknown as VoiceAgentFactory,
      log: pino({ level: "silent" }),
    });
    session.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: "There is a flood" }],
      }),
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("What number"),
          content_complete: true,
        }),
      ),
    );
    expect(send.mock.calls.some(([message]) => message.content === "stale content")).toBe(false);
    expect(close).not.toHaveBeenCalled();
    await session.drain();
  });
  it("does not close on an old publication rejected before the transition event", async () => {
    let epoch = "old";
    let releasePublication = () => {};
    let publicationEntered = () => {};
    const blocked = new Promise<void>((resolve) => {
      releasePublication = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      publicationEntered = resolve;
    });
    const send = vi.fn();
    const close = vi.fn();
    const call = {
      id: "call",
      propertyId: "property",
      status: "in_progress",
      sessionConfigSnapshot: JSON.stringify({
        kind: "configured",
        revision: resolveLineRevision(undefined, "property"),
      }),
      historyBoundary: '{"version":1,"kind":"fresh"}',
      handoffReason: null as string | null,
      handoffData: null as Record<string, unknown> | null,
      orgId: "org",
      startedAt: new Date(),
    };
    let checks = 0;
    const store = {
      runWithIdentityEpoch: vi.fn(async (_id: string, expected: string, fn: () => void) => {
        if (++checks === 2) {
          publicationEntered();
          await blocked;
        }
        if (expected !== epoch) throw new Error("Identity epoch mismatch");
        fn();
      }),
      syncRetellTranscript: vi.fn(async () => true),
      loadContext: vi.fn(async () => ({
        call: { ...call },
        property: {},
        resident: null,
        unit: null,
        openWorkOrders: [],
        recognition: { tier: "anonymous" },
      })),
      listTurns: vi.fn(async () => []),
      findById: vi.fn(async () => ({ ...call })),
    };
    const factory = {
      create: () => ({
        respond: async function* () {
          yield { type: "text" as const, delta: "old output" };
          await entered;
          epoch = "new";
          releasePublication();
          await new Promise<void>((resolve) => setImmediate(resolve));
          call.handoffReason = "emergency";
          call.handoffData = { emergencyType: "property", callbackNumber: null };
          yield { type: "identity_reset" as const, epoch, workflow: true };
        },
        interrupted: vi.fn(),
        noteDtmf: vi.fn(),
      }),
    };
    const session = new RetellSession({
      callId: "call",
      configured: true,
      providerCallId: "provider",
      identityEpoch: "old",
      socket: { send, close },
      store: store as unknown as CallStore,
      factory: factory as unknown as VoiceAgentFactory,
      log: pino({ level: "silent" }),
    });
    session.receive(
      JSON.stringify({
        interaction_type: "response_required",
        response_id: 1,
        transcript: [{ role: "user", content: "Help" }],
      }),
    );
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("What number"),
          content_complete: true,
        }),
      ),
    );
    expect(send.mock.calls.some(([message]) => message.content === "old output")).toBe(false);
    expect(close).not.toHaveBeenCalled();
    await session.drain();
  });

  it.each([false, true])(
    "continues callback collection when the transition is interrupted: %s",
    async (interrupted) => {
      let epoch = "old";
      let release = () => {};
      let entered = () => {};
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const transitionEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const send = vi.fn();
      const close = vi.fn();
      const call = {
        id: "call",
        propertyId: "property",
        status: "in_progress",
        sessionConfigSnapshot: JSON.stringify({
          kind: "configured",
          revision: resolveLineRevision(undefined, "property"),
        }),
        historyBoundary: '{"version":1,"kind":"fresh"}',
        handoffReason: null as string | null,
        handoffData: null as Record<string, unknown> | null,
        orgId: "org",
        startedAt: new Date(),
      };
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
          call: { ...call },
          property: {},
          resident: null,
          unit: null,
          openWorkOrders: [],
          recognition: { tier: "anonymous" },
        })),
        listTurns: vi.fn(async () => []),
        findById: vi.fn(async () => ({ ...call })),
        recordHandoff: vi.fn(
          async (
            _id: string,
            reason: string,
            data: Record<string, unknown>,
            _fence: unknown,
            expected: string,
          ) => {
            if (epoch !== expected) throw new Error("Identity epoch mismatch");
            call.handoffReason = reason;
            call.handoffData = data;
          },
        ),
      };
      const contexts: Array<{ pendingEmergencyCallback?: boolean }> = [];
      const factory = {
        create: (ctx: { pendingEmergencyCallback?: boolean }) => {
          contexts.push(ctx);
          return {
            respond: async function* () {
              if (contexts.length === 1) {
                epoch = "new";
                entered();
                await waiting;
                yield { type: "identity_reset" as const, epoch, workflow: true };
                yield { type: "text" as const, delta: "stale output" };
              } else {
                yield {
                  type: "end_call" as const,
                  reason: "emergency" as const,
                  handoffData: { emergencyType: "property", callbackNumber: "+15555550123" },
                };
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
        identityEpoch: "old",
        socket: { send, close },
        store: store as unknown as CallStore,
        factory: factory as unknown as VoiceAgentFactory,
        log: pino({ level: "silent" }),
      });
      const receive = (id: number, content: string) =>
        session.receive(
          JSON.stringify({
            interaction_type: "response_required",
            response_id: id,
            transcript: [{ role: "user", content }],
          }),
        );
      receive(1, "Help");
      await transitionEntered;
      call.handoffReason = "emergency";
      call.handoffData = { emergencyType: "property", callbackNumber: null };
      if (interrupted) receive(2, "What happens next?");
      release();
      if (!interrupted) {
        await vi.waitFor(() => expect(send).toHaveBeenCalled());
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({
            response_id: 1,
            content: expect.stringContaining("What number"),
            content_complete: true,
          }),
        );
        expect(send.mock.calls[0]?.[0]).not.toHaveProperty("end_call");
        receive(2, "What happens next?");
      }
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({ response_id: 2, content_complete: true }),
        ),
      );
      expect(contexts[1]?.pendingEmergencyCallback).toBe(true);
      expect(close).not.toHaveBeenCalled();
      expect(send.mock.calls.some(([message]) => message.content.includes("stale output"))).toBe(
        false,
      );
      if (interrupted)
        expect(send.mock.calls.some(([message]) => message.response_id === 1)).toBe(false);
      expect(store.recordHandoff).toHaveBeenCalledWith(
        "call",
        "emergency",
        expect.objectContaining({ callbackNumber: "+15555550123" }),
        undefined,
        "new",
      );
      await session.drain();
    },
  );
});
