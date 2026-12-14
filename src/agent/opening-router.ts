import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { LineRevision } from "../lines/config.js";
import { recordUsage } from "../telemetry/usage.js";
import { givenCallerName, givenCallerUnit } from "./history.js";
import { PhysicalCall, type PhysicalClock } from "./physical-call.js";
import { openingRouterPrompt } from "./prompts.js";
import type { ModelMessage, ModelProvider } from "./providers.js";

export const OPENING_ROUTER_MODEL = "claude-haiku-5-5";
export const OPENROUTER_OPENING_ROUTER_MODEL = "anthropic/claude-haiku-5.5";
export const OPENING_ROUTER_TIMEOUT_MS = 1000;

export type OpeningRoute =
  | {
      kind: "workflow";
      workflowId: string;
      callerName?: string | null;
      callerUnit?: string | null;
    }
  | { kind: "none" }
  | { kind: "error"; reason: "provider_error" | "wrong_shape" }
  | { kind: "timeout" }
  | { kind: "aborted" };

const PURPOSES = {
  report_repair: "Reporting a maintenance problem or something that needs repair.",
  request_status: "Checking on or adding to an existing repair request.",
  document_answers: "Questions answered from the property's shared documents and policies.",
  leasing_inquiry:
    "The caller wants the leasing team to follow up, or wants to leave their details or a message about renting.",
  availability_answers:
    "Questions about available homes, floor plans, bedrooms, rent, prices or fees.",
  tours: "Booking, moving, cancelling or asking about a tour of a home.",
} as const;

type RouterEntry = { id: string; name?: string; appliesWhen?: string; purpose?: string };

export function openingRouterCatalog(revision: LineRevision): RouterEntry[] {
  return revision.workflows.flatMap<RouterEntry>((workflow) =>
    !workflow.enabled
      ? []
      : workflow.kind === "builtin"
        ? workflow.builtinId === "emergencies"
          ? []
          : [{ id: workflow.id, purpose: PURPOSES[workflow.builtinId] }]
        : [
            {
              id: workflow.id,
              name: workflow.name,
              appliesWhen: workflow.appliesWhen,
              ...(workflow.outcome === "transfer"
                ? {
                    purpose:
                      "The caller explicitly asks to speak to or be connected to this department.",
                  }
                : {}),
            },
          ],
  );
}

export async function routeOpening(input: {
  provider: ModelProvider;
  revision: LineRevision;
  assistantLastSaid: string | null;
  callerSaid: string;
  signal: AbortSignal;
  clock: PhysicalClock;
  timeoutMs?: number;
  onPhysical?: (call: PhysicalCall) => void;
}): Promise<OpeningRoute> {
  const model =
    input.provider.name === "openrouter" ? OPENROUTER_OPENING_ROUTER_MODEL : OPENING_ROUTER_MODEL;
  const catalog = openingRouterCatalog(input.revision);
  const ids = catalog.map((entry) => entry.id);
  const timeout = AbortSignal.timeout(input.timeoutMs ?? OPENING_ROUTER_TIMEOUT_MS);
  const signal = AbortSignal.any([timeout, input.signal]);
  const physical = new PhysicalCall({
    model,
    workflowId: null,
    purpose: "opening_router",
    clock: input.clock,
  });
  input.onPhysical?.(physical);
  const startedAt = performance.now();
  let message: ModelMessage | undefined;
  try {
    message = await input.provider.create(
      {
        model,
        max_tokens: 128,
        system: openingRouterPrompt(catalog),
        tools: [
          {
            name: "route",
            description: "Report the workflow for the caller's request.",
            input_schema: {
              type: "object",
              properties: {
                workflow: { type: "string", enum: [...ids, "none"] },
                caller_name: {
                  type: ["string", "null"],
                  description:
                    "The caller's own name as they said it, or null if not said. Never another person's name or a guess.",
                },
                caller_unit: {
                  type: ["string", "null"],
                  description:
                    "The caller's own unit as they said it, or null if not said. Never another person's unit, a time or a guess.",
                },
              },
              required: ["workflow", "caller_name", "caller_unit"],
              additionalProperties: false,
            },
          },
        ],
        tool_choice: { type: "tool", name: "route" },
        messages: [
          {
            role: "user",
            content: JSON.stringify({
              assistantLastSaid: input.assistantLastSaid,
              callerJustSaid: input.callerSaid,
            }),
          },
        ],
      },
      { signal },
    );
    physical.complete(message);
  } catch {
    if (input.signal.aborted) return { kind: "aborted" };
    return timeout.aborted ? { kind: "timeout" } : { kind: "error", reason: "provider_error" };
  } finally {
    physical.finish(
      message?.id ?? null,
      undefined,
      message ? "ok" : input.signal.aborted || timeout.aborted ? "aborted" : "error",
    );
    const usage = physical.usage;
    recordUsage("tangerine.llm.turn", {
      model,
      channel: "voice",
      duration_ms: Math.min(Math.round(performance.now() - startedAt), 300_000),
      ...(usage.input === null ? {} : { input_tokens: usage.input }),
      ...(usage.output === null ? {} : { output_tokens: usage.output }),
      ...(usage.cacheRead ? { cache_read_tokens: usage.cacheRead } : {}),
      usage_status: usage.status,
      outcome: message ? "ok" : "error",
      purpose: "opening_router",
    });
  }
  const uses = message.content.filter(
    (block): block is Anthropic.ToolUseBlock => block.type === "tool_use",
  );
  const parsed = z
    .object({
      workflow: z.enum([...ids, "none"]),
      caller_name: z.unknown().optional().transform(givenCallerName),
      caller_unit: z.unknown().optional().transform(givenCallerUnit),
    })
    .safeParse(uses.length === 1 && uses[0]?.name === "route" ? uses[0].input : null);
  if (message.stop_reason !== "tool_use" || !parsed.success)
    return { kind: "error", reason: "wrong_shape" };
  return parsed.data.workflow === "none"
    ? { kind: "none" }
    : {
        kind: "workflow",
        workflowId: parsed.data.workflow,
        ...(parsed.data.caller_name !== undefined || parsed.data.caller_unit !== undefined
          ? {
              callerName: parsed.data.caller_name ?? null,
              callerUnit: parsed.data.caller_unit ?? null,
            }
          : {}),
      };
}
