import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo, Socket } from "node:net";
import { connect } from "node:net";
import type Anthropic from "@anthropic-ai/sdk";
import { serve } from "@hono/node-server";
import pino from "pino";
import type { Twilio } from "twilio";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import { createWebChatAdapter } from "../../src/channels/web/adapter.js";
import { loadConfig } from "../../src/config.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { API_BODY_LIMIT_BYTES, BODY_LIMITS } from "../../src/http/body-limits.js";
import { createMetrics } from "../../src/metrics.js";
import { createRetellAdapter } from "../../src/retell/adapter.js";
import { SqliteCallLeases } from "../../src/retell/lease.js";
import { createSmsAdapter } from "../../src/sms/adapter.js";
import { createTwilioAdapter } from "../../src/telephony/twilio.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

const rawPublicKey = generateKeyPairSync("ed25519")
  .publicKey.export({ format: "der", type: "spki" })
  .subarray(12)
  .toString("base64");

function apps() {
  const deps: Deps = {
    config: loadConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: "https://tangerine.example.test",
      TANGERINE_DB_PATH: TEST_DATABASE_PATH,
      ANTHROPIC_API_KEY: "test",
      TWILIO_ACCOUNT_SID: "ACtest",
      TWILIO_AUTH_TOKEN: "test",
      TELEPHONY_PROVIDER: "retell",
      RETELL_API_KEY: "account-key",
      RETELL_WEBSOCKET_SECRET: "test_socket_secret_012345678901234567890123",
      SMS_ENABLED: "true",
      TELNYX_API_KEY: "test-key",
      TELNYX_PUBLIC_KEY: rawPublicKey,
      WEB_CHAT_ENABLED: "true",
      INTERNAL_API_TOKEN: "internal-token-0123456789",
    }),
    log: pino({ level: "silent" }),
    db,
    metrics: createMetrics(),
    telemetry: null,
    anthropic: {} as unknown as Anthropic,
    twilio: {} as unknown as Twilio,
    callStore: new CallStore(db),
    voiceAgentFactory: {
      create: () => {
        throw new Error("voice agent is not used by these tests");
      },
    },
    triage: { run: vi.fn() },
    pmsRegistry: new Map(),
  };
  const retell = createRetellAdapter(deps, {
    api: { getCall: vi.fn() },
    leases: new SqliteCallLeases(db),
  });
  const sms = createSmsAdapter(deps, { retryDelaysMs: [0] });
  const twilio = createTwilioAdapter(deps);
  const pub = createApp(deps);
  for (const adapter of [retell, sms, createWebChatAdapter(deps), twilio]) adapter.mount(pub);
  cleanup.push(async () => {
    await Promise.all([retell.drain(), sms.drain(), twilio.drain()]);
  });
  return { public: pub, "managed-private": createApp(deps, "managed-private") };
}

function concrete(path: string): string {
  return path
    .replace(/:[A-Za-z]+(\{[^}]*\})?/g, "00000000-0000-4000-8000-000000000000")
    .replace(/\*/g, "x");
}

function limitFor(path: string): number | undefined {
  return BODY_LIMITS.find(({ path: prefix }) =>
    prefix.endsWith("/*") ? path.startsWith(prefix.slice(0, -1)) : path === prefix,
  )?.maxBytes;
}

const largestListing = (text: string) => ({
  id: "00000000-0000-4000-8000-000000000000",
  label: text,
  unitId: "00000000-0000-4000-8000-000000000000",
  bedrooms: 100,
  bathrooms: 99.999999999,
  squareFeet: Number.MAX_SAFE_INTEGER,
  rentMin: Number.MAX_VALUE,
  rentMax: Number.MAX_VALUE,
  deposit: Number.MAX_VALUE,
  availableDate: "2026-11-18",
  availableCount: Number.MAX_SAFE_INTEGER,
  leaseLengths: Array(36).fill(Number.MAX_SAFE_INTEGER),
  special: { text, endsOn: "2026-11-18" },
  status: "available",
  source: "connector",
});

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const overMcp = (name: string, args: unknown) => ({
  jsonrpc: "2.0",
  id: 2_147_483_647,
  method: "tools/call",
  params: { name: "x".repeat(64), arguments: { ...(args as object), propertyId: name } },
});

async function measure(
  listener: "public" | "managed-private",
  head: (length: string) => string,
  chunked: boolean,
  total: number,
) {
  const app = apps()[listener];
  const sockets: Socket[] = [];
  const server = serve({ fetch: app.fetch, port: 0 });
  server.on("connection", (socket: Socket) => sockets.push(socket));
  if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;
  const chunk = Buffer.alloc(65_536, 97);
  const client = connect(port, "127.0.0.1");
  let response = "";
  client.on("data", (data) => {
    response += String(data);
  });
  const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
  client.on("error", () => {});
  await new Promise<void>((resolve) => client.once("connect", () => resolve()));
  client.write(head(chunked ? "transfer-encoding: chunked" : `content-length: ${total}`));
  let sent = 0;
  let open = true;
  void closed.then(() => {
    open = false;
  });
  while (open && sent < total && !client.destroyed) {
    const frame = chunked
      ? Buffer.concat([Buffer.from(`${chunk.length.toString(16)}\r\n`), chunk, Buffer.from("\r\n")])
      : chunk;
    if (!client.write(frame)) {
      await Promise.race([new Promise((resolve) => client.once("drain", resolve)), closed]);
    }
    sent += chunk.length;
  }
  client.end();
  await closed;
  return { response, read: sockets.reduce((sum, socket) => sum + socket.bytesRead, 0), sent };
}

describe("request body limits", () => {
  it("refuses an oversized body on every route that accepts one, before auth, signature or body work", async () => {
    const seen: string[] = [];
    for (const [listener, app] of Object.entries(apps())) {
      for (const route of app.routes) {
        if (!["POST", "PUT", "PATCH", "DELETE"].includes(route.method)) continue;
        const path = concrete(route.path);
        const limit = limitFor(path);
        expect(
          limit,
          `${route.method} ${route.path} on ${listener} has no body limit`,
        ).toBeDefined();
        const response = await app.request(path, {
          method: route.method,
          headers: {
            "content-type": "application/json",
            "content-length": String((limit ?? 0) + 1),
          },
          body: "{}",
        });
        expect(response.status, `${route.method} ${route.path} on ${listener}`).toBe(413);
        expect(response.headers.get("connection")).toBe("close");
        expect(await response.json()).toEqual({
          error: { code: "payload_too_large", message: `request body exceeds ${limit} bytes` },
        });
        seen.push(`${route.method} ${route.path}`);
      }
    }
    for (const prefix of ["/v1/", "/mcp", "/widget/", "/sms/", "/twilio/", "/retell/webhook"]) {
      expect(seen.some((route) => route.includes(` ${prefix}`))).toBe(true);
    }
  });

  it("refuses a malformed declared length and a chunked body past the limit", async () => {
    const app = apps().public;
    const malformed = await app.request("/widget/v1/sessions", {
      method: "POST",
      headers: { "content-length": "1e3" },
      body: "{}",
    });
    expect(malformed.status).toBe(413);
    const streamed = (size: number) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let sent = 0; sent < size; sent += 4096) {
            controller.enqueue(new Uint8Array(Math.min(4096, size - sent)).fill(32));
          }
          controller.close();
        },
      });
    const over = await app.request("/widget/v1/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: streamed(65_537),
      duplex: "half",
    } as RequestInit);
    expect(over.status).toBe(413);
    const atLimit = await app.request("/widget/v1/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: streamed(65_536),
      duplex: "half",
    } as RequestInit);
    expect(atLimit.status).toBe(401);
  });

  it("times out a stalled chunked body", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = apps().public.request("/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{"));
          },
        }),
        duplex: "half",
      } as RequestInit);
      await vi.advanceTimersByTimeAsync(10_000);
      const response = await pending;
      expect(response.status).toBe(408);
      expect(response.headers.get("connection")).toBe("close");
      expect(await response.json()).toEqual({
        error: { code: "request_timeout", message: "request body timeout" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["public", false],
    ["public", true],
    ["managed-private", false],
    ["managed-private", true],
  ] as const)(
    "stops reading an oversized body on the %s listener (chunked: %s)",
    async (listener, chunked) => {
      const head = (framing: string) =>
        `POST /v1/documents HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\n${framing}\r\n\r\n`;
      const flood = await measure(listener, head, chunked, 64 * 1024 * 1024);
      expect(flood.read).toBeLessThan(API_BODY_LIMIT_BYTES + 524_288);
      expect(flood.sent).toBeLessThan(64 * 1024 * 1024);
      const finished = await measure(listener, head, chunked, API_BODY_LIMIT_BYTES + 1_048_576);
      expect(finished.response).toMatch(/^HTTP\/1\.1 413 /);
      expect(finished.response.toLowerCase()).toContain("connection: close");
      expect(finished.read).toBeLessThan(API_BODY_LIMIT_BYTES + 524_288);
    },
  );

  it("fits the largest valid document and an ASCII-maximal listings replace on both HTTP and MCP", async () => {
    const document = {
      propertyId: null,
      title: "€".repeat(500),
      kind: "other",
      content: "€".repeat(500_000),
    };
    expect(bytes(document)).toBeLessThan(API_BODY_LIMIT_BYTES);
    expect(bytes(overMcp("00000000-0000-4000-8000-000000000000", document))).toBeLessThan(
      API_BODY_LIMIT_BYTES,
    );
    const asciiListings = { items: Array(1000).fill(largestListing("a".repeat(500))) };
    expect(bytes(asciiListings)).toBeLessThan(API_BODY_LIMIT_BYTES);
    expect(bytes(overMcp("00000000-0000-4000-8000-000000000000", asciiListings))).toBeLessThan(
      API_BODY_LIMIT_BYTES,
    );
    const multibyteListings = { items: Array(1000).fill(largestListing("€".repeat(500))) };
    expect(bytes(multibyteListings)).toBeGreaterThan(API_BODY_LIMIT_BYTES);

    const { apiKey } = await seedOrg(db);
    const created = await apps().public.request("/v1/documents", {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(document),
    });
    expect(created.status).toBe(201);
    const tooLong = await apps().public.request("/v1/documents", {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ ...document, content: "a".repeat(500_001) }),
    });
    expect(tooLong.status).toBe(422);
  });
});
