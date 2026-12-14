import { diag } from "@opentelemetry/api";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { PrometheusExporter } from "@opentelemetry/exporter-prometheus";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BatchLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { startNodeSDK } from "@opentelemetry/sdk-node";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace";
import type { Logger } from "../logger.js";
import { loadTelemetryConfig, type TelemetryConfig } from "./config.js";
import { createLogSink } from "./logs.js";
import { configureUsage } from "./usage.js";

export type { TelemetryConfig } from "./config.js";
export { loadTelemetryConfig } from "./config.js";

export type BuildInfo = { version: string; commit: string };

export type PrometheusHandle = {
  scrape(): Promise<{ body: string; contentType: string }>;
};

export type TelemetryOptions = {
  /**
   * The OTLP credential, resolved on every export. Setting it replaces `OTEL_EXPORTER_OTLP_HEADERS`
   * on all three signals; a hosted cell points it at its refreshed telemetry token so the exporter
   * never holds a credential that goes stale. It must resolve, and must not throw: an export that
   * fails is retried by the SDK, one whose factory rejects is an unhandled rejection.
   */
  headersProvider?: () => Promise<Record<string, string>>;
};

export type TelemetryHandle = {
  enabled: boolean;
  logSink: NodeJS.WritableStream | undefined;
  prometheus: PrometheusHandle | null;
  warnings: readonly string[];
  shutdown(): Promise<void>;
};

const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

export function startTelemetry(
  config: TelemetryConfig = loadTelemetryConfig(),
  buildInfo: BuildInfo = { version: "unknown", commit: "unknown" },
  logger: Logger | null = null,
  options: TelemetryOptions = {},
): TelemetryHandle {
  const resourceAttributes: Record<string, string> = {
    "service.name": config.serviceName,
    "service.version": buildInfo.version === "" ? "unknown" : buildInfo.version,
  };
  if (buildInfo.commit) attributesForCommit(resourceAttributes, buildInfo.commit);

  const prometheus = config.prometheusEnabled
    ? new PrometheusExporter({ preventServerStart: true })
    : null;
  const wantsSdk = config.enabled || prometheus !== null;
  configureUsage({ salt: config.salt, logger, enabled: wantsSdk });

  if (!wantsSdk) {
    return {
      enabled: false,
      logSink: undefined,
      prometheus: null,
      warnings: config.warnings,
      shutdown: async () => {},
    };
  }

  const timingDiagnostics: { level: "warn" | "info"; message: string }[] = [];
  const sdk = startNodeSDK({
    resourceAttributes,
    instrumentations: [],
    ...(config.endpoint !== null && options.headersProvider
      ? providerComponents(config.endpoint, options.headersProvider, prometheus, timingDiagnostics)
      : {
          // With no endpoint there is nothing to export to, so tracing and log export are switched
          // off explicitly rather than left to the SDK's own default of an OTLP exporter on
          // localhost. This is also the one path that reads `OTEL_EXPORTER_OTLP_HEADERS`.
          ...(config.enabled ? {} : { spanProcessors: [], logRecordProcessors: [] }),
          ...(prometheus ? { metricReaders: [prometheus] } : {}),
        }),
  });
  for (const { level, message } of timingDiagnostics) diag[level](message);

  const handle: TelemetryHandle = {
    enabled: config.enabled,
    logSink: config.enabled ? createLogSink() : undefined,
    prometheus: prometheus
      ? {
          async scrape() {
            const { resourceMetrics } = await prometheus.collect();
            const { PrometheusSerializer } = await import("@opentelemetry/exporter-prometheus");
            return {
              body: new PrometheusSerializer().serialize(resourceMetrics),
              contentType: PROMETHEUS_CONTENT_TYPE,
            };
          },
        }
      : null,
    warnings: config.warnings,
    async shutdown() {
      await sdk.shutdown();
    },
  };
  return handle;
}

/**
 * The SDK components for an endpoint plus a header factory. The SDK cannot mix the two: an OTLP
 * exporter resolves `headers` when it is constructed, so a factory means building the three
 * exporters here and giving the SDK the processors and readers that wrap them. The URLs are the
 * SDK's own signal paths, so `OTEL_EXPORTER_OTLP_ENDPOINT` means the same thing on both paths; the
 * Prometheus reader rides along when `/metrics` is on, so the two sinks never exclude each other.
 */
function providerComponents(
  endpoint: string,
  headersProvider: () => Promise<Record<string, string>>,
  prometheus: PrometheusExporter | null,
  timingDiagnostics: { level: "warn" | "info"; message: string }[],
) {
  return {
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces`, headers: headersProvider }),
      }),
    ],
    metricReaders: [
      new PeriodicExportingMetricReader({
        ...metricReaderTiming(timingDiagnostics),
        exporter: new OTLPMetricExporter({
          url: `${endpoint}/v1/metrics`,
          headers: headersProvider,
        }),
      }),
      ...(prometheus ? [prometheus] : []),
    ],
    logRecordProcessors: [
      new BatchLogRecordProcessor({
        exporter: new OTLPLogExporter({ url: `${endpoint}/v1/logs`, headers: headersProvider }),
      }),
    ],
  };
}

function metricReaderTiming(diagnostics: { level: "warn" | "info"; message: string }[]): {
  exportIntervalMillis: number;
  exportTimeoutMillis: number;
} {
  const positiveNumber = (name: string): number | undefined => {
    const value = process.env[name];
    if (value === undefined || value.trim() === "") return undefined;
    const parsed = Number(value);
    if (Number.isNaN(parsed) || parsed <= 0) {
      diagnostics.push({ level: "warn", message: `${name} is invalid, using default.` });
      return undefined;
    }
    return parsed;
  };
  const interval = positiveNumber("OTEL_METRIC_EXPORT_INTERVAL");
  const timeout = positiveNumber("OTEL_METRIC_EXPORT_TIMEOUT");
  const exportIntervalMillis = interval ?? 60_000;
  let exportTimeoutMillis = timeout ?? 30_000;
  if (exportTimeoutMillis > exportIntervalMillis) {
    const message =
      "OTEL_METRIC_EXPORT_TIMEOUT exceeds OTEL_METRIC_EXPORT_INTERVAL; clamping timeout to interval.";
    diagnostics.push({
      level: interval !== undefined && timeout !== undefined ? "warn" : "info",
      message,
    });
    exportTimeoutMillis = exportIntervalMillis;
  }
  return { exportIntervalMillis, exportTimeoutMillis };
}

function attributesForCommit(target: Record<string, string>, commit: string): void {
  if (commit.length <= 64) target["service.commit"] = commit;
}
