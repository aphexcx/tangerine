import type { AddressInfo } from "node:net";
import type Anthropic from "@anthropic-ai/sdk";
import { serve, type WebSocketServerLike } from "@hono/node-server";
import { Hono } from "hono";
import pino from "pino";
import type { Twilio } from "twilio";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import type { AgentEvent, VoiceAgentFactory } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { loadConfig } from "../../src/config.js";
import type { Deps } from "../../src/deps.js";
import { createMetrics } from "../../src/metrics.js";
import { shutdownGracefully } from "../../src/shutdown.js";
import { createRelayRoute, RELAY_PATH } from "../../src/twilio/relay/handler.js";
import { mintRelayToken } from "../../src/twilio/relay/token.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const CALL_SID = "CA0000000000000000000000000000001";
const AUTH_TOKEN = "test_auth_token";
const AGENT_TEXT = "I can help with that. ";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

const hangingAgentFactory: VoiceAgentFactory = {
  create: () => ({
    respond(_text, { signal }): AsyncIterable<AgentEvent> {
      return (async function* () {
        yield { type: "text", delta: AGENT_TEXT };
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => setImmediate(resolve), { once: true });
        });
      })();
    },
    interrupted: vi.fn(),
    noteDtmf: vi.fn(),
  }),
};

function buildDeps(appDb: Deps["db"], onBound: (err?: Error) => void): Deps {
  const log = pino(
    { level: "info" },
    {
      write(line: string) {
        if (line.includes('"relay session bound"')) onBound();
        if (line.includes('"relay setup for unknown call"')) {
          onBound(new Error(`relay setup rejected: ${line}`));
        }
      },
    },
  );
  return {
    config: loadConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: "https://tangerine.example.test",
      TANGERINE_DB_PATH: TEST_DATABASE_PATH,
      ANTHROPIC_API_KEY: "test",
      TWILIO_ACCOUNT_SID: "ACtest",
      TWILIO_AUTH_TOKEN: AUTH_TOKEN,
    }),
    log,
    db: appDb,
    metrics: createMetrics(),
    telemetry: null,
    anthropic: {} as unknown as Anthropic,
    twilio: {} as unknown as Twilio,
    callStore: new CallStore(appDb),
    voiceAgentFactory: hangingAgentFactory,
    triage: { run: vi.fn() },
    pmsRegistry: new Map(),
  };
}

function setupFrame(callId: string): string {
  return JSON.stringify({
    type: "setup",
    sessionId: "VX1",
    accountSid: "ACtest",
    callSid: CALL_SID,
    from: "+15551234567",
    to: "+15550001000",
    direction: "inbound",
    customParameters: { callId, token: mintRelayToken(AUTH_TOKEN, callId, CALL_SID) },
  });
}

describe("shutdownGracefully", () => {
  it("persists the interrupted agent turn before ending the pool", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const call = await new CallStore(db).createInbound({
      orgId,
      propertyId,
      twilioCallSid: CALL_SID,
      fromNumber: "+15551234567",
      toNumber: "+15550001000",
    });

    const app = new Hono();
    const appDb = testDb();
    let onBound: (err?: Error) => void = () => undefined;
    const bound = new Promise<void>((resolve, reject) => {
      onBound = (err) => (err ? reject(err) : resolve());
    });
    const relay = createRelayRoute(buildDeps(appDb.db, (err) => onBound(err)));
    app.get(RELAY_PATH, relay.handler);
    const wss = new WebSocketServer({ noServer: true });
    const server = serve({
      fetch: app.fetch,
      port: 0,
      hostname: "127.0.0.1",
      websocket: { server: wss as WebSocketServerLike },
    });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const privateServer = serve({
      fetch: () => new Response("ok"),
      port: 0,
      hostname: "127.0.0.1",
    });
    await new Promise<void>((resolve) => privateServer.once("listening", resolve));
    const { port } = server.address() as AddressInfo;

    const socket = new WebSocket(`ws://127.0.0.1:${port}${RELAY_PATH}`);
    const firstText = new Promise<string>((resolve) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as { type: string; token?: string };
        if (msg.type === "text" && msg.token) resolve(msg.token);
      });
    });
    await new Promise<void>((resolve) => socket.once("open", resolve));
    socket.send(setupFrame(call.id));
    await bound;
    expect(relay.liveSessions()).toBe(1);
    socket.send(JSON.stringify({ type: "prompt", voicePrompt: "My sink is leaking", last: true }));
    expect(await firstText).toBe(AGENT_TEXT);

    const socketClosed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    await shutdownGracefully({
      workers: new AbortController(),
      workerDone: Promise.resolve(),
      server,
      privateServer,
      wss,
      drainRelay: relay.drain,
      sqlite: appDb.sqlite,
    });
    await socketClosed;
    expect(privateServer.listening).toBe(false);
    expect(relay.liveSessions()).toBe(0);

    const turns = await new CallStore(db).listTurns(call.id);
    expect(turns.map((t) => [t.role, t.content, t.interrupted])).toEqual([
      ["caller", "My sink is leaking", false],
      ["agent", AGENT_TEXT, true],
    ]);
  });
});
