import type { Logger } from "../logger.js";
import { startSpan, withSpan } from "../telemetry/trace.js";

export type TickResult = "worked" | "idle";

export type LoopOptions = {
  name: string;
  log: Logger;
  pollMs: number;
  signal: AbortSignal;
  tick: () => Promise<TickResult>;
};

export async function runLoop(opts: LoopOptions): Promise<void> {
  const log = opts.log.child({ loop: opts.name });
  log.info({ pollMs: opts.pollMs }, "loop started");
  while (!opts.signal.aborted) {
    let result: TickResult;
    const span = startSpan("worker.tick", { loop: opts.name });
    try {
      result = await withSpan(span, () => opts.tick());
    } catch (err) {
      log.error({ err }, "loop tick failed");
      result = "idle";
    }
    if (result === "idle") await sleep(opts.pollMs, opts.signal);
  }
  log.info("loop stopped");
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
