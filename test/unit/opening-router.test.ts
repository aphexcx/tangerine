import type Anthropic from "@anthropic-ai/sdk";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { routeOpening } from "../../src/agent/opening-router.js";
import { ModelRequestLedger, type ModelRequestRecord } from "../../src/agent/physical-call.js";
import type { ModelMessage, ModelProvider } from "../../src/agent/providers.js";
import { resolveLineRevision } from "../../src/lines/config.js";

const CALLER_WORDS = "my kitchen sink at 4B is leaking onto the floor";

function routed(input: unknown): ModelMessage {
  return {
    id: "msg_router",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content: [
      { type: "tool_use", id: "tu_route", name: "route", input, caller: { type: "direct" } },
    ],
    stop_reason: "tool_use",
    stop_sequence: null,
    stop_details: null,
    container: null,
    diagnostics: null,
    usage: { input_tokens: 321, output_tokens: 7 } as Anthropic.Usage,
  };
}

function provider(create: ModelProvider["create"]): ModelProvider {
  return {
    name: "anthropic",
    stream: () => {
      throw new Error("the router never streams");
    },
    create,
    classifyError: () => null,
  };
}

async function route(create: ModelProvider["create"], timeoutMs = 1000) {
  const rows: ModelRequestRecord[] = [];
  const lines: string[] = [];
  const result = await routeOpening({
    provider: provider(create),
    revision: resolveLineRevision(undefined, "prop_1"),
    assistantLastSaid: "Thanks for calling. How can I help?",
    callerSaid: CALLER_WORDS,
    signal: new AbortController().signal,
    clock: {
      receivedAt: performance.now(),
      log: pino({}, { write: (line: string) => lines.push(line) }),
      responseId: 1,
      ledger: new ModelRequestLedger((row) => rows.push(row)),
    },
    timeoutMs,
  });
  return { result, rows, lines };
}

describe("opening router", () => {
  it("returns a workflow id from the catalog, or none", async () => {
    expect((await route(async () => routed({ workflow: "report_repair" }))).result).toEqual({
      kind: "workflow",
      workflowId: "report_repair",
    });
    expect((await route(async () => routed({ workflow: "none" }))).result).toEqual({
      kind: "none",
    });
  });

  it("refuses an answer that names a workflow outside the catalog", async () => {
    for (const workflow of ["emergencies", "billing_disputes"]) {
      expect((await route(async () => routed({ workflow }))).result).toEqual({
        kind: "error",
        reason: "wrong_shape",
      });
    }
  });

  it("treats an answer later than its timeout as a timeout and a provider failure as an error", async () => {
    const late = await route(
      (_params, options) =>
        new Promise((_resolve, reject) =>
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          }),
        ),
      20,
    );
    expect(late.result).toEqual({ kind: "timeout" });
    const failed = await route(async () => {
      throw new Error("upstream 500");
    });
    expect(failed.result).toEqual({ kind: "error", reason: "provider_error" });
  });

  it("records its duration and usage but neither the prompt nor the caller's words", async () => {
    const { rows, lines } = await route(async () => routed({ workflow: "report_repair" }));
    expect(rows).toEqual([
      expect.objectContaining({
        purpose: "opening_router",
        model: "claude-haiku-5-5",
        outcome: "ok",
        inputTokens: 321,
        outputTokens: 7,
        endMs: expect.any(Number),
      }),
    ]);
    const recorded = JSON.stringify([rows, lines]);
    for (const text of [CALLER_WORDS, "Thanks for calling", "Reporting a maintenance problem"])
      expect(recorded).not.toContain(text);
  });
});
