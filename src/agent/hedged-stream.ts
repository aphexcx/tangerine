import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { type HedgeAttempt, startHedge } from "./hedge.js";
import type { PhysicalCall } from "./physical-call.js";
import type { ModelMessage, ModelStream } from "./providers.js";

export const ANSWER_HEDGE_MS = 2500;

export type HedgeOpen = (
  attempt: HedgeAttempt,
  signal: AbortSignal,
  race: string | undefined,
) => { stream: ModelStream; physical: PhysicalCall };

type Started = {
  stream: ModelStream;
  physical: PhysicalCall;
  iterator: AsyncIterator<Anthropic.MessageStreamEvent>;
  first: IteratorResult<Anthropic.MessageStreamEvent>;
};

export type HedgedStream = ModelStream & {
  readonly physical: PhysicalCall | undefined;
  attempt(): HedgeAttempt;
  requests(): HedgeAttempt;
  answeredBy(): HedgeAttempt | undefined;
};

export function hedgeFirstEvent(options: {
  open: HedgeOpen;
  signal: AbortSignal;
  hedgeMs: number;
  race?: string;
}): HedgedStream {
  const { open, signal, hedgeMs } = options;
  const race = options.race ?? randomUUID();
  const physicals = new Map<HedgeAttempt, PhysicalCall>();
  const streams = new Map<HedgeAttempt, ModelStream>();
  const iterators = new Map<HedgeAttempt, AsyncIterator<Anthropic.MessageStreamEvent>>();
  let running = 0;
  let winner: (Started & { by: HedgeAttempt }) | undefined;
  let failedLast: HedgeAttempt | undefined;
  const closed = new Set<HedgeAttempt>();
  let stopped = false;
  const raced = () => options.race !== undefined || hedge.requests() === 2;
  const discard = (attempt: HedgeAttempt, failed: boolean) => {
    const physical = physicals.get(attempt);
    const stream = streams.get(attempt);
    if (!physical || !stream || closed.has(attempt)) return;
    closed.add(attempt);
    physical.disposition(false, failed ? "hedge_error" : "hedge_late");
    void stream
      .finalMessage()
      .catch(() => undefined)
      .finally(() => physical.finish(stream.request_id, undefined, failed ? "error" : "aborted"));
    Promise.resolve()
      .then(() => iterators.get(attempt)?.return?.())
      .catch(() => undefined);
  };
  const lost = () => stopped || signal.aborted;
  const current = (): HedgeAttempt => winner?.by ?? failedLast ?? 1;
  const hedge = startHedge<Started>({
    hedgeMs,
    signal,
    async run(attempt, attemptSignal) {
      if (attempt === 2) physicals.get(1)?.joinRace(race);
      const opened = open(attempt, attemptSignal, attempt === 2 ? race : options.race);
      physicals.set(attempt, opened.physical);
      streams.set(attempt, opened.stream);
      running += 1;
      try {
        const iterator = opened.stream[Symbol.asyncIterator]();
        iterators.set(attempt, iterator);
        const first = await iterator.next();
        if (!first.done) opened.physical.event(first.value);
        return { ...opened, iterator, first };
      } finally {
        running -= 1;
      }
    },
    onSettled(attempt, result) {
      if (result.status === "fulfilled") {
        if (winner) discard(attempt, false);
        return;
      }
      if (winner) discard(attempt, !lost());
      else if (lost()) return;
      else if (running > 0) discard(attempt, true);
      else if (!closed.has(attempt)) failedLast = attempt;
    },
  });
  const chosen = hedge.first.then(
    ({ value, by }) => {
      winner = { ...value, by };
      hedge.abortLosers();
      if (raced())
        value.physical.disposition(true, hedge.requests() === 2 ? "hedge_first_event" : "opened");
      for (const attempt of physicals.keys()) if (attempt !== by) discard(attempt, false);
      return winner;
    },
    (error: unknown) => {
      const outcome = lost() ? "aborted" : "error";
      if (lost()) failedLast ??= [...physicals.keys()].find((attempt) => !closed.has(attempt));
      const by = current();
      for (const attempt of physicals.keys()) if (attempt !== by) discard(attempt, false);
      const physical = physicals.get(by);
      if (physical && !closed.has(by)) {
        closed.add(by);
        if (raced()) physical.disposition(true, outcome);
        physical.finish(streams.get(by)?.request_id, undefined, outcome);
      }
      throw error;
    },
  );
  chosen.catch(() => undefined);
  return {
    async *[Symbol.asyncIterator]() {
      const item = await chosen;
      if (item.first.done) return;
      yield item.first.value;
      for (;;) {
        const next = await item.iterator.next();
        if (next.done) return;
        item.physical.event(next.value);
        yield next.value;
      }
    },
    async finalMessage(): Promise<ModelMessage> {
      const item = await chosen;
      const message = await item.stream.finalMessage();
      item.physical.complete(message);
      item.physical.finish(item.stream.request_id);
      return message;
    },
    abort() {
      stopped = true;
      hedge.abort();
      if (!winner) return;
      winner.stream.abort();
      winner.physical.finish(winner.stream.request_id);
    },
    get request_id() {
      return winner?.stream.request_id;
    },
    get physicalId() {
      return physicals.get(current())?.id;
    },
    get physical() {
      return physicals.get(current());
    },
    attempt: current,
    requests: () => hedge.requests(),
    answeredBy: () => winner?.by,
  };
}
