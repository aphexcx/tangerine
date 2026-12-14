# The telemetry catalog

**Version:** `tangerine.usage.v1` (events), metric and span names as listed here
**Audience:** anyone adding an instrument, a span or a usage event, and anyone writing a dashboard
against them

This file is the contract. It is deliberately boring and exact: every attribute below is either a
member of a closed list, a bounded number, a boolean, or a fixed-shape identifier where the
usage or log attribute gate validates it. Span attributes are restricted by key; their producers
are responsible for supplying safe values.

`src/telemetry/catalog.ts` defines the runtime catalog. Update this document with code changes;
tests check selected schema and instrument contracts, not every statement in this file.

## Rules

1. **Events are facts, emitted once.** One usage event per thing that happened, emitted after the
   state change it describes committed. No retries, no sampling, no batching semantics the consumer
   has to reason about (the exporter may batch; the emitter does not).
2. **Usage events are never sampled.** A trace sampler at ratio 0 must not reduce the usage stream.
   Debug detail is expendable; the product record is not.
3. **Telemetry is not billing evidence.** Usage events can be lost and should not be used as the
   authoritative billing record.
4. **Closed schema.** An attribute must be declared here with its type and, for enums, its values.
   Usage events and promoted log attributes are shape-checked at runtime. The span helper filters
   top-level attribute keys and shapes model identifiers.
5. **Metrics are bounded.** A metric attribute may hold at most 12 distinct values. Long-tailed
   identifiers (operation ids, tenant ids, hashed caller keys, endpoint ids) are log attributes only.
6. **An undeclared value maps to `other`.** Where a value comes from outside our control, an error
   class, a PMS status code, the emitter maps it into the declared enum and sends `other` for
   anything it does not recognise. A free string never reaches an attribute, so a new provider error
   name cannot become a new label or a new series.
7. **No free text, ever.** No transcript, prompt, completion, tool argument, name, address, unit
   label, phone number, email, URL with a token, or work-order description. See §Prohibited.
8. **Additive within v1.** New events and new optional attributes are a v1 change. Renaming,
   removing or re-typing is v2: emit both for one release, then drop v1.
9. **A name is a promise.** The metric names in §Metrics and their Prometheus translation are an
   operator contract; renaming one is a breaking change and needs a CHANGELOG entry.

## Wire shape

A usage event is an OTel **log record**:

| Field                  | Value                                                                 |
| ---------------------- | --------------------------------------------------------------------- |
| `event.name`           | the catalog name, e.g. `tangerine.call.ended`                         |
| `event.schema`         | `tangerine.usage.v1`                                                  |
| severity               | `INFO` (severity number 9)                                            |
| body                   | empty; every fact is an attribute, so nothing has to parse a string   |
| `trace_id` / `span_id` | the active context's, when there is one, so an event joins its trace  |
| attributes             | `tangerine.*` keys from the table below, plus the resource attributes |

Resource attributes depend on the deployment and SDK configuration:

| Key                           | Source                                   | Notes                                                       |
| ----------------------------- | ---------------------------------------- | ----------------------------------------------------------- |
| `service.name`                | `OTEL_SERVICE_NAME`, default `tangerine` | Identifies the service emitting telemetry                   |
| `service.version`             | `buildInfo()` digest or commit           | never empty; `unknown` when the image was not built with it |
| `deployment.environment.name` | `NODE_ENV`                               | `production`, `development`, `test`                         |

## Attribute types and the shape gate

| Type     | Rule                                                                                                                                               | Example                             |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| enum     | exact member of the declared list                                                                                                                  | `channel=voice`                     |
| bool     | `true` / `false`                                                                                                                                   | `callback_confirmed=true`           |
| count    | integer, `0 ≤ n ≤ 2^31-1`                                                                                                                          | `attempt=2`                         |
| duration | integer milliseconds, `0 ≤ n ≤ 86_400_000`                                                                                                         | `duration_ms=812`                   |
| tokens   | integer, `0 ≤ n ≤ Number.MAX_SAFE_INTEGER`                                                                                                         | `output_tokens=214`                 |
| model    | 1–64 ASCII characters: optional leading `~`, alphanumeric segments with `.`, `_`, `-`, at most one namespace `/`, and optional `:variant` suffixes | `model=anthropic/claude-sonnet-4.5` |
| id       | `/^[A-Za-z0-9_.:-]{1,64}$/`                                                                                                                        | `operation=work-order.create`       |
| hash     | `/^h:[0-9a-f]{16}$/`                                                                                                                               | `caller.key=h:9f2c…`                |

A value that fails its rule is dropped, `tangerine.telemetry.rejected` increments with the signal as
its label, the key is written to the local log so it stays diagnosable, and the event is emitted
without it. Nothing throws in a call path.

## Events (v1)

Every conversation-scoped event carries `channel`; nothing carries a tenant id, because the resource
already does.

### `tangerine.call.started`

| Attribute   | Type | Values / bound                      | Why                                       |
| ----------- | ---- | ----------------------------------- | ----------------------------------------- |
| `channel`   | enum | `voice`, `sms`, `web_chat`          | channel mix                               |
| `provider`  | enum | `twilio`, `retell`, `telnyx`, `web` | transport mix, failover story             |
| `direction` | enum | `inbound`, `outbound`               | inbound-only today; kept for the contract |

### `tangerine.call.ended`

| Attribute          | Type           | Values / bound                                                                                                                   | Why                                                                              |
| ------------------ | -------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `channel`          | enum           | as above                                                                                                                         |                                                                                  |
| `provider`         | enum           | as above                                                                                                                         |                                                                                  |
| `status`           | enum           | `completed`, `failed`, `busy`, `no_answer`, `canceled`, `callStatuses` minus `in_progress`, which cannot be true of a closed row | outcome mix                                                                      |
| `duration_seconds` | count          | `0..86400`                                                                                                                       | call length; the PRICING model keys on it                                        |
| `handoff_reason`   | enum, optional | `emergency`, `callback`, `resolved`, `agent_error`, `routing_transfer`                                                           | how the agent finished, or absent when it simply stopped                         |
| `caller.key`       | hash, optional | salted hash of the E.164                                                                                                         | distinct-caller counts; never a label; absent without `TANGERINE_TELEMETRY_SALT` |

Source: derived from the durable `call.completed` / `conversation.completed` event.

### `tangerine.caller.lookup`

| Attribute | Type  | Values / bound                              | Why                                        |
| --------- | ----- | ------------------------------------------- | ------------------------------------------ |
| `channel` | enum  | as above                                    |                                            |
| `method`  | enum  | `caller_id`, `stated_name_unit`             | recognition versus verification            |
| `result`  | enum  | `matched`, `not_found`, `mismatch`, `error` | is caller ID worth anything                |
| `attempt` | count | `1..5`                                      | how many tries before a caller is verified |

Source: direct, from `src/integrations/pms/recognition.ts` and the `lookup_resident` tool.

### `tangerine.tool.invoked`

| Attribute     | Type     | Values / bound                                                                                                                                                                                                                                                                                                                                        | Why                                        |
| ------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `tool`        | enum     | `search_documents`, `search_listings`, `get_property_facts`, `lookup_resident`, `reject_caller_recognition`, `get_open_work_orders`, `add_work_order_note`, `create_work_order`, `escalate_emergency`, `end_call`, `save_custom_message`, `save_leasing_inquiry`, `tour_slots`, `tour_book`, `tour_find`, `tour_move`, `tour_cancel`, `tour_interest` | which capabilities the agent actually uses |
| `outcome`     | enum     | `ok`, `error`                                                                                                                                                                                                                                                                                                                                         |                                            |
| `duration_ms` | duration | `0..60000`                                                                                                                                                                                                                                                                                                                                            | tool latency against model latency         |
| `channel`     | enum     | as above                                                                                                                                                                                                                                                                                                                                              |                                            |

Source: direct, from the shared tool dispatcher. Never the arguments.

### `tangerine.llm.turn`

| Attribute            | Type               | Values / bound                                                          | Why                                                                     |
| -------------------- | ------------------ | ----------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `model`              | model              | e.g. `claude-sonnet-5-5`                                                | cost and latency by model                                               |
| `channel`            | enum               | as above                                                                | voice has a first-token budget; text does not                           |
| `duration_ms`        | duration           | `0..300000`                                                             |                                                                         |
| `first_token_ms`     | duration, optional | `0..60000`                                                              | the number that decides whether a caller talks over the agent           |
| `input_tokens`       | tokens             |                                                                         | spend                                                                   |
| `output_tokens`      | tokens             |                                                                         | spend                                                                   |
| `cache_read_tokens`  | tokens, optional   |                                                                         | spend                                                                   |
| `stop_reason`        | enum               | `end_turn`, `tool_use`, `max_tokens`, `stop_sequence`, `error`, `other` | truncation and loops                                                    |
| `outcome`            | enum               | `ok`, `error`                                                           |                                                                         |
| `speculative`        | enum, optional     | `adopted`, `discarded`                                                  | separates speculative requests from ordinary turns                      |
| `cache_write_tokens` | tokens, optional   |                                                                         | known cache creation on a discarded speculative call                    |
| `usage_status`       | enum, optional     | `complete`, `partial`, `absent`                                         | final usage received, event-only usage, or no usage on a discarded call |
| `purpose`            | enum, optional     | `opening_router`                                                        | separates the opening router's decision from answering calls            |

Source: direct, from the agent's model loop, the opening router or the router's held opening stream. A router decision emits one fact marked `purpose: opening_router` with `usage_status`; its token counts are absent when the request failed before usage arrived. An adopted stream emits one fact from the model loop, never another from the pool. Discarded streams emit one marked fact each; token counts are absent when the provider supplied no usage before abort.

`usage_status` and `cache_write_tokens` are additional attributes on discarded speculative facts. Ordinary and adopted model-loop facts and metrics keep their existing definitions. `complete` means a final message supplied usage, not that authoritative billing is known. A complete report may still omit cache counts; omitted counts stay absent. `partial` means only stream-event usage was available. `absent` means no usage was reported, never zero-cost work.

### `tangerine.triage.completed`

| Attribute         | Type     | Values / bound                                                                                                                      | Why                                          |
| ----------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `outcome`         | enum     | `completed`, `failed`, `skipped`, `triageStatuses` minus `pending` and `running`, which cannot be true of a finished triage         |                                              |
| `category`        | enum     | `plumbing`, `electrical`, `hvac`, `appliance`, `pest`, `structural`, `locks_access`, `safety`, `noise_neighbor`, `billing`, `other` | what people actually call about              |
| `urgency`         | enum     | `emergency`, `urgent`, `routine`, `informational`                                                                                   | over- and under-escalation                   |
| `responsibility`  | enum     | `landlord`, `tenant`, `unclear`                                                                                                     | policy fit                                   |
| `requires_vendor` | bool     |                                                                                                                                     | dispatch demand                              |
| `confidence`      | enum     | `low`, `medium`, `high` (bucketed: `<0.5`, `<0.8`, else)                                                                            | triage quality without the score's precision |
| `model`           | model    |                                                                                                                                     |                                              |
| `duration_ms`     | duration | `0..300000`                                                                                                                         |                                              |

Source: derived from the durable `call.triaged` / `conversation.triaged` event plus the triage row it
names.

### `tangerine.work_order.created`

| Attribute    | Type           | Values / bound                                    | Why                                                                       |
| ------------ | -------------- | ------------------------------------------------- | ------------------------------------------------------------------------- |
| `priority`   | enum           | `emergency`, `urgent`, `routine`, `informational` |                                                                           |
| `category`   | enum           | as above                                          |                                                                           |
| `created_by` | enum           | `agent`, `triage`, `api`                          | is the agent or a human filing work; the three producers that exist today |
| `channel`    | enum, optional | as above                                          | absent when an operator filed it over the API                             |

Source: derived from the durable `work_order.created` event.

### `tangerine.escalation.raised`

| Attribute            | Type | Values / bound                                          | Why                                            |
| -------------------- | ---- | ------------------------------------------------------- | ---------------------------------------------- |
| `kind`               | enum | `person_in_danger`, `life_safety`, `property_emergency` | the safety path's volume                       |
| `handed_off`         | bool |                                                         | a real transfer versus a callback              |
| `callback_confirmed` | bool |                                                         | how often a callback number had to be re-asked |
| `channel`            | enum | as above                                                | text channels cannot transfer                  |

Source: direct, from `escalate_emergency`.

### `tangerine.operation.invoked`

| Attribute     | Type     | Values / bound                                          | Why                                |
| ------------- | -------- | ------------------------------------------------------- | ---------------------------------- |
| `operation`   | id       | an operation registry id, e.g. `work-order.create`      | which surfaces agents actually use |
| `surface`     | enum     | `http`, `cli`, `mcp`                                    | headless adoption                  |
| `risk`        | enum     | `read`, `write`, `destructive`, `credential`, `routing` |                                    |
| `outcome`     | enum     | `ok`, `error`                                           |                                    |
| `duration_ms` | duration | `0..600000`                                             |                                    |

Source: direct, from the operation runner (`src/operations/run.ts`), which every surface goes
through. Never the arguments, never the result.

### `tangerine.webhook.delivery`

| Attribute    | Type  | Values / bound                                          | Why                                                                                                                   |
| ------------ | ----- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `outcome`    | enum  | `delivered`, `retry`, `failed`                          | is the integration healthy                                                                                            |
| `attempt`    | count | `1..20`                                                 |                                                                                                                       |
| `event_type` | id    | a member of `WEBHOOK_EVENT_TYPES` in `src/db/schema.ts` | which integration events matter; a delivery can only ever carry a webhook type, not an unapproved `approval.*` member |

Source: direct, from the delivery worker.

### `tangerine.pms.sync`

| Attribute     | Type     | Values / bound                                   | Why                                                               |
| ------------- | -------- | ------------------------------------------------ | ----------------------------------------------------------------- |
| `kind`        | id       | the connection's connector kind, e.g. `rentvine` | connector kind; the catalog gains a member when a connector ships |
| `outcome`     | enum     | `ok`, `error`, `skipped`                         |                                                                   |
| `records`     | count    | `0..1000000`                                     | mirror size per pass                                              |
| `duration_ms` | duration | `0..1800000`                                     |                                                                   |

Source: direct, from the sync worker.

## Metrics

Metric attributes are bounded and do not carry caller identifiers. Resource attributes are configured
separately and can be exposed by the metrics exporter.
The exposition names in the last column are the ones `GET /metrics` serves, translated by the
OpenTelemetry Prometheus exporter. An operator's dashboard is a contract, so a rename is a breaking
change.

| OTel name                          | Type      | Unit             | Attributes                                                                                                                                                                                                                                                         | Prometheus exposition                  |
| ---------------------------------- | --------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------- |
| `tangerine.calls.started`          | counter   | `{call}`         | `channel`, `provider`                                                                                                                                                                                                                                              | `tangerine_calls_started_total`        |
| `tangerine.calls.ended`            | counter   | `{call}`         | `status`, `channel`                                                                                                                                                                                                                                                | `tangerine_calls_ended_total`          |
| `tangerine.call.duration`          | histogram | `s`              | `channel`                                                                                                                                                                                                                                                          | `tangerine_call_duration`              |
| `tangerine.conversation.handoff`   | counter   | `{conversation}` | `reason`                                                                                                                                                                                                                                                           | `tangerine_conversation_handoff_total` |
| `tangerine.llm.first_token`        | histogram | `s`              | `model`                                                                                                                                                                                                                                                            | `tangerine_llm_first_token`            |
| `tangerine.llm.turn.duration`      | histogram | `s`              | `model`, `channel`                                                                                                                                                                                                                                                 | `tangerine_llm_turn_duration`          |
| `gen_ai.client.token.usage`        | histogram | `{token}`        | `gen_ai.token.type`, `gen_ai.request.model`                                                                                                                                                                                                                        | `gen_ai_client_token_usage`            |
| `tangerine.llm.turn.errors`        | counter   | `{turn}`         | `kind`: `overloaded`, `rate_limited`, `timeout`, `auth`, `invalid_request`, `network`, `aborted`, `other`                                                                                                                                                          | `tangerine_llm_turn_errors_total`      |
| `tangerine.tool.calls`             | counter   | `{call}`         | `tool`, `outcome`                                                                                                                                                                                                                                                  | `tangerine_tool_calls_total`           |
| `tangerine.triages`                | counter   | `{triage}`       | `outcome`, `urgency`                                                                                                                                                                                                                                               | `tangerine_triages_total`              |
| `tangerine.webhook.deliveries`     | counter   | `{delivery}`     | `outcome`                                                                                                                                                                                                                                                          | `tangerine_webhook_deliveries_total`   |
| `tangerine.pms.sync.runs`          | counter   | `{run}`          | `kind`, `outcome`                                                                                                                                                                                                                                                  | `tangerine_pms_sync_runs_total`        |
| `tangerine.pms.sync.records`       | counter   | `{record}`       | `kind`, `entity`, `action`: `created`, `updated`, `unchanged`, `deleted`, `other`                                                                                                                                                                                  | `tangerine_pms_sync_records_total`     |
| `tangerine.pms.requests`           | counter   | `{request}`      | `kind`, `status_class`: `2xx`, `3xx`, `4xx`, `5xx`, `error`, `other`                                                                                                                                                                                               | `tangerine_pms_requests_total`         |
| `tangerine.caller.recognition`     | counter   | `{decision}`     | `tier`: `anonymous`, `recognized`; `reason`: `none` when recognized, else `disabled`, `invalid_number`, `no_match`, `shared`, `other_property`, `work_phone`, `suppressed`, `stale`, `no_first_name`, `timeout`, `error`, `rejected`, `not_recognized`, or `other` | `tangerine_caller_recognition_total`   |
| `tangerine.caller.lookup.duration` | histogram | `s`              | none                                                                                                                                                                                                                                                               | `tangerine_caller_lookup_duration`     |
| `tangerine.lease.fence.rejected`   | counter   | `{write}`        | none                                                                                                                                                                                                                                                               | `tangerine_lease_fence_rejected_total` |
| `tangerine.routing.safety`         | counter   | `{check}`        | `result`: `emergency`, `error`, `timeout`                                                                                                                                                                                                                          | `tangerine_routing_safety_total`       |
| `tangerine.telemetry.rejected`     | counter   | `{record}`       | `signal` (`traces`, `logs`, `metrics`)                                                                                                                                                                                                                             | `tangerine_telemetry_rejected_total`   |

Notes:

- The exposition column names the metric family. The exporter does not append a unit suffix, so a
  histogram is `tangerine_call_duration` on the wire with `_bucket`, `_sum` and `_count` series
  beside it; `histogram_quantile` reads the `_bucket` series.
- `gen_ai.client.token.usage` deliberately uses the OpenTelemetry semantic-convention name rather
  than a `tangerine_` one: every backend's LLM dashboard already groups on it.

Histogram buckets are seconds and chosen per metric: `call.duration` at
`5, 15, 30, 60, 120, 180, 300, 600, 1200`; `first_token` at `0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 8`
(unchanged); `llm.turn` at `0.5, 1, 2, 4, 8, 16, 30`; `token.usage` at
`16, 64, 256, 1024, 4096, 16384, 65536`; durations that reach the catalog as milliseconds are
exported as seconds to match the exposition names.

## Spans

The catalog lists fixed lifecycle names and two families. Tool names come from the tool catalog;
operation names use the registry ID supplied by the operation runner. The span helper rejects
unknown fixed names, undeclared tool names and malformed operation IDs; it does not rename spans.

| Name              | Kind     | Attributes                                                                                                                                                                                                            | Notes                                                                                                             |
| ----------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `conversation`    | INTERNAL | `channel`, `provider`, `direction`                                                                                                                                                                                    | socket conversation lifecycle                                                                                     |
| `agent.turn`      | INTERNAL | `channel`, `turn.index`                                                                                                                                                                                               | one per caller turn                                                                                               |
| `llm.generate`    | CLIENT   | `gen_ai.system`, `gen_ai.request.model`, `gen_ai.operation.name`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read.input_tokens`, `tangerine.speculative`, `tangerine.physical_id` | no prompt or completion attributes, ever                                                                          |
| `llm.speculate`   | INTERNAL | `gen_ai.request.model`, `tangerine.speculative`, `tangerine.physical_id`, `tangerine.speculation.outcome`                                                                                                             | a speculative stream started before the router chose; `tangerine.speculation.outcome` is `adopted` or `discarded` |
| `tool.<name>`     | INTERNAL | `tool`, `outcome`                                                                                                                                                                                                     | one of the tool names above                                                                                       |
| `caller.lookup`   | INTERNAL | `method`, `result`                                                                                                                                                                                                    |                                                                                                                   |
| `triage.run`      | INTERNAL | `model`, `outcome`                                                                                                                                                                                                    |                                                                                                                   |
| `triage.llm`      | CLIENT   | `gen_ai.system`, `gen_ai.request.model`, `gen_ai.operation.name`, `gen_ai.request.iteration`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read.input_tokens`                       |                                                                                                                   |
| `webhook.deliver` | PRODUCER | `event_type`, `attempt`                                                                                                                                                                                               |                                                                                                                   |
| `http.request`    | SERVER   | `http.request.method`, `http.route`, `http.response.status_code`                                                                                                                                                      | the route pattern, never the raw path                                                                             |
| `operation.<id>`  | INTERNAL | `surface`, `risk`, `outcome`                                                                                                                                                                                          | the registry id                                                                                                   |
| `pms.sync`        | INTERNAL | `kind`, `outcome`                                                                                                                                                                                                     |                                                                                                                   |
| `worker.tick`     | INTERNAL | `loop`                                                                                                                                                                                                                | background loops                                                                                                  |

`turn.index` is the only unbounded-ish number and it is bounded by the turn cap.

## Log records

The pino bridge ships logs to a backend only when one is configured, and only these top-level keys,
in the shapes the catalog declares, become attributes. A log message that passes the bridge's
character, length and contact-pattern checks can also be sent as the record body. The full line
stays on stdout.

```
callId  orgId  provider  module  loop  eventType  deliveryId  attempt  operationId
kind  outcome  reason  errName  err.name  err.code  port  gapMs
```

Four rules beyond the list:

- `err.message` is never promoted. The codebase's own rule is that a message can quote a bound value,
  so the OTLP copy of an error carries its class and code while stdout keeps the message.
- `status` is deliberately absent. The HTTP app logs one, and the RentVine connector logs a
  vendor-controlled work-order status id under the same key, a value we do not choose. Response
  status lives on the `http.request` span instead, and delivery and triage state in metrics.
  A key whose meaning changes with the caller is not safe to allowlist.
- `kind`, `outcome` and `reason` are closed sets: the bridge forwards a declared member and drops
  anything else, as it does for a key that is not on the list. Retry counts use the `attempt` key.
- Every Retell session stop writes one `Retell session stopped` line with `callId` and a `reason`:
  `watchdog`, `invalid_frame`, `lease_lost`, `finalized`, `drain`, `shutdown`, `socket_error`,
  `sync_rejected`, `stale_epoch`, `publish_failed`, `processing_failed` or `identity_switch`. A
  watchdog stop adds `gapMs`, the inbound frame gap that tripped it.

A key not on this list is dropped by the bridge, and the list is asserted by the same test that
asserts the prohibited keys are absent. The `address` a startup line logs today is the example of why
the allowlist, not a value pattern, is the enforcement point.

## Prohibited

Do not add these keys or their sensitive values to telemetry. Tests check representative seeded
values, but shape validation is not a general-purpose content redactor.

```
title  description  summary  body  note  transcript  text  message  prompt  completion
address  street  unit  unit_label  name  first_name  last_name  resident  tenant_name
phone  from_number  to_number  caller_number  callback_number  sms_number  email
recording_url  recording_sid  handoff_data  api_key  token  secret  password
```

Also avoid as _values_: any E.164 number (`/\+[1-9]\d{6,14}/`), any NANP-shaped number
(`/\b\d{3}[-.\s]?\d{3}[-.\s]?\d{4}\b/`), any email (`/@/`), any string over 64 characters, and any
blocked key's value from the row the event was derived from.

The only permitted transformation of a person-linked identifier is
`h:` + the first 16 hex characters of `HMAC-SHA256(TANGERINE_TELEMETRY_SALT, value)`.

## Versioning

| Change                                                                        | Version                                       |
| ----------------------------------------------------------------------------- | --------------------------------------------- |
| new event, new optional attribute, new span, new metric                       | v1, additive                                  |
| adding a required attribute                                                   | v1.1, consumers must tolerate absence         |
| renaming, removing, re-typing an attribute, changing an enum member's meaning | v2: emit both for one release                 |
| changing a Prometheus name                                                    | breaking; CHANGELOG and a deprecation release |

A consumer should key on `event.name` and read only the attributes it knows. The emitter's
`event.schema` tells it which contract the record was written against.
