import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { context, logs, metrics, propagation, trace } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";
import { createMetrics } from "../../src/metrics.js";
import { loadTelemetryConfig, startTelemetry } from "../../src/telemetry/index.js";
import { tracer } from "../../src/telemetry/trace.js";
import { recordUsage } from "../../src/telemetry/usage.js";

type Received = {
  path: string;
  contentType: string;
  body: string;
  authorization: string[];
};

const EXPORT_DEADLINE_MS = 10_000;

function logLine(message: string): string {
  return `${JSON.stringify({ level: 30, time: Date.now(), msg: message })}\n`;
}

async function startReceiver(): Promise<{
  url: string;
  requests: Received[];
  waitFor(path: string, index?: number): Promise<Received>;
  close(): Promise<void>;
}> {
  const requests: Received[] = [];
  const server = createServer((request, response) => {
    const authorization: string[] = [];
    for (let index = 0; index < request.rawHeaders.length; index += 2) {
      if (request.rawHeaders[index]?.toLowerCase() === "authorization") {
        authorization.push(request.rawHeaders[index + 1] ?? "");
      }
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const contentType = String(request.headers["content-type"] ?? "");
      requests.push({
        path: request.url ?? "",
        contentType,
        body: Buffer.concat(chunks).toString("latin1"),
        authorization,
      });
      // Answer in the request's own encoding: an empty protobuf and `{}` are both a valid success,
      // and matching the type keeps the exporter from warning about a response it cannot parse.
      const json = contentType.includes("application/json");
      response.writeHead(200, {
        "content-type": json ? "application/json" : "application/x-protobuf",
      });
      response.end(json ? "{}" : undefined);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    async waitFor(path, index = 0) {
      const deadline = Date.now() + EXPORT_DEADLINE_MS;
      while (Date.now() < deadline) {
        const found = requests.filter((request) => request.path === path)[index];
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const seen = requests.map((request) => request.path).join(", ") || "nothing";
      throw new Error(`no ${path} export within ${EXPORT_DEADLINE_MS}ms; the receiver saw ${seen}`);
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** The API registers each global once per process; a later `startTelemetry` needs them released. */
function releaseGlobals(): void {
  logs.disable();
  metrics.disable();
  trace.disable();
  context.disable();
  propagation.disable();
}

describe("a cell pointed at an OTLP/HTTP receiver", () => {
  it("delivers traces, metrics and logs over protobuf, joining each record to its trace", async () => {
    const receiver = await startReceiver();
    const previousEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = receiver.url;
    process.env.OTEL_METRIC_EXPORT_INTERVAL = "1000";
    process.env.OTEL_METRIC_EXPORT_TIMEOUT = "1000";
    try {
      releaseGlobals();
      const config = loadTelemetryConfig(process.env);
      expect(config.enabled).toBe(true);
      const telemetry = startTelemetry(config, { version: "test", commit: "abc1234" });
      expect(telemetry.enabled).toBe(true);

      const calls = createMetrics();
      calls.callsStarted.add(1, { channel: "voice", provider: "retell" });
      const span = tracer().startSpan("conversation", {
        attributes: { channel: "voice", provider: "retell" },
      });
      span.end();
      recordUsage("tangerine.call.started", { channel: "voice", provider: "retell" });

      await telemetry.shutdown();

      const { requests } = receiver;
      const paths = new Set(requests.map((request) => request.path));
      // The exporter appends the signal to the base endpoint, so this also proves the URL shape a
      // self-hoster's `OTEL_EXPORTER_OTLP_ENDPOINT` has to have.
      expect([...paths].sort()).toEqual(["/v1/logs", "/v1/metrics", "/v1/traces"]);
      for (const request of requests) {
        expect(request.contentType).toContain("application/x-protobuf");
        expect(request.body.length).toBeGreaterThan(0);
      }

      const logBodies = requests
        .filter((request) => request.path === "/v1/logs")
        .map((request) => request.body);
      expect(logBodies.join("")).toContain("tangerine.call.started");
      expect(logBodies.join("")).toContain("tangerine.usage.v1");
      const traceBodies = requests
        .filter((request) => request.path === "/v1/traces")
        .map((request) => request.body);
      expect(traceBodies.join("")).toContain("conversation");
      expect(traceBodies.join("")).toContain("test");
      const metricBodies = requests
        .filter((request) => request.path === "/v1/metrics")
        .map((request) => request.body);
      expect(metricBodies.join("")).toContain("tangerine.calls.started");
    } finally {
      await receiver.close();
      restore("OTEL_EXPORTER_OTLP_ENDPOINT", previousEndpoint);
      delete process.env.OTEL_METRIC_EXPORT_INTERVAL;
      delete process.env.OTEL_METRIC_EXPORT_TIMEOUT;
      releaseGlobals();
    }
  });
});

describe("a cell with a headers factory", () => {
  it("exports metrics periodically before shutdown using the configured interval", async () => {
    const receiver = await startReceiver();
    const interval = process.env.OTEL_METRIC_EXPORT_INTERVAL;
    const timeout = process.env.OTEL_METRIC_EXPORT_TIMEOUT;
    process.env.OTEL_METRIC_EXPORT_INTERVAL = "100";
    delete process.env.OTEL_METRIC_EXPORT_TIMEOUT;
    releaseGlobals();
    const telemetry = startTelemetry(
      loadTelemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: receiver.url }),
      { version: "test", commit: "" },
      null,
      { headersProvider: async () => ({ Authorization: "Bearer test-token" }) },
    );
    try {
      createMetrics().callsStarted.add(1);
      const request = await receiver.waitFor("/v1/metrics");
      expect(request.body).toContain("tangerine.calls.started");
      expect(request.authorization).toEqual(["Bearer test-token"]);
    } finally {
      await telemetry.shutdown();
      await receiver.close();
      restore("OTEL_METRIC_EXPORT_INTERVAL", interval);
      restore("OTEL_METRIC_EXPORT_TIMEOUT", timeout);
      releaseGlobals();
    }
  });

  it("asks for the credential on every export, so a rotated token reaches the next one", async () => {
    const receiver = await startReceiver();
    const savedHeaders = process.env.OTEL_EXPORTER_OTLP_HEADERS;
    process.env.OTEL_EXPORTER_OTLP_HEADERS = "Authorization=Bearer env-token";
    let token = "token-one";
    const asked: string[] = [];
    releaseGlobals();
    const telemetry = startTelemetry(
      loadTelemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: receiver.url }),
      { version: "test", commit: "" },
      null,
      {
        headersProvider: async () => {
          asked.push(token);
          return { Authorization: `Bearer ${token}` };
        },
      },
    );
    try {
      const sink = telemetry.logSink;
      if (!sink) throw new Error("an endpoint with a factory did not mount the log sink");
      sink.write(logLine("first export"));
      const first = await receiver.waitFor("/v1/logs", 0);
      expect(first.authorization).toEqual(["Bearer token-one"]);

      token = "token-two";
      sink.write(logLine("second export"));
      const second = await receiver.waitFor("/v1/logs", 1);
      expect(second.authorization).toEqual(["Bearer token-two"]);

      createMetrics().callsStarted.add(1);
      tracer().startSpan("unit").end();
    } finally {
      await telemetry.shutdown();
      await receiver.close();
      restore("OTEL_EXPORTER_OTLP_HEADERS", savedHeaders);
      releaseGlobals();
    }

    const traces = receiver.requests.filter((request) => request.path === "/v1/traces");
    const metricExports = receiver.requests.filter((request) => request.path === "/v1/metrics");
    expect(traces.length).toBeGreaterThan(0);
    expect(metricExports.length).toBeGreaterThan(0);
    for (const request of [...traces, ...metricExports]) {
      expect(request.authorization).toEqual(["Bearer token-two"]);
    }
    for (const request of receiver.requests) {
      expect(request.contentType).toContain("application/json");
    }
    expect(asked).toHaveLength(receiver.requests.length);
  });

  it("keeps the Prometheus endpoint when the factory also exports", async () => {
    const receiver = await startReceiver();
    releaseGlobals();
    const telemetry = startTelemetry(
      loadTelemetryConfig({
        OTEL_EXPORTER_OTLP_ENDPOINT: receiver.url,
        TANGERINE_METRICS_ENABLED: "true",
      }),
      { version: "test", commit: "" },
      null,
      { headersProvider: async () => ({ Authorization: "Bearer token" }) },
    );
    try {
      const prometheus = telemetry.prometheus;
      if (!prometheus) throw new Error("TANGERINE_METRICS_ENABLED did not mount the endpoint");
      createMetrics().callsStarted.add(1);
      const { body } = await prometheus.scrape();
      expect(body).toContain("tangerine_calls_started_total");
    } finally {
      await telemetry.shutdown();
      await receiver.close();
      releaseGlobals();
    }
  });

  it("still sends the environment's OTLP headers when no factory is given", async () => {
    const receiver = await startReceiver();
    const savedEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    const savedHeaders = process.env.OTEL_EXPORTER_OTLP_HEADERS;
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = receiver.url;
    process.env.OTEL_EXPORTER_OTLP_HEADERS = "Authorization=Bearer env-token";
    releaseGlobals();
    const telemetry = startTelemetry(
      loadTelemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: receiver.url }),
      { version: "test", commit: "" },
    );
    try {
      telemetry.logSink?.write(logLine("environment path"));
      const request = await receiver.waitFor("/v1/logs", 0);
      expect(request.authorization).toEqual(["Bearer env-token"]);
      expect(request.contentType).toContain("application/x-protobuf");
    } finally {
      await telemetry.shutdown();
      await receiver.close();
      restore("OTEL_EXPORTER_OTLP_ENDPOINT", savedEndpoint);
      restore("OTEL_EXPORTER_OTLP_HEADERS", savedHeaders);
      releaseGlobals();
    }
  });

  it("builds nothing when there is no endpoint to send a credential to", async () => {
    const telemetry = startTelemetry(
      loadTelemetryConfig({}),
      { version: "test", commit: "" },
      null,
      { headersProvider: async () => ({ Authorization: "Bearer unused" }) },
    );
    expect(telemetry.enabled).toBe(false);
    expect(telemetry.logSink).toBeUndefined();
    expect(telemetry.prometheus).toBeNull();
    await telemetry.shutdown();
  });
});
