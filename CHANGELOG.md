# Changelog

Notable changes to Tangerine, newest first.

## Unreleased

## 0.1.0 - 2026-12-13

The first public release of Tangerine, open-source voice AI for property management.

### Calls, texts and chat

- Answers resident maintenance calls through Retell AI or direct Twilio ConversationRelay, with optional SMS and web chat channels.
- Tries to match a stated name and unit to resident records, and takes the request unverified when it cannot.
- Triages maintenance requests, creates work orders, logs emergencies, gives safety guidance and can transfer a voice call to a configured contact.
- Configured lines run workflows such as a front desk, document answers, leasing inquiries and department routing. On the Anthropic provider, a small router model picks the opening workflow, and `RETELL_OPENING_ROUTER=false` turns it off.
- A published line reaches a running cell through `PUT /internal/line-bindings` without a restart, as long as only the line changes.
- Stores transcripts, summaries and callback requests for the property team.

### Integrations

- A read-only Rentvine PMS integration, and experimental AppFolio and Buildium read connectors that require an explicit `experimental: true` credential opt-in.
- Signed webhooks (`X-Tangerine-Signature`, `X-Tangerine-Event`, `X-Tangerine-Delivery`) and a durable, per-organization event log. `GET /v1/events` pages it by `seq`, and `GET /v1/events/stream` serves it as Server-Sent Events with `Last-Event-ID` resume.

### Operating headlessly

- An HTTP API with OpenAPI at `GET /openapi.json`, a CLI, an MCP server and an agent skill in `skills/tangerine/SKILL.md`, all generated from one operations registry.
- State-changing writes accept an `Idempotency-Key` and replay the stored response on retry; a write that does not honor a key refuses one instead of ignoring it.
- API keys use the `tg_live_` prefix and can be limited to selected properties.
- CLI exit codes are a contract: `3` not found, `4` conflict, `5` not permitted, `6` rate limited, `7` waiting on a human.

### Storage and operations

- Everything is stored in one SQLite file at `TANGERINE_DB_PATH`, and documents are searched with FTS5.
- Litestream replicates the file to S3-compatible storage, and `backup status`, `backup verify`, `backup restore` and `migrate status` inspect the local data directory.
- `GET /version`, `GET /internal/status`, `GET /internal/usage`, `tangerine bootstrap`, gateway mode and `SERVICE_STATE=suspended` are optional operator hooks that change nothing by default.
- `GET /` is a small instance page that links the corresponding source from `SOURCE_URL`.
- OpenTelemetry traces, metrics and logs export only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set, and usage events carry no caller identity.

### Project

- Licensed under AGPL-3.0-only, with commercial licenses available from the author.
- `SECURITY.md`, `CODE_OF_CONDUCT.md`, issue templates, and CI that runs lint, typecheck and tests with no paid API keys.
