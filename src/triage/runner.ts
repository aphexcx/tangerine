import Anthropic from "@anthropic-ai/sdk";
import { SpanKind } from "@opentelemetry/api";
import {
  anthropicProvider,
  ModelApiError,
  type ModelMessage,
  type ModelProvider,
  sendsMessagesFormat,
} from "../agent/providers.js";
import type { Db } from "../db/client.js";
import { searchDocuments } from "../documents/search.js";
import type { Logger } from "../logger.js";
import { type CatalogSpan, recordFailure, startSpan } from "../telemetry/trace.js";
import { TRIAGE_SYSTEM_PROMPT, triageUserMessage } from "./prompts.js";
import {
  type KnownChunk,
  SEARCH_DOCUMENTS_TOOL,
  SearchDocumentsInput,
  SUBMIT_TRIAGE_TOOL,
  TriageValidationError,
  validateTriage,
} from "./schema.js";
import type { TriageInput, TriageResult, TriageRunner } from "./types.js";

export const TRIAGE_ERROR_KINDS = ["api", "validation", "did_not_submit", "refusal"] as const;
export type TriageErrorKind = (typeof TRIAGE_ERROR_KINDS)[number];

export class TriageError extends Error {
  readonly kind: TriageErrorKind;
  readonly retryable: boolean;
  readonly retryLimit: number | null;
  readonly retryAt: number | null;
  constructor(
    kind: TriageErrorKind,
    message: string,
    options: { cause?: unknown; retryable?: boolean; retryAt?: number | null } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "TriageError";
    this.kind = kind;
    this.retryable = options.retryable ?? kind !== "refusal";
    this.retryAt = options.retryAt ?? null;
    this.retryLimit = kind === "validation" || kind === "did_not_submit" ? 2 : null;
  }
}

const MAX_ITERATIONS = 10;
const MAX_TOKENS = 8000;
const SEARCH_LIMIT = 6;
const MAX_VALIDATION_FAILURES = 2;
const NUDGE = "Call submit_triage now with your decision.";
/** Tools and system are byte-identical across runs; one breakpoint on the system block caches both. */
const SYSTEM: Anthropic.TextBlockParam[] = [
  { type: "text", text: TRIAGE_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
];

function classifyApiError(err: unknown, provider: ModelProvider): TriageError {
  if (err instanceof TriageError) return err;
  if (err instanceof Anthropic.APIUserAbortError) {
    return new TriageError("api", "triage: provider request aborted", {
      cause: err,
      retryable: false,
    });
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new TriageError("api", `triage: connection error: ${err.message}`, { cause: err });
  }
  if (err instanceof Anthropic.APIError) {
    const status = err.status;
    const transient = status === undefined || status === 429 || status === 408 || status >= 500;
    return new TriageError("api", `triage: API error ${status ?? "?"}: ${err.message}`, {
      cause: err,
      retryable: transient,
    });
  }
  const classification = provider.classifyError(err);
  if (classification)
    return new TriageError("api", "triage: provider request failed", {
      cause: err,
      retryable: classification.retryable,
      retryAt: err instanceof ModelApiError ? err.retryAt : null,
    });
  throw err;
}

/** Converts response blocks to request params. Thinking blocks must round-trip for tool use. */
function toAssistantParams(content: Anthropic.ContentBlock[]): Anthropic.ContentBlockParam[] {
  const params: Anthropic.ContentBlockParam[] = [];
  for (const block of content) {
    switch (block.type) {
      case "text":
        if (block.text.length > 0) params.push({ type: "text", text: block.text });
        break;
      case "tool_use":
        params.push({
          type: "tool_use",
          id: block.id,
          name: block.name,
          input: block.input,
          ...((block as typeof block & { reasoning_details?: unknown }).reasoning_details ===
          undefined
            ? {}
            : {
                reasoning_details: (block as typeof block & { reasoning_details?: unknown })
                  .reasoning_details,
              }),
        });
        break;
      case "thinking":
        params.push({ type: "thinking", thinking: block.thinking, signature: block.signature });
        break;
      case "redacted_thinking":
        params.push({ type: "redacted_thinking", data: block.data });
        break;
      default:
        break;
    }
  }
  return params;
}

export class ClaudeTriageRunner implements TriageRunner {
  private readonly provider: ModelProvider;
  private readonly db: Db;
  readonly model: string;
  private readonly log: Logger;

  constructor(deps: {
    anthropic?: Anthropic;
    provider?: ModelProvider;
    db: Db;
    model: string;
    log: Logger;
  }) {
    if (!deps.provider && !deps.anthropic) throw new Error("Model provider is required");
    this.provider = deps.provider ?? anthropicProvider(deps.anthropic as Anthropic);
    this.db = deps.db;
    this.model = deps.model;
    this.log = deps.log.child({ module: "triage" });
  }

  private modelSpan(iteration: number): CatalogSpan<"triage.llm"> {
    return startSpan(
      "triage.llm",
      {
        "gen_ai.system": this.provider.name,
        "gen_ai.request.model": this.model,
        "gen_ai.operation.name": "chat",
        "gen_ai.request.iteration": iteration,
      },
      SpanKind.CLIENT,
    );
  }

  /** Token counts are only known once the message is complete, so they are set on the way out. */
  private endModelSpan(span: CatalogSpan<"triage.llm">, usage: Anthropic.Usage | null): void {
    if (usage)
      span.setAttributes({
        "gen_ai.usage.input_tokens": usage.input_tokens,
        "gen_ai.usage.output_tokens": usage.output_tokens,
        ...(usage.cache_read_input_tokens === null || usage.cache_read_input_tokens === undefined
          ? {}
          : { "gen_ai.usage.cache_read.input_tokens": usage.cache_read_input_tokens }),
      });
    span.end();
  }

  async run(input: TriageInput): Promise<TriageResult> {
    const log = this.log.child({ orgId: input.orgId, propertyId: input.propertyId });
    const messages: Anthropic.MessageParam[] = [
      { role: "user", content: triageUserMessage(input) },
    ];
    const knownChunks = new Map<string, KnownChunk>();
    let nudged = false;
    let validationFailures = 0;

    for (let iteration = 1; iteration <= MAX_ITERATIONS; iteration++) {
      let message: ModelMessage;
      const span = this.modelSpan(iteration);
      try {
        const params: Anthropic.MessageCreateParamsNonStreaming = {
          model: this.model,
          max_tokens: MAX_TOKENS,
          system: SYSTEM,
          tools: [SEARCH_DOCUMENTS_TOOL, SUBMIT_TRIAGE_TOOL],
          messages,
          output_config: { effort: "high" },
        };
        message = sendsMessagesFormat(this.provider, this.model)
          ? await this.provider.stream(params).finalMessage()
          : await this.provider.create(params);
        if (message.stop_reason === "unknown") message = { ...message, stop_reason: "end_turn" };
        this.endModelSpan(span, message.usage);
      } catch (err) {
        recordFailure(span, err);
        span.end();
        const classified = classifyApiError(err, this.provider);
        log.error({ err: classified, iteration }, "triage: model call failed");
        throw classified;
      }

      log.debug(
        {
          iteration,
          stopReason: message.stop_reason,
          inputTokens: message.usage?.input_tokens,
          outputTokens: message.usage?.output_tokens,
          cacheReadInputTokens: message.usage?.cache_read_input_tokens,
          cacheCreationInputTokens: message.usage?.cache_creation_input_tokens,
        },
        "triage: model turn",
      );

      if (message.stop_reason === "refusal") {
        throw new TriageError("refusal", "triage: model refused");
      }
      if (message.stop_reason === "max_tokens") {
        throw new TriageError("did_not_submit", "triage: response truncated at max_tokens");
      }

      const toolUses = message.content.filter(
        (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
      );
      const submit = toolUses.find((t) => t.name === SUBMIT_TRIAGE_TOOL.name);
      if (submit) {
        let result: TriageResult;
        try {
          result = validateTriage(submit.input, knownChunks, this.model, log);
        } catch (err) {
          if (!(err instanceof TriageValidationError)) throw err;
          validationFailures++;
          log.warn(
            { issues: err.issues, iteration, validationFailures },
            "triage: submit_triage rejected",
          );
          if (validationFailures >= MAX_VALIDATION_FAILURES) {
            throw new TriageError("validation", err.message, { cause: err });
          }
          // Every tool_use needs a tool_result: the bad submit gets the issues, the rest run.
          const results: Anthropic.ToolResultBlockParam[] = [];
          for (const use of toolUses) {
            results.push(
              use.name === SUBMIT_TRIAGE_TOOL.name
                ? {
                    type: "tool_result",
                    tool_use_id: use.id,
                    is_error: true,
                    content: `Invalid submit_triage input: ${err.issues.join("; ")}. Fix these fields and call submit_triage again.`,
                  }
                : await this.runTool(use, input, knownChunks, log),
            );
          }
          messages.push({ role: "assistant", content: toAssistantParams(message.content) });
          messages.push({ role: "user", content: results });
          continue;
        }
        log.info(
          {
            iteration,
            category: result.category,
            urgency: result.urgency,
            responsibility: result.responsibility,
            citations: result.citations.length,
            confidence: result.confidence,
          },
          "triage: submitted",
        );
        return result;
      }

      if (toolUses.length > 0) {
        const results: Anthropic.ToolResultBlockParam[] = [];
        for (const use of toolUses) {
          results.push(await this.runTool(use, input, knownChunks, log));
        }
        messages.push({ role: "assistant", content: toAssistantParams(message.content) });
        messages.push({ role: "user", content: results });
        continue;
      }

      if (!nudged) {
        nudged = true;
        log.warn({ iteration }, "triage: model ended without submit_triage, nudging");
        const assistant = toAssistantParams(message.content);
        if (assistant.length > 0) messages.push({ role: "assistant", content: assistant });
        messages.push({ role: "user", content: NUDGE });
        continue;
      }
      throw new TriageError("did_not_submit", "triage: model did not submit");
    }
    throw new TriageError(
      "did_not_submit",
      `triage: model did not submit within ${MAX_ITERATIONS} turns`,
    );
  }

  private async runTool(
    use: Anthropic.ToolUseBlock,
    input: TriageInput,
    knownChunks: Map<string, KnownChunk>,
    log: Logger,
  ): Promise<Anthropic.ToolResultBlockParam> {
    if (use.name !== SEARCH_DOCUMENTS_TOOL.name) {
      log.warn({ tool: use.name }, "triage: unknown tool requested");
      return {
        type: "tool_result",
        tool_use_id: use.id,
        is_error: true,
        content: `Unknown tool "${use.name}". Available: search_documents, submit_triage.`,
      };
    }
    const parsed = SearchDocumentsInput.safeParse(use.input);
    if (!parsed.success) {
      log.warn({ issues: parsed.error.issues }, "triage: invalid search_documents input");
      return {
        type: "tool_result",
        tool_use_id: use.id,
        is_error: true,
        content: "Invalid input: expected { query: string }.",
      };
    }
    const hits = await searchDocuments(
      this.db,
      {
        orgId: input.orgId,
        propertyId: input.propertyId,
        ...(input.allowedPropertyIds === undefined
          ? {}
          : { allowedPropertyIds: input.allowedPropertyIds }),
      },
      parsed.data.query,
      SEARCH_LIMIT,
    );
    for (const hit of hits) {
      knownChunks.set(hit.chunkId, { documentId: hit.documentId, content: hit.content });
    }
    log.debug({ query: parsed.data.query, hits: hits.length }, "triage: search_documents");
    return {
      type: "tool_result",
      tool_use_id: use.id,
      content:
        hits.length === 0
          ? "No matching document chunks."
          : hits
              .map(
                (h) => `[chunk ${h.chunkId}] ${h.documentTitle} (${h.documentKind}): ${h.content}`,
              )
              .join("\n\n"),
    };
  }
}
