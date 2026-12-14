import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { ConnectorHttp, parseRetryAfter } from "../../src/integrations/pms/http.js";
import { ConnectorError } from "../../src/integrations/pms/types.js";

const AUTHORIZATION = "Bearer synthetic-header-token-7781";
const BODY = "vendor echoed synthetic-body-secret-5512";

function client(respond: () => Response): ConnectorHttp {
  return new ConnectorHttp({
    baseUrl: "https://vendor.test/api",
    headers: { authorization: AUTHORIZATION },
    signal: new AbortController().signal,
    maxRateLimitWaits: 0,
    fetchImpl: (async () => respond()) as typeof fetch,
  });
}

async function failure(http: ConnectorHttp): Promise<ConnectorError> {
  try {
    await http.getJson("/leases", { contact: "synthetic-query-value" });
  } catch (err) {
    if (err instanceof ConnectorError) return err;
    throw err;
  }
  throw new Error("expected the request to fail");
}

describe("ConnectorHttp failures", () => {
  it.each(["before fetch", "during fetch"])(
    "sanitizes a real fetch cancellation %s without retrying or carrying its cause",
    async (when) => {
      let started = () => {};
      const requestStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const server = createServer(() => started());
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected a bound test port");
      const abort = new AbortController();
      const reason = new Error(`https://vendor.test/private/${AUTHORIZATION}`, {
        cause: new Error(BODY),
      });
      let attempts = 0;
      const http = new ConnectorHttp({
        baseUrl: `http://127.0.0.1:${address.port}`,
        headers: { authorization: AUTHORIZATION },
        signal: abort.signal,
        fetchImpl: (...args) => {
          attempts++;
          return fetch(...args);
        },
      });
      try {
        if (when === "before fetch") abort.abort(reason);
        const request = http.getJson("/leases").then(
          () => {
            throw new Error("expected cancellation");
          },
          (error: unknown) => error,
        );
        if (when === "during fetch") {
          await requestStarted;
          abort.abort(reason);
        }
        const error = await request;
        expect(error).toMatchObject({ name: "AbortError", message: "PMS request canceled" });
        expect(error).not.toBe(reason);
        expect(error).not.toHaveProperty("cause");
        expect(attempts).toBeLessThanOrEqual(1);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    },
  );

  it.each([
    [401, "auth"],
    [403, "auth"],
    [404, "not_found"],
    [422, "invalid"],
    [429, "rate_limited"],
    [503, "unavailable"],
  ] as const)("names only the method, path and status of a %i", async (status, kind) => {
    const err = await failure(
      client(() => new Response(BODY, { status, headers: { "retry-after": "0" } })),
    );
    expect({ kind: err.kind, message: err.message }).toEqual({
      kind,
      message: `GET /api/leases -> ${status}`,
    });
    expect(err.opts).toMatchObject({ method: "GET", statusCode: status });
  });

  it.each(["pacing", "rate limit"])(
    "sanitizes cancellation during %s without another request",
    async (phase) => {
      const abort = new AbortController();
      let attempts = 0;
      const http = new ConnectorHttp({
        baseUrl: "https://vendor.test/api",
        headers: { authorization: AUTHORIZATION },
        signal: abort.signal,
        minIntervalMs: phase === "pacing" ? 60_000 : 0,
        fetchImpl: async () => {
          attempts++;
          if (phase === "rate limit") {
            abort.abort(new Error(AUTHORIZATION, { cause: new Error(BODY) }));
            return new Response("", { status: 429, headers: { "retry-after": "60" } });
          }
          return Response.json({});
        },
      });
      if (phase === "pacing") await http.getJson("/leases");
      const request = http.getJson("/leases");
      const rejected = expect(request).rejects.toMatchObject({
        name: "AbortError",
        message: "PMS request canceled",
      });
      if (phase === "pacing") abort.abort(new Error(AUTHORIZATION, { cause: new Error(BODY) }));
      await rejected;
      expect(attempts).toBe(1);
    },
  );

  it("keeps an unparseable body and a network error's text out of the message", async () => {
    const unparseable = await failure(client(() => new Response(BODY, { status: 200 })));
    expect(unparseable.message).toBe("GET /api/leases -> unparseable JSON");
    const network = await failure(
      client(() => {
        throw new Error(`connect refused for ${AUTHORIZATION}: ${BODY}`);
      }),
    );
    expect(network.message).toBe("GET /api/leases failed");
  });
});

describe("ConnectorHttp requests", () => {
  it("sends one request at a time", async () => {
    let inFlight = 0;
    let most = 0;
    const http = new ConnectorHttp({
      baseUrl: "https://vendor.test/api",
      headers: {},
      signal: new AbortController().signal,
      fetchImpl: async () => {
        inFlight++;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 30));
        inFlight--;
        return Response.json({});
      },
    });
    await Promise.all([http.getJson("/a"), http.getJson("/b"), http.getJson("/c")]);
    expect(most).toBe(1);
  });

  it("waits the minimum interval between requests", async () => {
    const starts: number[] = [];
    const http = new ConnectorHttp({
      baseUrl: "https://vendor.test/api",
      headers: {},
      signal: new AbortController().signal,
      minIntervalMs: 50,
      fetchImpl: async () => {
        starts.push(Date.now());
        return Response.json({});
      },
    });
    await http.getJson("/a");
    await http.getJson("/b");
    expect(must(starts[1]) - must(starts[0])).toBeGreaterThanOrEqual(45);
  });

  it("repeats an array value once per element under its key", async () => {
    const urls: string[] = [];
    const http = new ConnectorHttp({
      baseUrl: "https://vendor.test/api",
      headers: {},
      signal: new AbortController().signal,
      fetchImpl: (async (url: URL) => {
        urls.push(url.search);
        return Response.json({});
      }) as unknown as typeof fetch,
    });
    await http.getJson("/workOrders", { "statusIDs[]": ["1", 2], page: 1 });
    expect(urls).toEqual(["?statusIDs%5B%5D=1&statusIDs%5B%5D=2&page=1"]);
  });
});

describe("parseRetryAfter", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  it.each([
    ["delay seconds", "2", 2_000],
    ["an HTTP date", new Date(now + 30_000).toUTCString(), 30_000],
    ["a missing header", null, 5_000],
    ["an unreadable header", "soon", 5_000],
    ["a delay past a minute", "600", 60_000],
    ["a date in the past", new Date(now - 30_000).toUTCString(), 0],
  ])("waits for %s", (_case, header, expected) => {
    expect(parseRetryAfter(header, now)).toBe(expected);
  });
});

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a value");
  return value;
}
