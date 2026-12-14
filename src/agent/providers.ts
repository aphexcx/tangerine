import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import Anthropic from "@anthropic-ai/sdk";
import type { PhysicalCall } from "./physical-call.js";

export type ModelMessage = Omit<Anthropic.Message, "usage" | "stop_reason"> & {
  usage: Anthropic.Usage | null;
  stop_reason: Anthropic.Message["stop_reason"] | "unknown";
};

export type ModelStream = AsyncIterable<Anthropic.MessageStreamEvent> & {
  finalMessage(): Promise<ModelMessage>;
  abort(): void;
  /** The provider's id for the HTTP request, once its headers arrived; Anthropic support keys on it. */
  readonly request_id?: string | null | undefined;
  readonly physicalId?: string | undefined;
  readonly physical?: PhysicalCall | undefined;
};

export type ModelRequestHooks = {
  onRequest?: () => void;
  onResponse?: () => void;
};

export type ModelRequestOptions = ModelRequestHooks & { signal?: AbortSignal };

export type ModelProvider = {
  name: "anthropic" | "openai" | "openrouter";
  stream(
    params: Anthropic.MessageCreateParamsNonStreaming,
    options?: ModelRequestOptions,
  ): ModelStream;
  create(
    params: Anthropic.MessageCreateParamsNonStreaming,
    options?: ModelRequestOptions,
  ): Promise<ModelMessage>;
  classifyError(error: unknown): { retryable: boolean; aborted: boolean } | null;
};

/**
 * The SDK retries inside one call without telling the caller. Its fetch runs in the async context
 * of the call that started it, so a client built with `countedFetch` reports every attempt, and
 * when its response headers arrived, to the hooks of the call it belongs to.
 */
const requestHooks = new AsyncLocalStorage<ModelRequestHooks>();
const countedFetch = async (
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> => {
  const hooks = requestHooks.getStore();
  hooks?.onRequest?.();
  const response = await fetch(input, init);
  hooks?.onResponse?.();
  return response;
};

export function anthropicProvider(client: Anthropic): ModelProvider {
  return messagesProvider("anthropic", client, (params) => ({ params }));
}

type MessagesRequest = {
  params: Anthropic.MessageCreateParamsNonStreaming;
  headers?: Record<string, string>;
};

function messagesProvider(
  name: "anthropic" | "openrouter",
  client: Anthropic,
  prepare: (params: Anthropic.MessageCreateParamsNonStreaming) => MessagesRequest,
): ModelProvider {
  const counted = <T>(options: ModelRequestOptions | undefined, run: () => T): T =>
    requestHooks.run(options ?? {}, run);
  const send = <T>(
    params: Anthropic.MessageCreateParamsNonStreaming,
    options: ModelRequestOptions | undefined,
    run: (
      params: Anthropic.MessageCreateParamsNonStreaming,
      request: { signal?: AbortSignal; headers?: Record<string, string> },
    ) => T,
  ): T => {
    const request = prepare(params);
    return counted(options, () =>
      run(request.params, {
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(request.headers ? { headers: request.headers } : {}),
      }),
    );
  };
  return {
    name,
    stream: (params, options) =>
      send(params, options, (body, request) => client.messages.stream(body, request)),
    create: (params, options) =>
      send(params, options, (body, request) => client.messages.create(body, request)),
    classifyError(error) {
      if (error instanceof Anthropic.APIUserAbortError) return { retryable: false, aborted: true };
      if (error instanceof Anthropic.APIConnectionError) return { retryable: true, aborted: false };
      if (error instanceof Anthropic.APIError) {
        const status = error.status;
        return {
          retryable:
            status === undefined ||
            status === 408 ||
            status === 429 ||
            status >= 500 ||
            (name === "openrouter" && status === 402 && inFlightBudget(error)),
          aborted: false,
        };
      }
      return null;
    },
  };
}

export class ModelApiError extends Error {
  readonly retryAt: number | null;
  readonly retryable: boolean | undefined;
  constructor(
    readonly status: number | null,
    message: string,
    options?: ErrorOptions & { retryAt?: number; retryable?: boolean },
  ) {
    super(message, options);
    this.retryAt = options?.retryAt ?? null;
    this.retryable = options?.retryable;
    this.name = "ModelApiError";
  }
}

type Config = {
  TANGERINE_LLM_PROVIDER: "anthropic" | "openai" | "openrouter";
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
};

type ChatMessage = Record<string, unknown>;

function toChatMessages(params: Anthropic.MessageCreateParamsNonStreaming): ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (params.system) {
    const content =
      typeof params.system === "string"
        ? params.system
        : params.system.map((block) => block.text).join("\n\n");
    messages.push({ role: "system", content });
  }
  for (const message of params.messages) {
    if (typeof message.content === "string") {
      messages.push({ role: message.role, content: message.content });
      continue;
    }
    const text: string[] = [];
    const calls: ChatMessage[] = [];
    const results: ChatMessage[] = [];
    let reasoningDetails: unknown;
    for (const block of message.content) {
      if (block.type === "text") text.push(block.text);
      else if (block.type === "tool_use") {
        reasoningDetails ??= (block as typeof block & { reasoning_details?: unknown })
          .reasoning_details;
        calls.push({
          id: block.id,
          type: "function",
          function: { name: block.name, arguments: JSON.stringify(block.input) },
        });
      } else if (block.type === "tool_result") {
        const content =
          typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
        results.push({
          role: "tool",
          tool_call_id: block.tool_use_id,
          content: block.is_error ? `Error: ${content}` : content,
        });
      } else throw new Error(`Unsupported message content: ${block.type}`);
    }
    messages.push(...results);
    if (text.length || calls.length)
      messages.push({
        role: message.role,
        content: text.join("\n") || null,
        ...(calls.length ? { tool_calls: calls } : {}),
        ...(reasoningDetails === undefined ? {} : { reasoning_details: reasoningDetails }),
      });
  }
  return messages;
}

function chatBody(params: Anthropic.MessageCreateParamsNonStreaming, stream: boolean): object {
  return {
    model: params.model,
    max_completion_tokens: params.max_tokens,
    ...(/^(?:openai\/)?(?:o[134](?:-|$)|gpt-[56](?:[.-]|$))/i.test(params.model) &&
    params.output_config?.effort
      ? {
          reasoning_effort:
            params.output_config.effort === "max" ? "high" : params.output_config.effort,
        }
      : {}),
    messages: toChatMessages(params),
    ...(params.tools?.length
      ? {
          tools: params.tools.map((tool) => {
            if (!("input_schema" in tool)) throw new Error("Unsupported provider tool");
            return {
              type: "function",
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.input_schema,
                ...(tool.strict === undefined ? {} : { strict: tool.strict }),
              },
            };
          }),
        }
      : {}),
    ...(params.tool_choice?.type === "auto" ? { tool_choice: "auto" } : {}),
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  };
}

type ChatChunk = {
  id?: string;
  model?: string;
  choices?: Array<{
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      refusal?: string | null;
      reasoning_details?: unknown[] | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  } | null;
  error?: unknown;
};

function modelUsage(usage: ChatChunk["usage"]): Anthropic.Usage | null {
  if (typeof usage?.prompt_tokens !== "number" || typeof usage.completion_tokens !== "number")
    return null;
  return {
    input_tokens: usage.prompt_tokens,
    output_tokens: usage.completion_tokens,
    cache_read_input_tokens: usage.prompt_tokens_details?.cached_tokens ?? null,
    cache_creation_input_tokens: null,
  } as Anthropic.Usage;
}

type ChatCompletion = Omit<ChatChunk, "choices"> & {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
      refusal?: string | null;
      reasoning_details?: unknown[] | null;
      tool_calls?: Array<{ id?: string; function?: { name?: string; arguments: string } }>;
    };
  }>;
};

function openAIProvider(name: "openai" | "openrouter", apiKey: string): ModelProvider {
  const endpoint =
    name === "openai"
      ? "https://api.openai.com/v1/chat/completions"
      : "https://openrouter.ai/api/v1/chat/completions";
  const headers = {
    authorization: `Bearer ${apiKey}`,
    "content-type": "application/json",
    ...(name === "openrouter"
      ? { "HTTP-Referer": "https://github.com/madebywelch/tangerine", "X-Title": "Tangerine" }
      : {}),
  };
  async function request(
    params: Anthropic.MessageCreateParamsNonStreaming,
    stream: boolean,
    signal: AbortSignal,
    hooks: ModelRequestHooks | undefined,
  ): Promise<Response> {
    let response: Response;
    const body = JSON.stringify(chatBody(params, stream));
    let retryAt: number | undefined;
    let budgetLimited = false;
    let invalidDeadline = false;
    for (let attempt = 0; ; attempt++) {
      hooks?.onRequest?.();
      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers,
          body,
          signal,
        });
        hooks?.onResponse?.();
      } catch (error) {
        if (signal.aborted) throw error;
        if (attempt < 2) {
          await sleep(200 * 2 ** attempt, undefined, { signal });
          continue;
        }
        throw new ModelApiError(null, `${name} connection failed`);
      }
      if (response.ok) break;
      budgetLimited = false;
      const retryAfter = response.headers.get("retry-after");
      const seconds = retryAfter === null ? NaN : Number(retryAfter);
      const parsedAt = Number.isFinite(seconds)
        ? Date.now() + Math.max(0, seconds * 1000)
        : retryAfter
          ? Date.parse(retryAfter)
          : NaN;
      invalidDeadline =
        !Number.isNaN(seconds) &&
        (!Number.isFinite(seconds) || !Number.isFinite(parsedAt) || parsedAt > 8.64e15);
      retryAt = Number.isFinite(parsedAt) && !invalidDeadline ? parsedAt : undefined;
      if (invalidDeadline) break;
      if (name === "openrouter" && response.status === 402 && retryAt !== undefined) {
        try {
          const data = (await response.clone().json()) as {
            error?: { metadata?: { limit_source?: unknown } };
          };
          budgetLimited = data.error?.metadata?.limit_source === "openrouter_in_flight_budget";
        } catch {}
      }
      const retryable =
        budgetLimited ||
        response.status === 408 ||
        response.status === 429 ||
        response.status >= 500;
      if (attempt >= 2 || !retryable || (retryAt !== undefined && retryAt - Date.now() > 2000))
        break;
      const delay = retryAt === undefined ? 200 * 2 ** attempt : Math.max(0, retryAt - Date.now());
      await response.body?.cancel();
      await sleep(
        Math.max(0, Math.min(2000, Number.isFinite(delay) ? delay : 200 * 2 ** attempt)),
        undefined,
        { signal },
      );
    }
    if (!response.ok)
      throw new ModelApiError(response.status, `${name} request failed (${response.status})`, {
        ...(retryAt === undefined ? {} : { retryAt }),
        ...(invalidDeadline ? { retryable: false } : budgetLimited ? { retryable: true } : {}),
      });
    return response;
  }
  const provider: ModelProvider = {
    name,
    stream(params, options) {
      const controller = new AbortController();
      const timeout = AbortSignal.timeout(60_000);
      const signal = AbortSignal.any([
        controller.signal,
        timeout,
        ...(options?.signal ? [options.signal] : []),
      ]);
      let resolve!: (message: ModelMessage) => void;
      let reject!: (error: unknown) => void;
      const final = new Promise<ModelMessage>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      void final.catch(() => {});
      let consumed = false;
      const iterable = async function* (): AsyncGenerator<Anthropic.MessageStreamEvent> {
        if (consumed) throw new Error("Model stream can only be consumed once");
        consumed = true;
        let settled = false;
        try {
          const response = await request(params, true, signal, options);
          if (!response.body) throw new ModelApiError(null, `${name} returned no stream`);
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let id = "";
          let model = params.model;
          let finish: string | null = null;
          let text = "";
          let refused = false;
          const reasoningDetails: unknown[] = [];
          let usage: ChatChunk["usage"] = null;
          const calls = new Map<number, { id: string; name: string; arguments: string }>();
          let done = false;
          try {
            while (!done) {
              let part: Awaited<ReturnType<typeof reader.read>>;
              try {
                part = await reader.read();
              } catch (error) {
                if (signal.aborted) throw error;
                throw new ModelApiError(null, `${name} stream connection failed`);
              }
              buffer += decoder.decode(part.value, { stream: !part.done });
              const events = buffer.split(/\r?\n\r?\n/);
              buffer = events.pop() ?? "";
              if (part.done && buffer.trim()) {
                events.push(buffer);
                buffer = "";
              }
              for (const event of events) {
                const data = event
                  .split(/\r?\n/)
                  .filter((line) => line.startsWith("data:"))
                  .map((line) => line.slice(5).trimStart())
                  .join("\n");
                if (!data) continue;
                if (data === "[DONE]") {
                  done = true;
                  break;
                }
                let chunk: ChatChunk;
                try {
                  chunk = JSON.parse(data) as ChatChunk;
                } catch {
                  throw new ModelApiError(null, `${name} returned invalid stream data`);
                }
                if (chunk.error) {
                  const code =
                    typeof chunk.error === "object" && "code" in chunk.error
                      ? chunk.error.code
                      : null;
                  const status =
                    typeof code === "number" && Number.isInteger(code) && code >= 400 && code <= 599
                      ? code
                      : null;
                  throw new ModelApiError(status, `${name} stream failed`);
                }
                id = chunk.id ?? id;
                model = chunk.model ?? model;
                usage = chunk.usage ?? usage;
                const choice = chunk.choices?.[0];
                finish = choice?.finish_reason ?? finish;
                if (choice?.delta?.refusal) refused = true;
                for (const detail of choice?.delta?.reasoning_details ?? []) {
                  const previous = reasoningDetails.at(-1);
                  if (
                    detail &&
                    previous &&
                    typeof detail === "object" &&
                    typeof previous === "object" &&
                    "type" in detail &&
                    "type" in previous &&
                    detail.type === previous.type &&
                    (detail.type === "reasoning.text" || detail.type === "reasoning.summary") &&
                    (!("index" in detail) ||
                      !("index" in previous) ||
                      detail.index === previous.index) &&
                    (!("id" in detail) ||
                      !("id" in previous) ||
                      detail.id == null ||
                      previous.id == null ||
                      detail.id === previous.id) &&
                    (!("format" in detail) ||
                      !("format" in previous) ||
                      detail.format == null ||
                      previous.format == null ||
                      detail.format === previous.format)
                  ) {
                    const next = detail as Record<string, unknown>;
                    const current = previous as Record<string, unknown>;
                    for (const [key, value] of Object.entries(next)) {
                      if (
                        (key === "text" || key === "summary" || key === "signature") &&
                        typeof value === "string"
                      )
                        current[key] =
                          (typeof current[key] === "string" ? current[key] : "") + value;
                      else if (current[key] == null) current[key] = value;
                    }
                  } else reasoningDetails.push(detail);
                }
                const delta = choice?.delta?.content;
                if (delta) {
                  text += delta;
                  yield {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: delta },
                  };
                }
                for (const call of choice?.delta?.tool_calls ?? []) {
                  const current = calls.get(call.index) ?? { id: "", name: "", arguments: "" };
                  current.id += call.id ?? "";
                  current.name += call.function?.name ?? "";
                  current.arguments += call.function?.arguments ?? "";
                  calls.set(call.index, current);
                }
              }
              if (part.done) break;
            }
          } finally {
            await reader.cancel().catch(() => {});
          }
          if (!done || finish === null)
            throw new ModelApiError(null, `${name} stream ended prematurely`);
          const content: Anthropic.ContentBlock[] = [];
          if (text) content.push({ type: "text", text, citations: null });
          for (const call of calls.values()) {
            if (!call.id || !call.name)
              throw new ModelApiError(null, `${name} returned an incomplete tool call`);
            let input: unknown;
            try {
              input = JSON.parse(call.arguments);
            } catch {
              throw new ModelApiError(null, `${name} returned invalid tool arguments`);
            }
            content.push({
              type: "tool_use",
              id: call.id,
              name: call.name,
              input,
              caller: { type: "direct" },
              ...(name === "openrouter" &&
              reasoningDetails.length &&
              content.every((b) => b.type !== "tool_use")
                ? { reasoning_details: reasoningDetails }
                : {}),
            });
          }
          const stop =
            refused || finish === "content_filter"
              ? "refusal"
              : finish === "tool_calls"
                ? "tool_use"
                : finish === "length"
                  ? "max_tokens"
                  : "end_turn";
          settled = true;
          resolve({
            id,
            type: "message",
            role: "assistant",
            model,
            content,
            stop_reason: stop,
            stop_sequence: null,
            usage: modelUsage(usage),
          } as ModelMessage);
        } catch (error) {
          const failure =
            timeout.aborted && !controller.signal.aborted && !options?.signal?.aborted
              ? new ModelApiError(408, `${name} request timed out`)
              : error;
          settled = true;
          reject(failure);
          throw failure;
        } finally {
          if (!settled) reject(new DOMException("Stream closed", "AbortError"));
          if (!signal.aborted) controller.abort();
        }
      };
      return {
        [Symbol.asyncIterator]: iterable,
        finalMessage: async () => {
          if (!consumed)
            for await (const _event of iterable()) {
            }
          return final;
        },
        abort: () => controller.abort(),
      };
    },
    async create(params, options) {
      const timeout = AbortSignal.timeout(60_000);
      const signal = AbortSignal.any([timeout, ...(options?.signal ? [options.signal] : [])]);
      try {
        const response = await request(params, false, signal, options);
        let result: ChatCompletion;
        try {
          result = (await response.json()) as ChatCompletion;
        } catch (error) {
          if (signal.aborted) throw error;
          throw new ModelApiError(null, `${name} returned invalid response data`);
        }
        if (result.error) {
          const code =
            typeof result.error === "object" && "code" in result.error ? result.error.code : null;
          throw new ModelApiError(
            typeof code === "number" && code >= 400 && code <= 599 ? code : null,
            `${name} request failed`,
          );
        }
        const choice = result.choices?.[0];
        if (!choice?.message || !choice.finish_reason)
          throw new ModelApiError(null, `${name} returned an incomplete response`);
        const content: Anthropic.ContentBlock[] = [];
        if (choice.message.content)
          content.push({ type: "text", text: choice.message.content, citations: null });
        for (const call of choice.message.tool_calls ?? []) {
          if (!call.id || !call.function?.name)
            throw new ModelApiError(null, `${name} returned an incomplete tool call`);
          let input: unknown;
          try {
            input = JSON.parse(call.function.arguments);
          } catch {
            throw new ModelApiError(null, `${name} returned invalid tool arguments`);
          }
          content.push({
            type: "tool_use",
            id: call.id,
            name: call.function.name,
            input,
            caller: { type: "direct" },
            ...(name === "openrouter" &&
            choice.message.reasoning_details &&
            content.every((b) => b.type !== "tool_use")
              ? { reasoning_details: choice.message.reasoning_details }
              : {}),
          });
        }
        const usage = result.usage;
        return {
          id: result.id ?? "",
          type: "message",
          role: "assistant",
          model: result.model ?? params.model,
          content,
          stop_reason:
            choice.message.refusal || choice.finish_reason === "content_filter"
              ? "refusal"
              : choice.finish_reason === "tool_calls"
                ? "tool_use"
                : choice.finish_reason === "length"
                  ? "max_tokens"
                  : choice.finish_reason === "stop"
                    ? "end_turn"
                    : "unknown",
          stop_sequence: null,
          usage: modelUsage(usage),
        } as ModelMessage;
      } catch (error) {
        if (timeout.aborted && !options?.signal?.aborted)
          throw new ModelApiError(408, `${name} request timed out`);
        throw error;
      }
    },
    classifyError(error) {
      if (error instanceof Error && error.name === "AbortError")
        return { retryable: false, aborted: true };
      if (error instanceof ModelApiError)
        return {
          retryable:
            error.retryable ??
            (error.status === null ||
              error.status === 408 ||
              error.status === 429 ||
              error.status >= 500),
          aborted: false,
        };
      return null;
    },
  };
  return provider;
}

export const OPENROUTER_MESSAGES_BASE_URL = "https://openrouter.ai/api";
const OPENROUTER_ORIGIN = "https://openrouter.ai";
const OPENROUTER_ATTRIBUTION = {
  "HTTP-Referer": "https://github.com/madebywelch/tangerine",
  "X-Title": "Tangerine",
};
export const ANTHROPIC_SERVING_ONLY = { only: ["anthropic"], allow_fallbacks: false };
const KEEP_STRICT_TOOLS = { "x-anthropic-beta": "structured-outputs-2025-11-13" };
const ANTHROPIC_DEFAULT_THINKING = { type: "adaptive", display: "omitted" };

export function isOpenRouterAnthropicModel(model: string): boolean {
  return model.startsWith("anthropic/");
}

export function anthropicModelId(model: string): string {
  return isOpenRouterAnthropicModel(model)
    ? model.slice("anthropic/".length).replace(/(\d)\.(\d)/g, "$1-$2")
    : model;
}

export function sendsMessagesFormat(provider: Pick<ModelProvider, "name">, model: string): boolean {
  return (
    provider.name === "anthropic" ||
    (provider.name === "openrouter" && isOpenRouterAnthropicModel(model))
  );
}

function inFlightBudget(error: InstanceType<typeof Anthropic.APIError>): boolean {
  const body = error.error as { error?: { metadata?: { limit_source?: unknown } } } | undefined;
  return (
    !!error.headers?.get("retry-after") &&
    body?.error?.metadata?.limit_source === "openrouter_in_flight_budget"
  );
}

const THINKS_ADAPTIVELY_WHEN_UNSET = new Set([
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "claude-haiku-5-5",
]);

function openRouterMessagesRequest(
  params: Anthropic.MessageCreateParamsNonStreaming,
): MessagesRequest {
  const forced = params.tool_choice?.type === "any" || params.tool_choice?.type === "tool";
  const strict = params.tools?.some((tool) => "strict" in tool && tool.strict === true);
  return {
    params: {
      ...params,
      ...(params.thinking === undefined &&
      !forced &&
      THINKS_ADAPTIVELY_WHEN_UNSET.has(anthropicModelId(params.model))
        ? { thinking: ANTHROPIC_DEFAULT_THINKING }
        : {}),
      provider: ANTHROPIC_SERVING_ONLY,
    } as Anthropic.MessageCreateParamsNonStreaming,
    ...(strict ? { headers: KEEP_STRICT_TOOLS } : {}),
  };
}

const openRouterFetch = async (
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== OPENROUTER_ORIGIN)
    throw new Error("OpenRouter requests go only to openrouter.ai");
  const response = await countedFetch(input, init);
  const generation = response.headers.get("x-generation-id");
  if (!generation || response.headers.has("request-id")) return response;
  const headers = new Headers(response.headers);
  headers.set("request-id", generation);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

export function openRouterMessagesClient(
  apiKey: string,
  options: { maxRetries?: number; timeout?: number } = {},
): Anthropic {
  return new Anthropic({
    apiKey,
    baseURL: OPENROUTER_MESSAGES_BASE_URL,
    maxRetries: options.maxRetries ?? 2,
    timeout: options.timeout ?? 60_000,
    fetch: openRouterFetch,
    defaultHeaders: OPENROUTER_ATTRIBUTION,
  });
}

export function openRouterProvider(
  apiKey: string,
  messages: Anthropic = openRouterMessagesClient(apiKey),
): ModelProvider {
  const chat = openAIProvider("openrouter", apiKey);
  const anthropic = messagesProvider("openrouter", messages, openRouterMessagesRequest);
  const pick = (model: string) => (isOpenRouterAnthropicModel(model) ? anthropic : chat);
  return {
    name: "openrouter",
    stream: (params, options) => pick(params.model).stream(params, options),
    create: (params, options) => pick(params.model).create(params, options),
    classifyError: (error) => anthropic.classifyError(error) ?? chat.classifyError(error),
  };
}

export function createModelProvider(config: Config): ModelProvider {
  if (config.TANGERINE_LLM_PROVIDER === "anthropic") {
    if (!config.ANTHROPIC_API_KEY?.trim()) throw new Error("Missing API key for anthropic");
    return anthropicProvider(
      new Anthropic({
        apiKey: config.ANTHROPIC_API_KEY,
        maxRetries: 2,
        timeout: 60_000,
        fetch: countedFetch,
      }),
    );
  }
  const key =
    config.TANGERINE_LLM_PROVIDER === "openai" ? config.OPENAI_API_KEY : config.OPENROUTER_API_KEY;
  if (!key?.trim()) throw new Error(`Missing API key for ${config.TANGERINE_LLM_PROVIDER}`);
  return config.TANGERINE_LLM_PROVIDER === "openrouter"
    ? openRouterProvider(key)
    : openAIProvider(config.TANGERINE_LLM_PROVIDER, key);
}
