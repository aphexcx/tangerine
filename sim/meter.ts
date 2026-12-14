import type Anthropic from "@anthropic-ai/sdk";
import { anthropicModelId } from "../src/agent/providers.js";

export const ROLES = ["voice", "triage", "caller", "judge"] as const;
export type Role = (typeof ROLES)[number];

/** USD per million tokens. Anthropic list prices as of October 2026; Haiku's under-100k-token tier. */
type Price = { input: number; output: number; cacheWrite: number; cacheRead: number };
const PRICES: Record<string, Price> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
};

export function priceFor(model: string): Price {
  const price = PRICES[anthropicModelId(model)];
  if (!price) {
    throw new Error(`No price for model ${model}; add it to sim/meter.ts before running it.`);
  }
  return price;
}

export class BudgetExceededError extends Error {
  constructor(capUsd: number) {
    super(`Spend cap of $${capUsd.toFixed(2)} reached; no further model requests are sent.`);
    this.name = "BudgetExceededError";
  }
}

export type UsageRecord = {
  role: Role;
  model: string;
  conversationId: string;
  turn: number | null;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens?: number | null;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  latencyMs: number;
  firstTokenMs: number | null;
  incomplete: boolean;
  maxTokens: number;
};

type Usage = Pick<
  Anthropic.Usage,
  | "input_tokens"
  | "output_tokens"
  | "cache_read_input_tokens"
  | "cache_creation_input_tokens"
  | "output_tokens_details"
>;

/** Tool-use system prompt and per-request framing the character estimate does not see. */
const OVERHEAD_TOKENS = 1000;

export class Meter {
  readonly records: UsageRecord[] = [];
  readonly refused = new Set<string>();
  private spent = 0;
  private reserved = 0;
  private tripped = false;

  constructor(
    readonly capUsd: number,
    private readonly onSettle?: (record: UsageRecord) => void,
  ) {}

  get spentUsd(): number {
    return this.spent;
  }

  get exceeded(): boolean {
    return this.tripped;
  }

  reserve(
    params: Pick<
      Anthropic.MessageStreamParams,
      "model" | "max_tokens" | "system" | "messages" | "tools"
    >,
  ): number {
    const price = priceFor(params.model);
    const promptChars = JSON.stringify([params.system, params.messages, params.tools]).length;
    const worstCase =
      ((Math.ceil(promptChars / 2.5) + OVERHEAD_TOKENS) * Math.max(price.input, price.cacheWrite) +
        params.max_tokens * price.output) /
      1e6;
    if (this.tripped || this.spent + this.reserved + worstCase > this.capUsd) {
      this.tripped = true;
      throw new BudgetExceededError(this.capUsd);
    }
    this.reserved += worstCase;
    return worstCase;
  }

  settle(reservation: number, record: Omit<UsageRecord, "costUsd">): UsageRecord {
    const price = priceFor(record.model);
    const tokenCost =
      (record.inputTokens * price.input +
        record.outputTokens * price.output +
        record.cacheReadTokens * price.cacheRead +
        record.cacheWriteTokens * price.cacheWrite) /
      1e6;
    const outputCeiling = (record.maxTokens * price.output) / 1e6;
    const sawUsage = record.inputTokens + record.cacheReadTokens + record.cacheWriteTokens > 0;
    const costUsd = !record.incomplete
      ? tokenCost
      : sawUsage
        ? tokenCost + outputCeiling
        : reservation;
    this.reserved -= reservation;
    this.spent += costUsd;
    const full = { ...record, costUsd };
    this.records.push(full);
    this.onSettle?.(full);
    return full;
  }
}

export type MeterTag = { role: Role; conversationId: string; turn: () => number | null };

export function meterClient(client: Anthropic, meter: Meter, tag: MeterTag): Anthropic {
  const original = client.messages.stream.bind(client.messages);
  client.messages.stream = ((params: Anthropic.MessageStreamParams, options) => {
    let reservation: number;
    try {
      reservation = meter.reserve(params);
    } catch (err) {
      meter.refused.add(tag.conversationId);
      throw err;
    }
    const turn = tag.turn();
    const startedAt = performance.now();
    let firstTokenMs: number | null = null;
    let snapshotUsage: Usage | undefined;
    let settled = false;
    const settle = (usage: Usage | undefined, incomplete: boolean) => {
      if (settled) return;
      settled = true;
      meter.settle(reservation, {
        role: tag.role,
        model: params.model,
        conversationId: tag.conversationId,
        turn,
        inputTokens: usage?.input_tokens ?? 0,
        outputTokens: usage?.output_tokens ?? 0,
        thinkingTokens: usage?.output_tokens_details?.thinking_tokens ?? null,
        cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
        cacheWriteTokens: usage?.cache_creation_input_tokens ?? 0,
        latencyMs: performance.now() - startedAt,
        firstTokenMs,
        incomplete,
        maxTokens: params.max_tokens,
      });
    };
    const stream = (() => {
      try {
        return original(params, options);
      } catch (err) {
        settle(undefined, false);
        throw err;
      }
    })();
    stream.on("streamEvent", (event, snapshot) => {
      snapshotUsage = { ...snapshot.usage };
      if (firstTokenMs === null && event.type === "content_block_delta") {
        firstTokenMs = performance.now() - startedAt;
      }
    });
    stream.on("finalMessage", (message) => settle(message.usage, false));
    const unfinished = () => settle(snapshotUsage, snapshotUsage !== undefined);
    stream.on("abort", () => settle(snapshotUsage, true));
    stream.on("error", unfinished);
    stream.on("end", unfinished);
    return stream;
  }) as typeof client.messages.stream;
  return client;
}
