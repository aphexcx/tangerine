import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import { EMERGENCY_DEFINITION } from "../../src/agent/emergency.js";
import { ModelRequestLedger, type ModelRequestRecord } from "../../src/agent/physical-call.js";
import { RoutingSafetyError } from "../../src/agent/routing-safety-error.js";
import type { ClaudeVoiceAgentDeps } from "../../src/agent/voice-agent.js";
import { ClaudeVoiceAgentFactory } from "../../src/agent/voice-agent.js";

describe("routing emergency safety check", () => {
  it("rejects conflicting duplicate emergency decisions", async () => {
    const factory = new ClaudeVoiceAgentFactory({
      model: "test",
      provider: {
        create: vi.fn().mockResolvedValue({
          stop_reason: "end_turn",
          content: [{ type: "text", text: '{"emergency":true,"emergency":false}' }],
        }),
      },
    } as unknown as ClaudeVoiceAgentDeps);
    await expect(
      factory.classifyRoutingEmergency(["Please connect me"], new AbortController().signal),
    ).rejects.toMatchObject({ category: "wrong_shape" });
  });
  it("categorizes model refusals", async () => {
    const factory = new ClaudeVoiceAgentFactory({
      model: "test",
      provider: { create: vi.fn().mockResolvedValue({ stop_reason: "refusal", content: [] }) },
    } as unknown as ClaudeVoiceAgentDeps);
    await expect(
      factory.classifyRoutingEmergency(["Please connect me"], new AbortController().signal),
    ).rejects.toMatchObject({ category: "refusal" });
  });
  it.each([
    [
      { stop_reason: "end_turn", content: [{ type: "text", text: "The answer is false" }] },
      "not_json",
    ],
    [
      { stop_reason: "end_turn", content: [{ type: "text", text: '{"emergency":"false"}' }] },
      "wrong_shape",
    ],
    [{ stop_reason: "end_turn", content: [{ type: "thinking" }] }, "wrong_shape"],
    [
      {
        stop_reason: "end_turn",
        content: [
          { type: "text", text: '{"emergency":false}' },
          { type: "text", text: '{"emergency":false}' },
        ],
      },
      "wrong_shape",
    ],
    [{ stop_reason: "max_tokens", content: [{ type: "thinking" }] }, "max_tokens"],
  ])("rejects ambiguous or incomplete output with category %#", async (response, category) => {
    const factory = new ClaudeVoiceAgentFactory({
      model: "test",
      provider: { create: vi.fn().mockResolvedValue(response) },
    } as unknown as ClaudeVoiceAgentDeps);
    await expect(
      factory.classifyRoutingEmergency(["Please connect me"], new AbortController().signal),
    ).rejects.toMatchObject({ category });
  });

  it.each([
    [{ stop_reason: "max_tokens", content: [{ type: "thinking" }] }, "error"],
    [{ stop_reason: "end_turn", content: [{ type: "text", text: '{"emergency":false}' }] }, "ok"],
  ])(
    "stores a rejected answer as an error and an accepted one as ok (%#)",
    async (response, outcome) => {
      const rows: ModelRequestRecord[] = [];
      const factory = new ClaudeVoiceAgentFactory({
        model: "test",
        provider: {
          create: vi.fn().mockResolvedValue({ id: "msg-check", usage: null, ...response }),
        },
      } as unknown as ClaudeVoiceAgentDeps);
      await factory
        .classifyRoutingEmergency(["Please connect me"], new AbortController().signal, {
          clock: {
            receivedAt: performance.now(),
            log: pino({ level: "silent" }),
            ledger: new ModelRequestLedger((row) => rows.push(row)),
          },
        })
        .catch(() => undefined);
      expect(rows).toEqual([
        expect.objectContaining({
          purpose: "emergency_check",
          raceId: null,
          used: true,
          outcome,
          providerRequestId: "msg-check",
        }),
      ]);
    },
  );

  it("classifies provider errors without exposing their contents", async () => {
    const factory = new ClaudeVoiceAgentFactory({
      model: "test",
      provider: { create: vi.fn().mockRejectedValue(new Error("caller details")) },
    } as unknown as ClaudeVoiceAgentDeps);
    await expect(
      factory.classifyRoutingEmergency(["Please connect me"], new AbortController().signal),
    ).rejects.toEqual(new RoutingSafetyError("provider_error"));
  });

  it("classifies with the shared emergency definition", async () => {
    const create = vi.fn().mockResolvedValue({
      stop_reason: "end_turn",
      content: [{ type: "text", text: '{"emergency":false}' }],
    });
    const factory = new ClaudeVoiceAgentFactory({
      model: "test",
      provider: { create },
    } as unknown as ClaudeVoiceAgentDeps);
    await factory.classifyRoutingEmergency(["Please connect me"], new AbortController().signal);
    expect(create.mock.calls[0]?.[0]?.system).toContain(EMERGENCY_DEFINITION);
  });

  it("uses the supported no-pre-response-thinking mode for the configured model", async () => {
    const create = vi.fn().mockResolvedValue({
      stop_reason: "end_turn",
      content: [{ type: "text", text: '{"emergency":false}' }],
    });
    const factory = new ClaudeVoiceAgentFactory({
      model: "claude-sonnet-5-5",
      provider: { name: "anthropic", create },
    } as unknown as ClaudeVoiceAgentDeps);
    await factory.classifyRoutingEmergency(["Please connect me"], new AbortController().signal);
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      max_tokens: 128,
      thinking: { type: "between_tools" },
    });
  });
  it("accepts a single strict JSON answer alongside thinking", async () => {
    const factory = new ClaudeVoiceAgentFactory({
      model: "test",
      provider: {
        create: vi.fn().mockResolvedValue({
          stop_reason: "end_turn",
          content: [
            { type: "thinking", thinking: "private", signature: "sig" },
            { type: "text", text: '{"emergency":false}' },
          ],
        }),
      },
    } as unknown as ClaudeVoiceAgentDeps);
    expect(
      await factory.classifyRoutingEmergency(["Please connect me"], new AbortController().signal),
    ).toBe(false);
  });

  it("fails closed when the model reaches its output limit", async () => {
    const factory = new ClaudeVoiceAgentFactory({
      model: "test",
      provider: {
        create: vi.fn().mockResolvedValue({
          stop_reason: "max_tokens",
          content: [{ type: "text", text: '{"emergency":false}' }],
        }),
      },
    } as unknown as ClaudeVoiceAgentDeps);
    await expect(
      factory.classifyRoutingEmergency(["Please connect me"], new AbortController().signal),
    ).rejects.toThrow();
  });

  it("returns only the strict boolean and rejects extra output", async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce({
        stop_reason: "end_turn",
        content: [{ type: "text", text: '{"emergency":true}' }],
      })
      .mockResolvedValueOnce({
        stop_reason: "end_turn",
        content: [{ type: "text", text: '{"emergency":true,"reason":"fire"}' }],
      });
    const factory = new ClaudeVoiceAgentFactory({
      model: "test",
      provider: { create },
    } as unknown as ClaudeVoiceAgentDeps);
    expect(
      await factory.classifyRoutingEmergency(
        ["A pipe burst, water is rising"],
        new AbortController().signal,
      ),
    ).toBe(true);
    expect(create.mock.calls[0]?.[0].messages).toEqual([
      { role: "user", content: JSON.stringify(["A pipe burst, water is rising"]) },
    ]);
    await expect(
      factory.classifyRoutingEmergency(["I need leasing"], new AbortController().signal),
    ).rejects.toThrow();
  });
});
