import type { Db } from "../db/client.js";
import type { Logger } from "../logger.js";
import { summarizeNextClosedCall } from "./store.js";

export async function startLeadSummaryWorker(
  db: Db,
  log: Logger,
  options: { pollMs: number; signal: AbortSignal },
) {
  while (!options.signal.aborted) {
    try {
      await summarizeNextClosedCall(db);
    } catch {
      log.warn("lead summary could not be saved; will retry");
    }
    if (options.signal.aborted) break;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        options.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, options.pollMs);
      options.signal.addEventListener("abort", done, { once: true });
      if (options.signal.aborted) done();
    });
  }
}
