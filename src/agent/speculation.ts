import { createHash, randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { type CatalogSpan, startSpan } from "../telemetry/trace.js";
import { PhysicalCall, type PhysicalClock, type PhysicalUsage } from "./physical-call.js";
import type { ModelMessage, ModelStream } from "./providers.js";

export type ModelRequestKey = string & { readonly __brand: "ModelRequestKey" };

export type ModelRequest = {
  workflowId: string | null;
  key: ModelRequestKey;
  localTime: string | null;
  saved: string;
  identity: { name: string; unit: string } | null;
};

export type PreviewMiss =
  | "different_workflow"
  | "minute_rollover"
  | "ledger_changed"
  | "identity_changed"
  | "other";

export type PreviewOutcome = { result: "hit" } | { result: "miss"; reason: PreviewMiss };

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
  );
}

export function modelRequestKey(request: {
  system: string;
  tools: readonly Anthropic.Tool[];
  messages: readonly Anthropic.MessageParam[];
}): ModelRequestKey {
  return createHash("sha256")
    .update(JSON.stringify(canonical(request)))
    .digest("hex") as ModelRequestKey;
}

export function previewOutcome(
  previews: readonly ModelRequest[],
  sent: ModelRequest,
): PreviewOutcome {
  const preview = previews.find((item) => item.workflowId === sent.workflowId);
  if (!preview) return { result: "miss", reason: "different_workflow" };
  if (preview.key === sent.key)
    return preview.localTime === sent.localTime
      ? { result: "hit" }
      : { result: "miss", reason: "minute_rollover" };
  if (preview.saved !== sent.saved) return { result: "miss", reason: "ledger_changed" };
  if (
    preview.identity?.name !== sent.identity?.name ||
    preview.identity?.unit !== sent.identity?.unit
  )
    return { result: "miss", reason: "identity_changed" };
  return { result: "miss", reason: "other" };
}

export type SwitchCandidate = {
  request: ModelRequest;
  model: string;
  open: (signal: AbortSignal) => ModelStream;
};

export type SpeculationEnd =
  | "adopted"
  | "start_failed"
  | "interrupted"
  | "closed"
  | "router_commit"
  | "unclaimed"
  | PreviewMiss;

export type SpeculationSummary = {
  streams: number;
  adopted: string | null;
  reason: SpeculationEnd;
  discardedInputTokens: number;
  discardedOutputTokens: number;
  discardedCacheReadTokens: number;
  discardedCacheWriteTokens: number;
  discardedPartialUsage: number;
  discardedAbsentUsage: number;
  discardedUnknownUsage: number;
};

class BufferedStream implements ModelStream {
  private readonly events: Anthropic.MessageStreamEvent[] = [];
  private done = false;
  private error: unknown = null;
  private wake: (() => void) | null = null;
  private message: Promise<ModelMessage> | undefined;
  private claimedAt: number | null = null;
  private produced: () => void = () => undefined;
  readonly output = new Promise<void>((resolve) => {
    this.produced = resolve;
  });
  readonly settled: Promise<void>;

  constructor(
    private readonly source: ModelStream,
    readonly physical: PhysicalCall,
  ) {
    this.settled = this.read();
  }

  private async read(): Promise<void> {
    try {
      for await (const event of this.source) {
        this.physical.event(event);
        this.events.push(event);
        if (event.type === "content_block_start" || event.type === "content_block_delta")
          this.produced();
        this.wake?.();
      }
      const message = await this.finalMessage();
      this.physical.complete(message);
    } catch (error) {
      this.error = error;
    } finally {
      this.done = true;
      this.physical.finish(this.source.request_id);
      this.wake?.();
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Anthropic.MessageStreamEvent> {
    for (let index = 0; ; ) {
      if (index < this.events.length) {
        const event = this.events[index++];
        if (event) {
          if (this.claimedAt !== null) this.physical.consume(this.claimedAt);
          yield event;
        }
        continue;
      }
      if (this.done) {
        if (this.error) throw this.error;
        return;
      }
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = null;
    }
  }

  finalMessage(): Promise<ModelMessage> {
    this.message ??= this.source.finalMessage();
    return this.message;
  }

  abort(): void {
    this.source.abort();
  }

  claim(): void {
    this.claimedAt = performance.now();
  }

  get physicalId(): string {
    return this.physical.id;
  }

  get request_id(): string | null | undefined {
    return this.source.request_id;
  }
}

export class SpeculationPool {
  private readonly streams: {
    workflowId: string | null;
    request: ModelRequest;
    stream: BufferedStream;
    controller: AbortController;
    span: CatalogSpan<"llm.speculate">;
  }[] = [];
  private reason: SpeculationEnd | null = null;
  private adopted: string | null = null;

  constructor(
    private readonly onEnd: (summary: SpeculationSummary, discarded: PhysicalUsage[]) => void,
    private readonly clock?: PhysicalClock,
    readonly race: string = randomUUID(),
  ) {}

  get ended(): boolean {
    return this.reason !== null;
  }

  get output(): Promise<void> {
    return Promise.race(this.streams.map((item) => item.stream.output));
  }

  start(candidates: readonly SwitchCandidate[]): void {
    if (this.reason) return;
    for (const candidate of candidates) {
      const controller = new AbortController();
      const physical = new PhysicalCall({
        model: candidate.model,
        workflowId: candidate.request.workflowId,
        purpose: "speculative",
        race: this.race,
        clock: this.clock,
      });
      const span = startSpan("llm.speculate", {
        "gen_ai.request.model": candidate.model,
        "tangerine.speculative": true,
        "tangerine.physical_id": physical.id,
      });
      let source: ModelStream;
      try {
        source = candidate.open(controller.signal);
      } catch (error) {
        physical.finish(null, undefined, "error");
        physical.disposition(false, "error");
        span.end();
        this.end("start_failed");
        throw error;
      }
      this.streams.push({
        workflowId: candidate.request.workflowId,
        request: candidate.request,
        stream: new BufferedStream(source, physical),
        controller,
        span,
      });
    }
  }

  claim(sent: ModelRequest): ModelStream | null {
    const startMs = this.clock ? Math.round(performance.now() - this.clock.receivedAt) : null;
    const logClaim = (result: string, physicalId: string | null, reason: string | null) =>
      this.clock?.log.info(
        {
          startMs,
          endMs: Math.round(performance.now() - this.clock.receivedAt),
          physicalId,
          workflowId: sent.workflowId,
          result,
          reason,
        },
        "speculation claim",
      );
    if (this.reason) {
      logClaim("ended", null, this.reason);
      return null;
    }
    const outcome = previewOutcome(
      this.streams.map((item) => item.request),
      sent,
    );
    if (outcome.result === "miss") {
      this.end(outcome.reason);
      logClaim("miss", null, outcome.reason);
      return null;
    }
    const claimed = this.streams.find((item) => item.workflowId === sent.workflowId);
    if (!claimed) return null;
    this.adopted = claimed.workflowId;
    claimed.stream.claim();
    this.end("adopted");
    logClaim("adopted", claimed.stream.physicalId, null);
    return claimed.stream;
  }

  end(reason: SpeculationEnd): void {
    if (this.reason) return;
    this.reason = reason;
    for (const item of this.streams) {
      item.stream.physical.disposition(
        item.workflowId === this.adopted && reason === "adopted",
        reason,
      );
      item.span.setAttribute(
        "tangerine.speculation.outcome",
        item.workflowId === this.adopted && reason === "adopted" ? "adopted" : "discarded",
      );
      void item.stream.settled.then(() => item.span.end());
    }
    const discarded = this.streams.filter(
      (item) => item.workflowId !== this.adopted || reason !== "adopted",
    );
    for (const item of discarded) {
      item.controller.abort();
      item.stream.abort();
      void item.stream.finalMessage().catch(() => undefined);
    }
    void Promise.all(discarded.map((item) => item.stream.settled)).then(() => {
      const usage = discarded.map((item) => item.stream.physical.usage);
      this.onEnd(
        {
          streams: this.streams.length,
          adopted: reason === "adopted" ? this.adopted : null,
          reason,
          discardedInputTokens: usage.reduce((sum, item) => sum + (item.input ?? 0), 0),
          discardedOutputTokens: usage.reduce((sum, item) => sum + (item.output ?? 0), 0),
          discardedCacheReadTokens: usage.reduce((sum, item) => sum + (item.cacheRead ?? 0), 0),
          discardedCacheWriteTokens: usage.reduce((sum, item) => sum + (item.cacheWrite ?? 0), 0),
          discardedPartialUsage: usage.filter((item) => item.status === "partial").length,
          discardedAbsentUsage: usage.filter((item) => item.status === "absent").length,
          discardedUnknownUsage: usage.filter((item) => item.input === null || item.output === null)
            .length,
        },
        usage,
      );
    });
  }
}
