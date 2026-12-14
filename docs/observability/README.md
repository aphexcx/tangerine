# Self-hosted observability

Tangerine speaks OpenTelemetry over OTLP: traces, metrics and logs, plus a versioned stream of
product usage events. Point it at anything that accepts OTLP and the same code that serves the phone
line answers "how are people using this" and "where did that call give up".

[CATALOG.md](CATALOG.md) describes the metrics, spans, log attributes and usage events.
This page is the operator's half, what to set, what leaves the process, and what to do about the
local Prometheus endpoint.

## Nothing leaves unless you ask

`OTEL_EXPORTER_OTLP_ENDPOINT` is the on/off switch. With it unset and `TANGERINE_METRICS_ENABLED`
off, `startTelemetry` constructs no `TracerProvider`, `MeterProvider` or `LoggerProvider`, starts no
export timer and registers nothing; every instrumented call site hits the OpenTelemetry API's no-op
handles. There is no default endpoint, no localhost fallback and no phone-home. A value that is not
an http(s) URL is logged as a warning and leaves export off; a telemetry mistake never stops a
call. These switches do not cover the browser: a browser that opens `/docs` fetches the API
reference script from jsDelivr (`cdn.jsdelivr.net`).

The Prometheus endpoint is a second, independent switch. `TANGERINE_METRICS_ENABLED=true` mounts
`GET /metrics`; without it the route is a 404.

## What is exported

| Signal       | What it carries                                                                                                                                                         | Contract                                           |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Traces       | One trace per conversation: agent turns, model calls, tool calls, triage, caller lookup, webhook deliveries, HTTP requests                                              | [CATALOG.md § Spans](CATALOG.md#spans)             |
| Metrics      | Call volume and duration, outcomes, handoffs, tool and model errors, model latency, token usage, triage, webhooks, PMS traffic and caller recognition                   | [CATALOG.md § Metrics](CATALOG.md#metrics)         |
| Logs         | A copy of the pino lines, with only the allowlisted top-level keys promoted to attributes; stdout keeps the full line                                                   | [CATALOG.md § Log records](CATALOG.md#log-records) |
| Usage events | `tangerine.usage.v1` log records, one per product fact, with `event.name`, `event.schema`, `INFO` severity, no body and `tangerine.*` attributes from the closed schema | [CATALOG.md § Events](CATALOG.md#events-v1)        |

Usage events are log records, not a fourth exporter. A trace sampler at ratio 0 still ships every
usage event, but `OTEL_LOGS_EXPORTER=none` turns them off along with the log copy. If you want
product usage without logs, leave the logs exporter on and drop the
pino lines downstream, or point logs at a store you already pay for.

## Configuration

| Variable                      | Default                        | Meaning                                                                                     |
| ----------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset                          | The on/off switch. A base URL; the exporter appends `/v1/traces`, `/v1/metrics`, `/v1/logs` |
| `OTEL_EXPORTER_OTLP_HEADERS`  | unset                          | Backend credential as `key=value,key2=value2`, comma-separated. Never logged                |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf`                | OTLP over HTTP/protobuf                                                                     |
| `OTEL_SERVICE_NAME`           | `tangerine`                    | The service name a backend groups by                                                        |
| `OTEL_RESOURCE_ATTRIBUTES`    | unset                          | Extra resource attributes, comma-separated. Merged; the core's own `service.*` keys win     |
| `OTEL_TRACES_SAMPLER`         | `parentbased_always_on`        | The sampler. Set `parentbased_traceidratio` to make the ratio below take effect             |
| `OTEL_TRACES_SAMPLER_ARG`     | `1`                            | Ratio for a ratio sampler, `0` to `1`                                                       |
| `OTEL_METRIC_EXPORT_INTERVAL` | `60000`                        | OTLP metric export interval in milliseconds; the SDK's default                              |
| `OTEL_LOGS_EXPORTER`          | `otlp` when an endpoint is set | `otlp` copies logs to the backend, `none` keeps them on stdout only                         |
| `TANGERINE_METRICS_ENABLED`   | `false`                        | Mounts the local Prometheus endpoint at `GET /metrics`                                      |
| `TANGERINE_TELEMETRY_SALT`    | unset                          | Salt for the caller key on usage events. Unset means that attribute is never emitted        |

Two things the endpoint is not: it is not a per-signal URL (put `.../otlp` in it, never
`.../otlp/v1/traces`), and it is not a vendor selector. Every backend below is the same code path.

Header values are never held in the config or logged: the parser keeps their names only, and the
startup warning carries the parser's message, not the credential. Spaces after the commas in
`OTEL_EXPORTER_OTLP_HEADERS` become part of the value, so write `key=value,key2=value2` with none.

A cell that refreshes gateway tokens (`RETELL_AUTH_MODE=gateway` with
`RETELL_GATEWAY_TOKEN_REFRESH_URL` set) takes its telemetry token from the same refresh response,
which carries it under `telemetry` next to the gateway token.
Its exporters then send OTLP/HTTP JSON and ask for `Authorization: Bearer <telemetry token>` on
every export, so a rotated token reaches the next batch without a restart and wins over an
`Authorization` in `OTEL_EXPORTER_OTLP_HEADERS`, because the gateway ingest route reads the bearer
from `authorization` and refuses protobuf with 415.

## Per-backend quick starts

### Grafana Cloud

Copy the endpoint and the numeric instance ID from the stack's OpenTelemetry tile, and mint an
access-policy token with `traces:write`, `metrics:write` and `logs:write`.

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=https://otlp-gateway-prod-us-east-0.grafana.net/otlp
OTEL_EXPORTER_OTLP_HEADERS='Authorization=Basic <base64 of instance-id:token>'
```

The header is HTTP basic auth over those two values, so build it rather than guessing:

```sh
printf '%s:%s' "$INSTANCE_ID" "$TOKEN" | base64 -w0   # GNU
printf '%s:%s' "$INSTANCE_ID" "$TOKEN" | base64 | tr -d '\n'   # macOS
```

The region in the endpoint differs per stack; copy the one Grafana shows you.

### Honeycomb

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=https://api.honeycomb.io
OTEL_EXPORTER_OTLP_HEADERS='x-honeycomb-team=<api key>'
```

Use `https://api.eu1.honeycomb.io` for the EU region. Over OTLP, Honeycomb takes the dataset from
`service.name`, so `OTEL_SERVICE_NAME` is the knob that separates two deployments.

### SigNoz

Self-hosted SigNoz exposes its collector directly:

```sh
OTEL_EXPORTER_OTLP_ENDPOINT='http://<signoz-collector-host>:4318'
```

SigNoz Cloud wants the ingestion key in a header:

```sh
OTEL_EXPORTER_OTLP_ENDPOINT='https://ingest.<region>.signoz.cloud:443'
OTEL_EXPORTER_OTLP_HEADERS='signoz-ingestion-key=<key>'
```

### Axiom

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=https://api.axiom.co
OTEL_EXPORTER_OTLP_HEADERS='Authorization=Bearer <api token>,X-Axiom-Dataset=<dataset>'
```

The dataset header is required: Axiom routes OTLP records by it, and the token must have permission
to write to that dataset.

### Any OpenTelemetry Collector

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318
```

No headers are needed unless the collector sits behind an authenticating proxy.

The checked-in [local stack](../../docker-compose.observability.yml) is a worked example: the app
sends OTLP to `http://otel-collector:4318` on the compose network.

## The local stack

```sh
cp .env.example .env    # fill in ANTHROPIC_API_KEY, TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN
docker compose -f docker-compose.yml -f docker-compose.observability.yml up --build
```

The app still needs a provider it can boot with, exactly as the base stack does; with
`TELEPHONY_PROVIDER=retell` it wants that provider's key, socket secret and an HTTPS
`PUBLIC_BASE_URL` instead. The observability services do not care which one you use.

The override adds four services to the base file and sets two variables on the app:
`OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318` and `TANGERINE_METRICS_ENABLED=true`.

| Service          | What it does                                                                                                           | Where to look          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `app`            | Tangerine, unchanged except for the two variables                                                                      | http://localhost:3000  |
| `otel-collector` | Receives OTLP on 4317 (gRPC) and 4318 (HTTP), scrapes `app:3000/metrics`, exports traces to Jaeger and metrics on 8889 | collector logs         |
| `jaeger`         | Trace store and UI                                                                                                     | http://localhost:16686 |
| `prometheus`     | Scrapes the collector's prometheus exporter                                                                            | http://localhost:9090  |
| `grafana`        | Provisioned Prometheus datasource and the `Tangerine starter` dashboard                                                | http://localhost:3001  |

Grafana listens on host port 3001 because the base file already publishes the app on 3000. The
default login is `admin` / `admin`; the stack is a local one, so change it if the machine is shared.

What each part of the stack can be reached from:

- **Any network that reaches the host:** the app on port 3000, as in the base file. This override
  sets `TANGERINE_METRICS_ENABLED=true`, so `GET /metrics` answers on that same port without
  credentials, next to `/v1`. Block `/metrics` at a proxy or firewall if the host is reachable from
  outside; [Operations](../OPERATIONS.md#operations) says the same for any deployment.
- **The host:** Jaeger (16686), Prometheus (9090) and Grafana (3001) bind to loopback, so no other
  machine reaches them. Jaeger and Prometheus ask for no login.
- **The compose network only:** the collector's OTLP receivers on 4317 (gRPC) and 4318 (HTTP), its
  Prometheus exporter on 8889, and Jaeger's own span intake, OTLP included. Any container on that
  network can push telemetry into the collector or into Jaeger. A process outside it cannot, because
  none of these ports is published to the host.

Logs have no store in this stack. The collector's `debug` exporter prints them to its own stdout, so
`docker compose logs otel-collector` is where a log record or a usage event shows up. Traces and
metrics are the two signals the stack keeps.

With the metrics flag on, the app's meter provider holds the Prometheus reader only, so its metrics
are scraped from `/metrics` rather than pushed over OTLP. Traces and logs still go over OTLP. That
is deliberate here: one path per signal, and no series counted twice.

Check that each hop answers:

```sh
curl -s http://localhost:16686/api/services
curl -s 'http://localhost:9090/api/v1/query?query=tangerine_calls_started_total'
curl -s http://localhost:3001/api/health
```

`down -v` removes the Grafana volume and the app's `tangerine-data` volume with it, so the local
database goes too.

## The Prometheus endpoint

`GET /metrics` answers only with `TANGERINE_METRICS_ENABLED=true`; unset or false is a 404. It is
unauthenticated, which is what Prometheus expects and why it belongs on a private network or a
compose network rather than the public ingress. The exposition also carries `target_info`, which
includes the process and host resource attributes, pid, executable path, command arguments, host
name, so a public endpoint discloses more than call counts.

Histograms expose the usual `_bucket`, `_sum` and `_count` series; the table in the
[Operations](../OPERATIONS.md#operations) names the family, and a dashboard queries the series it needs.

A minimal scrape config:

```yaml
scrape_configs:
  - job_name: tangerine
    static_configs:
      - targets: ["tangerine:3000"]
```

The collector in the local stack does exactly this and re-exports the result, which is the pattern
to copy when the app and the collector are on the same private network.

## The caller salt

`tangerine.call.ended` may carry `caller.key`, the only person-linked value in the catalog. It is
`h:` plus the first 16 hex characters of `HMAC-SHA256(TANGERINE_TELEMETRY_SALT, <E.164 number>)`,
which is enough to count distinct callers and nothing else.

Unset, the attribute is never emitted. Set it to a long random value and keep it out of logs and
commits; anyone holding it and a candidate number can test whether that number called. Rotating the
salt changes every key, so distinct-caller counts restart at the rotation.

## Privacy

Usage event attributes pass a shape gate; rejected usage attributes are counted on
`tangerine.telemetry.rejected`. The log bridge separately filters attributes and message bodies.
These checks are not a general-purpose redaction system: avoid putting sensitive values in log
messages or identifier-shaped fields, and treat stdout as potentially sensitive.

Two consequences worth knowing when you read the data:

- A failed turn's span carries the error class as its status description and the log record carries
  `err.name` and `err.code`. `err.message` never leaves stdout, because a message can quote a bound
  value.
- The pino bridge forwards only the allowlisted keys. A new log field is dropped until it is added to
  the catalog, which is the point.

The full prohibited list and the attribute types are in
[CATALOG.md § Prohibited](CATALOG.md#prohibited).

## Sampling

Traces are sampled by `OTEL_TRACES_SAMPLER`. Unset, the SDK uses its parent-based always-on sampler
and keeps every trace, which is the right default for a self-hosted instance's volume. To keep a
fraction, set both variables:

```sh
OTEL_TRACES_SAMPLER=parentbased_traceidratio
OTEL_TRACES_SAMPLER_ARG=0.2
```

`OTEL_TRACES_SAMPLER_ARG` on its own changes nothing: only a ratio sampler reads it. Lower the ratio
when a backend bill or a busy week says so, not by default.

Metrics are not sampled. Usage events are not sampled either: a ratio of `0` still ships every one,
because the product record is not debugging detail.
