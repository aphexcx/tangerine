import { trace } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import pino from "pino";
import { afterAll, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { createMetrics } from "../../src/metrics.js";
import { testDb } from "./db.js";

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());

it("records the route and the 500 of a request whose handler throws", async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  expect(trace.setGlobalTracerProvider(provider)).toBe(true);
  try {
    const app = createApp({
      db,
      config: loadConfig({
        NODE_ENV: "test",
        PUBLIC_BASE_URL: "http://localhost:3000",
        ANTHROPIC_API_KEY: "test",
        TWILIO_ACCOUNT_SID: "ACtest",
        TWILIO_AUTH_TOKEN: "test-token",
      }),
      log: pino({ level: "silent" }),
      metrics: createMetrics(),
      pmsRegistry: new Map(),
    } as unknown as Deps);
    app.get("/boom/:id", () => {
      throw new Error("handler failed");
    });
    expect((await app.request("/boom/42")).status).toBe(500);
    const span = exporter.getFinishedSpans().find((s) => s.name === "http.request");
    expect(span?.attributes).toMatchObject({
      "http.route": "/boom/:id",
      "http.response.status_code": 500,
    });
  } finally {
    trace.disable();
    await provider.shutdown();
  }
});

it("records the 404 the router answers for an unmatched path, without the raw path", async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  expect(trace.setGlobalTracerProvider(provider)).toBe(true);
  try {
    const app = createApp({
      db,
      config: loadConfig({
        NODE_ENV: "test",
        PUBLIC_BASE_URL: "http://localhost:3000",
        ANTHROPIC_API_KEY: "test",
        TWILIO_ACCOUNT_SID: "ACtest",
        TWILIO_AUTH_TOKEN: "test-token",
      }),
      log: pino({ level: "silent" }),
      metrics: createMetrics(),
      pmsRegistry: new Map(),
    } as unknown as Deps);
    expect((await app.request("/no-such-route/7f3c2a")).status).toBe(404);
    const span = exporter.getFinishedSpans().find((s) => s.name === "http.request");
    expect(span?.attributes["http.response.status_code"]).toBe(404);
    expect(String(span?.attributes["http.route"])).not.toContain("7f3c2a");
  } finally {
    trace.disable();
    await provider.shutdown();
  }
});
