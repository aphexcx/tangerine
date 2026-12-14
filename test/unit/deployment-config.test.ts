import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { SHUTDOWN_TIMEOUT_MS } from "../../src/shutdown.js";

type Service = {
  network_mode?: string;
  ports?: string[];
  stop_grace_period?: string;
  environment?: Record<string, string>;
};
type Compose = { services: Record<string, Service> };

const yamlFile = <T>(path: string): T => parse(readFileSync(path, "utf8")) as T;
const base = yamlFile<Compose>("docker-compose.yml");
const observability = yamlFile<Compose>("docker-compose.observability.yml");

const UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };

function durationMs(value: string): number {
  const parts = [...value.matchAll(/(\d+)(ms|s|m|h)/g)];
  if (parts.map((part) => part[0]).join("") !== value)
    throw new Error(`unreadable duration ${value}`);
  return parts.reduce(
    (total, [, amount, unit]) => total + Number(amount) * (UNIT_MS[unit ?? ""] ?? 0),
    0,
  );
}

describe("container stop", () => {
  it("gives the app longer than its own shutdown bound before Docker kills it", () => {
    const grace = base.services.app?.stop_grace_period;
    expect(grace).toBeDefined();
    expect(durationMs(grace ?? "")).toBeGreaterThan(SHUTDOWN_TIMEOUT_MS);
  });
});

describe("the observability stack", () => {
  it("publishes the app on every interface, the three UIs on loopback, and nothing else", () => {
    const published = Object.fromEntries(
      [...Object.entries(base.services), ...Object.entries(observability.services)].flatMap(
        ([name, service]) => (service.ports ?? []).map((port) => [`${name} ${port}`, port]),
      ),
    );
    expect(
      [...Object.values(base.services), ...Object.values(observability.services)].map(
        (service) => service.network_mode,
      ),
    ).toEqual(
      Array(Object.keys(base.services).length + Object.keys(observability.services).length).fill(
        undefined,
      ),
    );
    expect(Object.keys(published).sort()).toEqual([
      "app 3000:3000",
      "grafana 127.0.0.1:3001:3000",
      "jaeger 127.0.0.1:16686:16686",
      "prometheus 127.0.0.1:9090:9090",
    ]);
  });

  it("turns metrics on for the app, so its published port serves /metrics", () => {
    expect(observability.services.app?.environment?.TANGERINE_METRICS_ENABLED).toBe("true");
  });

  it("receives OTLP over gRPC and HTTP on the compose network only", () => {
    const collector = yamlFile<{
      receivers: { otlp: { protocols: Record<string, { endpoint: string }> } };
    }>("docker/observability/otel-collector.yaml");
    expect(
      Object.fromEntries(
        Object.entries(collector.receivers.otlp.protocols).map(([name, { endpoint }]) => [
          name,
          endpoint,
        ]),
      ),
    ).toEqual({ grpc: "0.0.0.0:4317", http: "0.0.0.0:4318" });
    expect(observability.services["otel-collector"]?.ports).toBeUndefined();
  });

  it("queries only the provisioned Prometheus datasource from the starter dashboard", () => {
    const provisioned = yamlFile<{ datasources: { type: string; uid: string }[] }>(
      "docker/observability/grafana/provisioning/datasources/prometheus.yaml",
    ).datasources.map(({ type, uid }) => ({ type, uid }));
    const dashboard: unknown = JSON.parse(
      readFileSync("docs/observability/dashboards/tangerine-starter.json", "utf8"),
    );
    const named = new Set<string>();
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(visit);
        return;
      }
      if (node === null || typeof node !== "object") return;
      const record = node as Record<string, unknown>;
      if (record.datasource !== undefined) named.add(JSON.stringify(record.datasource));
      Object.values(record).forEach(visit);
    };
    visit(dashboard);
    expect(named.size).toBeGreaterThan(0);
    expect([...named].map((value) => JSON.parse(value))).toEqual(provisioned);
  });
});
