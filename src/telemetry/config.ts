export type TelemetryConfig = {
  enabled: boolean;
  endpoint: string | null;
  headerNames: readonly string[];
  serviceName: string;
  prometheusEnabled: boolean;
  salt: string | null;
  warnings: string[];
};

function trimmed(env: Record<string, string | undefined>, key: string): string | null {
  const value = env[key]?.trim();
  return value ? value : null;
}

/** A URL the OTLP/HTTP exporter can append `/v1/{signal}` to. */
function parseEndpoint(raw: string | null, warnings: string[]): string | null {
  if (raw === null) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      warnings.push("OTEL_EXPORTER_OTLP_ENDPOINT is not an http(s) URL; export stays off");
      return null;
    }
    return raw.replace(/\/+$/, "");
  } catch {
    warnings.push("OTEL_EXPORTER_OTLP_ENDPOINT is not a URL; export stays off");
    return null;
  }
}

export function loadTelemetryConfig(
  env: Record<string, string | undefined> = process.env,
): TelemetryConfig {
  const warnings: string[] = [];
  const endpoint = parseEndpoint(trimmed(env, "OTEL_EXPORTER_OTLP_ENDPOINT"), warnings);
  return {
    enabled: endpoint !== null,
    endpoint,
    headerNames: (trimmed(env, "OTEL_EXPORTER_OTLP_HEADERS") ?? "")
      .split(",")
      .map((pair) => pair.split("=")[0]?.trim() ?? "")
      .filter((name) => name.length > 0),
    serviceName: trimmed(env, "OTEL_SERVICE_NAME") ?? "tangerine",
    prometheusEnabled: trimmed(env, "TANGERINE_METRICS_ENABLED") === "true",
    salt: trimmed(env, "TANGERINE_TELEMETRY_SALT"),
    warnings,
  };
}
