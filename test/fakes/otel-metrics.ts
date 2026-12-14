/**
 * A `MeterProvider` a test can read. Instruments created from `meter` are recorded as usual and
 * exported on demand, so an assertion asks for one metric by name and the attributes it was
 * recorded with instead of serializing a registry.
 *
 * `@opentelemetry/sdk-metrics` 3.x dropped `InMemoryMetricReader`; this is the same thing in a
 * dozen lines: a `MetricReader` with cumulative temporality whose collected data stays in the
 * result it returns, which is all a test needs. Values accumulate across `collect()` calls, so a
 * counter read twice reports the same total.
 */
import type { Attributes, Meter } from "@opentelemetry/api";
import {
  type DataPoint,
  DataPointType,
  type Histogram,
  MeterProvider,
  type MetricData,
  MetricReader,
} from "@opentelemetry/sdk-metrics";

class InMemoryMetricReader extends MetricReader {
  protected onShutdown(): Promise<void> {
    return Promise.resolve();
  }

  protected onForceFlush(): Promise<void> {
    return Promise.resolve();
  }
}

export type OtelMetricPoint = { attributes: Attributes; value: number };

export type OtelMetrics = {
  meter: Meter;
  provider: MeterProvider;
  collect(): Promise<void>;
  names(): Promise<string[]>;
  counter(name: string, attributes?: Attributes): Promise<number>;
  histogramCount(name: string, attributes?: Attributes): Promise<number>;
  points(name: string): Promise<OtelMetricPoint[]>;
  unitOf(name: string): Promise<string | undefined>;
  shutdown(): Promise<void>;
};

function contains(attributes: Attributes, wanted: Attributes): boolean {
  return Object.entries(wanted).every(([key, value]) => attributes[key] === value);
}

function sumPoints(metric: MetricData): Array<DataPoint<number>> {
  switch (metric.dataPointType) {
    case DataPointType.SUM:
    case DataPointType.GAUGE:
      return metric.dataPoints;
    default:
      return [];
  }
}

function histogramPoints(metric: MetricData): Array<DataPoint<Histogram>> {
  return metric.dataPointType === DataPointType.HISTOGRAM ? metric.dataPoints : [];
}

export function installOtelMetrics(): OtelMetrics {
  const reader = new InMemoryMetricReader();
  const provider = new MeterProvider({ readers: [reader] });
  const meter = provider.getMeter("tangerine");

  async function metricNamed(name: string): Promise<MetricData | undefined> {
    const { resourceMetrics } = await reader.collect();
    for (const scope of resourceMetrics.scopeMetrics) {
      const metric = scope.metrics.find((candidate) => candidate.descriptor.name === name);
      if (metric) return metric;
    }
    return undefined;
  }

  async function points(name: string): Promise<OtelMetricPoint[]> {
    const metric = await metricNamed(name);
    if (!metric) return [];
    if (metric.dataPointType === DataPointType.HISTOGRAM) {
      return metric.dataPoints.map((point) => ({
        attributes: point.attributes,
        value: point.value.count,
      }));
    }
    return sumPoints(metric).map((point) => ({ attributes: point.attributes, value: point.value }));
  }

  async function pick<T>(
    name: string,
    attributes: Attributes | undefined,
    read: (metric: MetricData) => Array<DataPoint<T>>,
  ): Promise<T | undefined> {
    const metric = await metricNamed(name);
    if (!metric) return undefined;
    const candidates = read(metric);
    const hit =
      attributes === undefined
        ? candidates.find((point) => Object.keys(point.attributes).length === 0)
        : candidates.find((point) => contains(point.attributes, attributes));
    return hit?.value;
  }

  return {
    meter,
    provider,
    async collect() {
      await reader.collect();
    },
    async names() {
      const { resourceMetrics } = await reader.collect();
      return resourceMetrics.scopeMetrics.flatMap((scope) =>
        scope.metrics.map((m) => m.descriptor.name),
      );
    },
    async counter(name, attributes) {
      return (await pick(name, attributes, sumPoints)) ?? 0;
    },
    async histogramCount(name, attributes) {
      return (await pick(name, attributes, histogramPoints))?.count ?? 0;
    },
    points,
    async unitOf(name) {
      const metric = await metricNamed(name);
      return metric?.descriptor.unit;
    },
    async shutdown() {
      await provider.shutdown();
    },
  };
}
