import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { Deps } from "../../deps.js";
import { EVENT_PAGE_MAX, eventToJson, latestEventSeq, listEvents } from "../../events/store.js";
import type { Env } from "../app.js";
import { ApiError, badRequest } from "../errors.js";

export const EVENT_STREAM_POLL_MS = 1_000;
/** A comment line this often keeps a proxy from closing an idle connection. */
export const EVENT_STREAM_HEARTBEAT_MS = 15_000;
/** What `EventSource` waits before reconnecting, sent as `retry:`. */
export const EVENT_STREAM_RETRY_MS = 3_000;
export const EVENT_STREAM_MAX_DURATION_MS = 30 * 60_000;

export type EventStreamOptions = {
  pollIntervalMs?: number | undefined;
  heartbeatMs?: number | undefined;
  retryMs?: number | undefined;
  maxDurationMs?: number | undefined;
};

function parseSeq(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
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

export function eventStreamRoutes(deps: Deps, options: EventStreamOptions = {}): Hono<Env> {
  const pollMs = options.pollIntervalMs ?? EVENT_STREAM_POLL_MS;
  const heartbeatMs = options.heartbeatMs ?? EVENT_STREAM_HEARTBEAT_MS;
  const retryMs = options.retryMs ?? EVENT_STREAM_RETRY_MS;
  const maxDurationMs = options.maxDurationMs ?? EVENT_STREAM_MAX_DURATION_MS;
  const log = deps.log.child({ module: "http.events" });
  const router = new Hono<Env>();

  router.get("/events/stream", async (c) => {
    if (!c.get("scopes")?.includes("read")) {
      throw new ApiError(403, "scope_denied", "event stream requires the read scope");
    }
    if (c.get("propertyIds") !== null) {
      throw new ApiError(403, "scope_denied", "event stream requires an organization-wide key");
    }
    const orgId = c.get("orgId");
    const requested = c.req.query("after");
    const after = parseSeq(requested);
    if (requested !== undefined && after === null) throw badRequest("invalid after cursor");
    const resume = after ?? parseSeq(c.req.header("last-event-id"));
    const clientSignal = c.req.raw.signal;
    const startedAt = Date.now();

    return streamSSE(
      c,
      async (stream) => {
        const stopped = new AbortController();
        const disconnect = () => {
          stream.abort();
          stopped.abort();
        };
        clientSignal.addEventListener("abort", disconnect, { once: true });
        stream.onAbort(() => stopped.abort());
        try {
          let cursor = resume ?? (await latestEventSeq(deps.db, orgId));
          let lastWriteAt = Date.now();
          await stream.write(`retry: ${retryMs}\n\n`);
          while (!stream.aborted && Date.now() - startedAt < maxDurationMs) {
            const { items } = await listEvents(deps.db, orgId, {
              after: cursor,
              limit: EVENT_PAGE_MAX,
            });
            for (const row of items) {
              if (stream.aborted) break;
              await stream.writeSSE({
                id: String(row.seq),
                data: JSON.stringify(eventToJson(row)),
              });
              cursor = row.seq;
              lastWriteAt = Date.now();
            }
            if (stream.aborted) break;
            if (items.length === EVENT_PAGE_MAX) continue;
            if (Date.now() - lastWriteAt >= heartbeatMs) {
              await stream.write(": heartbeat\n\n");
              lastWriteAt = Date.now();
            }
            await sleep(pollMs, stopped.signal);
          }
          log.debug({ orgId, cursor }, "event stream closed");
        } finally {
          clientSignal.removeEventListener("abort", disconnect);
        }
      },
      async (err, _stream) => {
        // Hono closes the stream after this handler, so aborting it here would close it twice and
        // leave its own error write rejected. Log the class only: the message can quote bound
        // values, and the client's remedy is to reconnect with its Last-Event-ID.
        log.warn({ orgId, error: err.name }, "event stream failed");
      },
    );
  });

  return router;
}
