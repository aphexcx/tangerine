import { describe, expect, it, vi } from "vitest";
import {
  BACKOFF_SECONDS,
  deliver,
  MAX_ATTEMPTS,
  nextAttemptAt,
} from "../../src/webhooks/dispatch.js";
import { verifySignature } from "../../src/webhooks/sign.js";

const endpoint = { url: "https://pm.example.com/hooks/tangerine", secret: "whsec_unit" };
const delivery = {
  id: "11111111-1111-4111-8111-111111111111",
  eventType: "call.triaged" as const,
  payload: { callId: "c1", urgency: "urgent" },
  createdAt: new Date("2026-11-02T12:00:00.000Z"),
};
const NOW = 1_800_000_000;

type Captured = { url: string; init: RequestInit };

function fakeFetch(respond: (c: Captured) => Promise<Response>) {
  const captured: Captured[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const c = { url: String(input), init: init ?? {} };
    captured.push(c);
    return respond(c);
  }) as unknown as typeof fetch;
  return { fetchImpl, captured };
}

describe("nextAttemptAt", () => {
  it("has one backoff step per retry, and every step is reachable before the budget ends", () => {
    expect(BACKOFF_SECONDS).toHaveLength(MAX_ATTEMPTS - 1);
    expect([...BACKOFF_SECONDS]).toEqual([...BACKOFF_SECONDS].sort((a, b) => a - b));
    const scheduled: number[] = [];
    for (let attempts = 1; attempts <= MAX_ATTEMPTS; attempts++) {
      const next = nextAttemptAt(attempts, new Date(0));
      if (next) scheduled.push(next.getTime() / 1000);
    }
    expect(scheduled).toEqual([...BACKOFF_SECONDS]);
  });

  it("returns null once the attempt budget is spent", () => {
    const now = new Date(0);
    expect(nextAttemptAt(MAX_ATTEMPTS, now)).toBeNull();
    expect(nextAttemptAt(MAX_ATTEMPTS + 5, now)).toBeNull();
  });

  it("schedules the Nth retry BACKOFF_SECONDS[N-1] after now", () => {
    const now = new Date(1_000_000);
    expect(nextAttemptAt(1, now)?.getTime()).toBe(1_000_000 + 30_000);
    expect(nextAttemptAt(2, now)?.getTime()).toBe(1_000_000 + 60_000);
    expect(nextAttemptAt(MAX_ATTEMPTS - 1, now)?.getTime()).toBe(1_000_000 + 21_600_000);
  });

  it("treats zero attempts as the first step rather than throwing", () => {
    expect(nextAttemptAt(0, new Date(0))?.getTime()).toBe(30_000);
  });
});

describe("deliver", () => {
  it("reports a thrown fetch (timeout, DNS) as a failed outcome and never throws", async () => {
    const { fetchImpl } = fakeFetch(async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    const outcome = await deliver(endpoint, delivery, fetchImpl, NOW);
    expect(outcome).toEqual({
      ok: false,
      statusCode: null,
      error: "TimeoutError: The operation was aborted due to timeout",
    });
  });

  it("includes the cause of a wrapped network error", async () => {
    const { fetchImpl } = fakeFetch(async () => {
      throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND") });
    });
    const outcome = await deliver(endpoint, delivery, fetchImpl, NOW);
    expect(outcome).toEqual({
      ok: false,
      statusCode: null,
      error: "TypeError: fetch failed: getaddrinfo ENOTFOUND",
    });
  });

  it("reports a 500 as a failed outcome with the status code", async () => {
    const { fetchImpl } = fakeFetch(async () => new Response("nope", { status: 500 }));
    expect(await deliver(endpoint, delivery, fetchImpl, NOW)).toEqual({
      ok: false,
      statusCode: 500,
      error: "HTTP 500",
    });
  });

  it("treats redirects and 4xx as failures", async () => {
    const redirect = fakeFetch(
      async () => new Response(null, { status: 302, headers: { location: "https://x" } }),
    );
    expect((await deliver(endpoint, delivery, redirect.fetchImpl, NOW)).ok).toBe(false);
    const notFound = fakeFetch(async () => new Response(null, { status: 404 }));
    expect(await deliver(endpoint, delivery, notFound.fetchImpl, NOW)).toMatchObject({
      ok: false,
      statusCode: 404,
    });
  });

  it("posts a signed JSON envelope and reports 2xx as delivered", async () => {
    const { fetchImpl, captured } = fakeFetch(async () => new Response(null, { status: 204 }));
    const outcome = await deliver(endpoint, delivery, fetchImpl, NOW);
    expect(outcome).toEqual({ ok: true, statusCode: 204 });

    const [req] = captured;
    expect(req?.url).toBe(endpoint.url);
    expect(req?.init.method).toBe("POST");
    expect(req?.init.redirect).toBe("manual");
    expect(req?.init.signal).toBeInstanceOf(AbortSignal);

    const headers = req?.init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["X-Tangerine-Event"]).toBe("call.triaged");
    expect(headers["X-Tangerine-Delivery"]).toBe(delivery.id);

    const body = String(req?.init.body);
    expect(JSON.parse(body)).toEqual({
      id: delivery.id,
      type: "call.triaged",
      createdAt: "2026-11-02T12:00:00.000Z",
      data: { callId: "c1", urgency: "urgent" },
    });
    expect(
      verifySignature(endpoint.secret, body, headers["X-Tangerine-Signature"] ?? "", NOW),
    ).toBe(true);
    expect(verifySignature("wrong", body, headers["X-Tangerine-Signature"] ?? "", NOW)).toBe(false);
  });
});
