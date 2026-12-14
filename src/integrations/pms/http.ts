import { ConnectorError } from "./types.js";

export type ConnectorHttpOptions = {
  baseUrl: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  timeoutMs?: number;
  minIntervalMs?: number;
  maxRateLimitWaits?: number;
  fetchImpl?: typeof fetch;
  onResult?: (statusClass: string) => void;
};

export type QueryValue = string | number | boolean | readonly (string | number)[] | undefined;

const DEFAULT_RETRY_AFTER_MS = 5_000;
const MAX_RETRY_AFTER_MS = 60_000;

export class ConnectorHttp {
  private readonly timeoutMs: number;
  private readonly minIntervalMs: number;
  private readonly maxRateLimitWaits: number;
  private readonly fetchImpl: typeof fetch;
  private queue: Promise<unknown> = Promise.resolve();
  private lastRequestAt = 0;

  constructor(private readonly opts: ConnectorHttpOptions) {
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.minIntervalMs = opts.minIntervalMs ?? 0;
    this.maxRateLimitWaits = opts.maxRateLimitWaits ?? 3;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  getJson(
    path: string,
    query: Record<string, QueryValue> = {},
  ): Promise<{ body: unknown; headers: Headers }> {
    const run = this.queue
      .then(() => this.send(path, query))
      .catch((error: unknown) => {
        if (this.opts.signal.aborted) throw new DOMException("PMS request canceled", "AbortError");
        throw error;
      });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async send(
    path: string,
    query: Record<string, QueryValue>,
  ): Promise<{ body: unknown; headers: Headers }> {
    const url = new URL(`${this.opts.baseUrl.replace(/\/+$/, "")}${path}`);
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const v of value) url.searchParams.append(key, String(v));
      else url.searchParams.set(key, String(value));
    }
    const label = `GET ${url.pathname}`;
    for (let waits = 0; ; waits++) {
      await this.pace();
      const response = await this.fetchOnce(url, label);
      if (response.status === 429) {
        const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
        await response.body?.cancel();
        if (waits >= this.maxRateLimitWaits) {
          throw new ConnectorError("rate_limited", `${label} -> 429`, {
            method: "GET",
            statusCode: 429,
            retryAfterMs,
          });
        }
        await sleep(retryAfterMs, this.opts.signal);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new ConnectorError(classify(response.status), `${label} -> ${response.status}`, {
          method: "GET",
          statusCode: response.status,
        });
      }
      try {
        return { body: await response.json(), headers: response.headers };
      } catch {
        throw new ConnectorError("invalid", `${label} -> unparseable JSON`, {
          method: "GET",
          statusCode: response.status,
        });
      }
    }
  }

  private async fetchOnce(url: URL, label: string): Promise<Response> {
    const signal = AbortSignal.any([this.opts.signal, AbortSignal.timeout(this.timeoutMs)]);
    try {
      const response = await this.fetchImpl(url, {
        headers: { accept: "application/json", ...this.opts.headers },
        signal,
        redirect: "error",
      });
      this.opts.onResult?.(`${Math.floor(response.status / 100)}xx`);
      return response;
    } catch (err) {
      this.opts.onResult?.("network");
      const reason = err instanceof Error && err.name === "TimeoutError" ? "timed out" : "failed";
      throw new ConnectorError("unavailable", `${label} ${reason}`, { method: "GET" });
    }
  }

  private async pace(): Promise<void> {
    const wait = this.lastRequestAt + this.minIntervalMs - Date.now();
    if (wait > 0) await sleep(wait, this.opts.signal);
    this.lastRequestAt = Date.now();
  }
}

function classify(status: number): ConnectorError["kind"] {
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status >= 500) return "unavailable";
  return "invalid";
}

export function parseRetryAfter(header: string | null, now = Date.now()): number {
  if (header === null) return DEFAULT_RETRY_AFTER_MS;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
  if (!Number.isFinite(ms)) return DEFAULT_RETRY_AFTER_MS;
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
