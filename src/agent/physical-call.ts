import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import type { ModelRequestOutcome, ModelRequestPurpose } from "../db/schema.js";
import type { Logger } from "../logger.js";
import type { ModelMessage } from "./providers.js";

export type PhysicalUsage = {
  model: string;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  status: "complete" | "partial" | "absent";
};

export type ModelRequestRecord = {
  responseId: number | null;
  iteration: number | null;
  purpose: ModelRequestPurpose;
  raceId: string | null;
  used: boolean;
  model: string;
  workflowId: string | null;
  startedAt: Date;
  startMs: number;
  firstEventMs: number | null;
  firstTextMs: number | null;
  endMs: number;
  outcome: ModelRequestOutcome;
  stopReason: string | null;
  retries: number | null;
  spokenChars: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  usageStatus: PhysicalUsage["status"];
  providerRequestId: string | null;
};

export type AnswerFacts = {
  iteration: number;
  firstTextAt: number | null;
  outcome: Exclude<ModelRequestOutcome, "discarded">;
  stopReason: string | null;
  retries: number | null;
  spokenChars: number | null;
};

export class ModelRequestLedger {
  private readonly open = new Set<PhysicalCall>();
  private closed = false;

  constructor(private readonly write: (row: ModelRequestRecord) => void) {}

  track(call: PhysicalCall): void {
    if (this.closed) return;
    this.open.add(call);
  }

  hand(call: PhysicalCall, row: ModelRequestRecord): void {
    this.open.delete(call);
    this.write(row);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const call of [...this.open]) call.close();
  }
}

export type PhysicalClock = {
  receivedAt: number;
  log: Logger;
  responseId?: number | null;
  ledger?: ModelRequestLedger;
};

export class PhysicalCall {
  readonly id = randomUUID();
  private readonly startedAt = performance.now();
  private readonly wallStartedAt = new Date();
  private firstEventAt: number | null = null;
  private finishedAt: number | null = null;
  private providerRequestId: string | null = null;
  private outcome: ModelRequestOutcome | null = null;
  private race: string | null;
  private used = true;
  private disposed = false;
  private answer: AnswerFacts | null = null;
  private emitted = false;
  private consumed = false;
  readonly usage: PhysicalUsage;

  constructor(
    private readonly options: {
      model: string;
      workflowId: string | null;
      purpose: ModelRequestPurpose;
      race?: string;
      clock: PhysicalClock | undefined;
    },
  ) {
    this.race = options.race ?? null;
    this.usage = {
      model: options.model,
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      status: "absent",
    };
    options.clock?.ledger?.track(this);
    this.info({ atMs: this.at(this.startedAt) }, "model physical stream started");
  }

  private at(time = performance.now()): number {
    return Math.round(time - (this.options.clock?.receivedAt ?? this.startedAt));
  }

  private info(fields: object, message: string): void {
    this.options.clock?.log.info(
      {
        physicalId: this.id,
        workflowId: this.options.workflowId,
        speculative: this.options.purpose === "speculative",
        ...(this.options.purpose === "answer" || this.options.purpose === "speculative"
          ? {}
          : { purpose: this.options.purpose }),
        ...fields,
      },
      message,
    );
  }

  event(event: Anthropic.MessageStreamEvent): void {
    if (this.firstEventAt === null) {
      this.firstEventAt = performance.now();
      this.info(
        {
          atMs: this.at(this.firstEventAt),
          latencyMs: Math.round(this.firstEventAt - this.startedAt),
        },
        "model physical first event",
      );
    }
    if (event.type === "message_start")
      this.report(event.message.model, event.message.usage, false);
    if (event.type === "message_delta") {
      this.usage.output = event.usage.output_tokens;
      if (event.usage.input_tokens != null) this.usage.input = event.usage.input_tokens;
      if (event.usage.cache_read_input_tokens != null)
        this.usage.cacheRead = event.usage.cache_read_input_tokens;
      if (event.usage.cache_creation_input_tokens != null)
        this.usage.cacheWrite = event.usage.cache_creation_input_tokens;
      this.usage.status = "partial";
    }
  }

  private report(model: string, usage: Anthropic.Usage, complete: boolean): void {
    this.usage.model = model;
    this.usage.input = usage.input_tokens;
    this.usage.output = usage.output_tokens;
    this.usage.cacheRead = usage.cache_read_input_tokens ?? null;
    this.usage.cacheWrite = usage.cache_creation_input_tokens ?? null;
    this.usage.status = complete ? "complete" : "partial";
  }

  complete(message: ModelMessage): void {
    if (message.usage) this.report(message.model, message.usage, true);
  }

  consume(claimedAt: number): void {
    if (this.consumed) return;
    this.consumed = true;
    this.info(
      { atMs: this.at(), buffered: this.firstEventAt !== null && this.firstEventAt <= claimedAt },
      "speculation first event consumed",
    );
  }

  joinRace(race: string): void {
    this.race ??= race;
  }

  disposition(adopted: boolean, reason: string): void {
    if (this.disposed) return;
    this.disposed = true;
    this.used = adopted;
    this.info({ atMs: this.at(), adopted, reason }, "speculation candidate disposition");
    this.emit();
  }

  answered(facts: AnswerFacts): void {
    if (this.answer) return;
    this.answer = facts;
    this.emit();
  }

  finish(
    providerRequestId: string | null | undefined,
    finishedAt = performance.now(),
    outcome?: ModelRequestOutcome,
  ): void {
    if (this.finishedAt !== null) return;
    this.finishedAt = finishedAt;
    this.providerRequestId = providerRequestId ?? null;
    this.outcome = outcome ?? null;
    this.info(
      {
        atMs: this.at(finishedAt),
        durationMs: Math.round(finishedAt - this.startedAt),
        firstEventMs: this.firstEventAt === null ? null : this.at(this.firstEventAt),
        providerRequestId: providerRequestId ?? null,
        usageStatus: this.usage.status,
        inputTokens: this.usage.input,
        outputTokens: this.usage.output,
        cacheReadTokens: this.usage.cacheRead,
        cacheWriteTokens: this.usage.cacheWrite,
      },
      "model physical stream finished",
    );
    this.emit();
  }

  close(): void {
    if (this.race !== null && !this.disposed) this.used = false;
    this.emit(true);
  }

  private get awaitsAnswer(): boolean {
    return (
      this.used && (this.options.purpose === "answer" || this.options.purpose === "speculative")
    );
  }

  private emit(closing = false): void {
    if (this.emitted) return;
    const ready =
      this.finishedAt !== null &&
      (this.race === null || this.disposed) &&
      (!this.awaitsAnswer || this.answer !== null);
    if (!ready && !closing) return;
    const ledger = this.options.clock?.ledger;
    if (!ledger) return;
    this.emitted = true;
    const answer = this.awaitsAnswer ? this.answer : null;
    const startMs = this.at(this.startedAt);
    const settled: ModelRequestOutcome = answer
      ? answer.outcome
      : this.awaitsAnswer || this.finishedAt === null
        ? "aborted"
        : (this.outcome ?? (this.usage.status === "complete" ? "ok" : "error"));
    const outcome = this.used ? settled : this.outcome === "error" ? "error" : "discarded";
    ledger.hand(this, {
      responseId: this.options.clock?.responseId ?? null,
      iteration: answer?.iteration ?? null,
      purpose: this.options.purpose,
      raceId: this.race,
      used: this.used,
      model: this.usage.model,
      workflowId: this.options.workflowId,
      startedAt: this.wallStartedAt,
      startMs,
      firstEventMs: this.firstEventAt === null ? null : this.at(this.firstEventAt),
      firstTextMs:
        answer === null || answer.firstTextAt === null ? null : this.at(answer.firstTextAt),
      endMs: this.at(this.finishedAt ?? performance.now()),
      outcome,
      stopReason: answer?.stopReason ?? null,
      retries: answer?.retries ?? null,
      spokenChars: answer?.spokenChars ?? null,
      inputTokens: this.usage.input,
      outputTokens: this.usage.output,
      cacheReadTokens: this.usage.cacheRead,
      cacheWriteTokens: this.usage.cacheWrite,
      usageStatus: this.usage.status,
      providerRequestId: this.providerRequestId,
    });
  }
}
