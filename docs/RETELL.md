# Retell-managed telephony

Retell is an additive adapter, not a migration away from Twilio. It manages the number, carrier, STT, TTS and turn-taking; Tangerine's agent performs resident confirmation, document search, maintenance work orders and post-call triage. Do not create a separate Retell-hosted prompt agent for this path.

The reference test setup is a **temporary machine behind a Cloudflare quick tunnel**, running only during a test session; this guide does not describe an always-on deployment. Nothing in this implementation starts a test session, purchases a number, changes production routing, places a call, releases a number or schedules cleanup. Retell-managed numbers and call minutes are billed to your Retell account.

**Protected numbers:** if your Retell account also serves other applications, set `RETELL_PROTECTED_NUMBERS` to their numbers (comma-separated E.164) on every Tangerine deployment and operator shell that uses that account. It is empty by default, so nothing is protected until you set it, and a malformed list stops the app and the lifecycle commands rather than being ignored. Never call them, enroll them in cleanup, rebind them, update/delete/release them, or change any agent or LLM bound to them. Runtime bindings and transfer destinations explicitly reject protected numbers; lifecycle enrollment/release also refuse them. Create a new, separately named Tangerine custom-LLM agent and use only a newly authorized, explicitly designated test number. Do not repurpose an agent found on an existing account number. A designated number with existing agent bindings needs an explicit ownership/binding confirmation; foreign bindings are not ours to modify.

## Configuration and adapter contract

`TELEPHONY_PROVIDER=twilio` preserves the previous default. `retell` mounts only Retell routes and starts without `TWILIO_ACCOUNT_SID` or `TWILIO_AUTH_TOKEN`; `both` mounts both providers and validates both sets of credentials. `src/telephony/types.ts` defines the small adapter contract: provider identity, explicit transfer/recording capabilities, route mounting, background reconciliation and shutdown draining. Business tools never call a telephony API.

Required Retell configuration (set secret values through your platform's secure environment variables or secret manager, never in source control):

| Variable                           | Meaning                                                                                                                                                                                                           |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_BASE_URL`                  | Public HTTPS origin with working WebSocket upgrades                                                                                                                                                               |
| `TANGERINE_DB_PATH`                | SQLite file the core owns; run the included migrations before routing calls                                                                                                                                       |
| `ANTHROPIC_API_KEY`                | Voice and triage access when using the default Anthropic provider; other providers use their own key                                                                                                              |
| `RETELL_API_KEY`                   | Retell workspace API key bearing the **webhook badge**, used for authenticated call lookup and raw-body callback verification unless both gateway modes are enabled                                               |
| `RETELL_WEBSOCKET_SECRET`          | Independent random 32–128 character URL-safe secret; generate at least 32 random bytes and base64url encode them                                                                                                  |
| `RETELL_WEBSOCKET_PREVIOUS_SECRET` | Optional. During a rotation, the secret being replaced, accepted beside the current one until the agent and every number carry the new URL. Empty matches nothing; it must differ from the current secret         |
| `RETELL_BINDINGS`                  | JSON array of operator-approved `agentId`, `phoneNumber` and `propertyId`; optional `emergencyTransferNumber` is an explicit safe E.164 destination. Empty bindings route no numbers.                             |
| `RETELL_PROTECTED_NUMBERS`         | Optional, empty by default. Comma-separated E.164 numbers of other applications on this Retell account; bindings, transfer destinations and lifecycle commands refuse them. Set it whenever the account is shared |

Example non-secret binding shape:

```json
[
  {
    "agentId": "agent_REPLACE",
    "phoneNumber": "+15550002000",
    "propertyId": "00000000-0000-4000-8000-000000000001",
    "emergencyTransferNumber": "+15550009999"
  }
]
```

The property must already exist in this database and belong to the intended organization. Retell bindings are separate from the property's legacy `phoneNumber`, which remains the direct-Twilio routing field. This lets both providers serve the same property without stealing each other's number. Duplicate Retell numbers are rejected. Do not put tenant IDs in caller-controlled dynamic variables to authorize routing.

`RECORD_CALLS` controls only direct Twilio. Retell recording and retention are configured on the Retell agent; this implementation neither downloads recordings nor exposes temporary recording URLs in the application's recording fields. With the default Anthropic provider, `VOICE_MODEL` defaults to `claude-sonnet-5-5` for live conversation and `TRIAGE_MODEL` to `claude-opus-5-5` for post-call analysis. Both settings also apply to direct Twilio and can be overridden independently; see [provider configuration](CONFIGURATION.md) for other defaults.

### Gateway mode

A deployment that must not hold the account-wide Retell key can put a proxy in front of the read-only API it uses. Every setting below is optional; unset keeps today's behaviour:

| Variable                        | Default                    | Meaning                                                                                    |
| ------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------ |
| `RETELL_BASE_URL`               | `https://api.retellai.com` | Base URL for Get Call; the path and response schema are unchanged                          |
| `RETELL_AUTH_MODE`              | `account`                  | `gateway` sends `RETELL_GATEWAY_TOKEN` as the bearer instead of `RETELL_API_KEY`           |
| `WEBHOOK_TRUST_MODE`            | `retell`                   | `gateway` verifies `X-Tangerine-Gateway-Signature` on the Retell and Telnyx webhook routes |
| `RETELL_GATEWAY_TOKEN`          |                            | Tenant-scoped token; required when `RETELL_AUTH_MODE=gateway`                              |
| `RETELL_GATEWAY_WEBHOOK_SECRET` |                            | Shared secret for the Retell webhook's gateway signature; required in gateway trust mode   |
| `SMS_GATEWAY_WEBHOOK_SECRET`    |                            | Separate secret for the SMS webhook's gateway signature; required when SMS is enabled      |

The gateway signature is `t=<unix seconds>,v1=<hex HMAC-SHA256>` over `<t>.<raw body>`, the same shape as the outbound `X-Tangerine-Signature`. Anything outside a five-minute window is refused in both directions. The Retell webhook body remains a lookup id: the call is fetched through the authenticated Get Call before any field is trusted. A valid replay within the freshness window can trigger another lookup; provider state and binding checks determine finalization. The SMS webhook uses its own `SMS_GATEWAY_WEBHOOK_SECRET`; in gateway mode the gateway's signed body is the authority there, because the SMS provider offers no message lookup, so the two secrets are deliberately not interchangeable. The socket URL and voice path never traverse the gateway; only REST and webhooks do.

`RETELL_API_KEY` is not required when both modes are `gateway`. It is still required when only `RETELL_AUTH_MODE=gateway`, because Retell's own webhook signature is verified with it. A missing token or secret fails configuration at startup rather than at the first call.

With `RETELL_GATEWAY_TOKEN_REFRESH_URL` set, the cell treats the gateway and telemetry tokens as opaque, refreshes both five minutes before the refresh time the endpoint returns, and keeps the tokens it holds while a failed refresh retries with exponential backoff and logs a warning, then an error, as the token nears expiry; this relies on the gateway accepting an old token for a short overlap past its expiry and on every token it mints for a tenant being independently valid, so a refresh, clock skew or several cell processes refreshing at once never refuse a live call.

## Temporary test session

Run the app on a temporary machine; expose only the app's local port through a [Cloudflare quick tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/). Quick tunnels need no permanent DNS or named-tunnel setup, have no uptime guarantee, and generate a new random hostname each session.

1. Prepare the test database and application with `pnpm install --frozen-lockfile`, `TANGERINE_DB_PATH=./tangerine.db pnpm db:migrate` and `pnpm build`. Configure `TELEPHONY_PROVIDER=retell`, the secure keys/socket secret and the explicit test-number binding. Install `cloudflared` if the machine does not have it.
2. Start `cloudflared tunnel --url http://127.0.0.1:3000` in the background and keep it running. Capture its new `https://RANDOM.trycloudflare.com` origin. The local origin will be unavailable until the next step starts the app.
3. Set `PUBLIC_BASE_URL` to that session's HTTPS origin, set `PORT=3000`, and run `pnpm start` in the background. Check local and tunneled `/healthz` and `/readyz` before configuring Retell. Do not print the socket secret or its full URL in status output.
4. Update **only the isolated Tangerine agent** for this session: custom-LLM URL `wss://RANDOM.trycloudflare.com/retell/llm/YOUR_SOCKET_SECRET` and webhook URL `https://RANDOM.trycloudflare.com/retell/webhook`. Published versions are immutable: create a new draft with `POST /create-agent-version/{NEW_TANGERINE_AGENT_ID}`, update that draft, publish it, and bind the designated test number to the new version if it is pinned. Never update a protected application's agents, LLMs or numbers. Repeat these version and URL updates whenever the quick tunnel restarts; an old hostname is not reusable.
5. Keep the app, database and tunnel alive for the whole call **and post-call triage/callback processing**. If the host is a cloud development machine that sleeps when idle, a running server or detached tunnel does not by itself keep it awake: keep the host awake for the session, until triage has finished.
6. When the test and persistence checks finish, stop the app and quick tunnel and let the host sleep again. Do not schedule always-on startup. Copy any test database or enrollment data you want to keep off the temporary machine; do not rely on a sleeping machine for webhook delivery. Do not call the test number outside an active session: its temporary backend is intentionally unavailable.

## Retell dashboard / API setup

1. Start the temporary quick-tunnel session above. The Node process holds the socket for the call; it is not an always-on deployment. Allow outbound HTTPS to `api.retellai.com` and Anthropic, and verify WebSocket upgrades and callbacks through the current quick-tunnel hostname before the test.
2. In Retell, create a **new Custom LLM** voice agent named distinctly for Tangerine, select an available voice, and set **Custom LLM URL** to `wss://YOUR_HOST/retell/llm/YOUR_SOCKET_SECRET`. Retell appends `/{call_id}`. The socket secret is not the API key. Do not include a real secret in tickets, screenshots or logs. Keep this URL out of reverse-proxy/access/error logs, APM URL capture and deployment output; the app itself redacts the entire socket path.
3. Configure the agent webhook URL as `https://YOUR_HOST/retell/webhook`, with `call_started`, `call_ended`, and `call_analyzed` events. Use a ten-second webhook timeout. The API key with the webhook badge must match the server's `RETELL_API_KEY`.
4. To preserve final transcripts for reconciliation, select `data_storage_setting: "everything"` and a retention period approved for resident data. `basic_attributes_only` and post-call PII deletion can remove data needed for this integration. Do not enable those modes without designing durable callback ingestion first.
5. Set `RETELL_BINDINGS` to the exact agent ID, designated Retell number and database property UUID. Start/restart the service with that binding before enabling inbound traffic. Emergency transfer is disabled unless `emergencyTransferNumber` is explicitly set; never point it to an unverified destination or to the same inbound number.
6. Only after purchase/routing approval, use Retell **Phone Numbers → Add number → Buy new number**, choose a Retell-managed Twilio or Telnyx number and assign this custom-LLM agent as its inbound agent. No direct carrier account or imported-number workflow is needed. Leave outbound routing unset unless separately approved. Existing production numbers must not be rerouted for this test.

Equivalent agent API fields for `POST /create-agent` are shown below. `PATCH /update-agent/{agent_id}` is allowed only for that newly created Tangerine agent, never an existing application's agent. Supply a valid account voice ID. This is a request template, not an automatically executed provisioning command:

```json
{
  "agent_name": "Tangerine maintenance test",
  "voice_id": "REPLACE_WITH_AVAILABLE_VOICE_ID",
  "response_engine": {
    "type": "custom-llm",
    "llm_websocket_url": "wss://YOUR_HOST/retell/llm/YOUR_SOCKET_SECRET"
  },
  "webhook_url": "https://YOUR_HOST/retell/webhook",
  "webhook_events": ["call_started", "call_ended", "call_analyzed"],
  "webhook_timeout_ms": 10000,
  "data_storage_setting": "everything"
}
```

The adapter intentionally rejects web calls and outbound calls. Retell's Test Audio web-call panel does not satisfy this inbound-number binding policy; do not weaken it for a hosted demo. Custom-LLM agents do not support Retell's LLM playground or simulation tests. Local protocol integration tests cover the socket without making a phone call.

Publish only the new Tangerine draft version in the dashboard before binding the number. The current API is `POST /publish-agent-version/{NEW_TANGERINE_AGENT_ID}` with `{"version": VERSION_RETURNED_BY_RETELL}`; the old `publish-agent` endpoint is deprecated. If configuring the designated number through the API, use weighted `inbound_agents: [{"agent_id":"NEW_TANGERINE_AGENT_ID","agent_version":PUBLISHED_VERSION,"weight":1}]`, not the removed singular `inbound_agent_id` field. Never apply either operation to an existing application's agent or number. See [Publish Agent](https://docs.retellai.com/api-references/publish-agent) and [phone-number field migration](https://docs.retellai.com/deprecation-notice/2026/03-31_phone_number_agent_fields).

## Security, identity and spoken history

Retell sends no socket authentication headers. The protected URL is checked in constant time before upgrade, then the server retrieves the call via its authenticated Retell API connection. It matches call ID, inbound phone-call type, agent ID and called number to an operator-managed property binding. Socket `call_details`, webhook metadata, dynamic tenant variables and caller `From` do not authorize tenancy or identify a resident. The resident tool still requires the caller's stated name and unit; phone matching is not verification.

Callbacks verify HMAC-SHA256 over exact raw bytes plus the signature timestamp, with a five-minute freshness window in both directions and constant-time digest comparison. Duplicate valid deliveries are acknowledged idempotently, not treated as new calls. The callback payload supplies only a lookup ID; final transcript and status come from authenticated Get Call. A callback cannot close a different tenant's call by forging its number or metadata.

Retell's full transcript is the authority for spoken text. Each generation starts from that transcript plus trusted local tool results, never the previous generated-but-unspoken draft. New response IDs abort old generation, only one generation/tool sequence runs at a time, and one latest pending response replaces older queued requests. Duplicate/stale response IDs are ignored. Tool writes that already committed are retained even if speech is discarded. Reminders do not duplicate caller turns. A socket close leaves the call open for callback finalization/reconciliation rather than prematurely starting triage.

A lease row claimed in SQLite prevents simultaneous processing of the same call socket by processes sharing that database. A reconnect arriving before the old socket releases its lease receives a retryable refusal. Four seconds of inactivity terminates the stale transport without waiting for a close handshake; in-flight work drains before ownership is released. The app accepts up to four Retell sessions per process, sharing the SQLite connection. Frames and transcripts are bounded; model responses have a 30-second deadline; API lookups have a five-second deadline. SQLite's busy timeout bounds database waits. There is no unbounded per-frame work queue.

## Persistence and compatibility

Retell IDs are never stored in `twilioCallSid`. API clients must accept its `null` value for Retell and use the provider-scoped identifier. Both call webhook payloads expose provider identity.

Spoken transcript replacement and final call closure are transactional, retaining local tool audit rows. Terminal callbacks (`call_ended` or `call_analyzed`, either order) produce one terminal call, one `call.completed` delivery per subscription and one triage job. Subsequent events cannot rewrite the transcript or reset completed triage. The existing triage lease and work-order checks still apply. A Retell-only reconciliation worker re-fetches pending known calls every minute if callbacks were lost; direct-Twilio timeout reaping never closes Retell rows. For valid session snapshots, missing final transcripts block finalization except for `not_connected` calls; invalid snapshots have separate recovery behavior.

Retell live tools use a replay-safe **single consolidated work order per call** policy. Repeated, concurrent and reconnect tool calls return the committed order; an increase in severity updates that order without downgrading an emergency. Include all known issues in the first report: later same-priority requests do not create separate orders or append new issue details. Confirmed emergency callback numbers are persisted on the existing order. The complete spoken transcript remains available to staff. This deliberate restriction avoids duplicate maintenance requests when Retell discards speculative speech; direct Twilio retains per-issue routine orders and reuses an emergency order while confirming its callback. Emergency escalation and callback updates change the row without sending another creation event; an escalation that raises the priority, reclassifies the order or attaches the resident verified later in the call, a repeated escalation that adds the confirmed callback number or caller-stated identity, and a transfer check that finds an emergency again, emit `work_order.updated` with the fields they rewrote. A caller note emits `work_order.note_added`, and linking a pre-confirmation order to the confirmed unit emits `work_order.unit_linked`.

Transfers are Retell cold transfers. Only the configured safe destination is sent; tool-provided destinations are ignored. Both transports use the same emergency policy: only explicitly reported gas, fire, smoke or carbon monoxide gets "Leave the area and call nine one one now." Property emergencies such as an active leak/flood, sewage, no heat/power, sparking with a burning smell or heat and no reported fire or smoke, or a security breach get an emergency order, not life-safety instructions. With no transfer destination, the property-emergency call stays open until the caller states or confirms a callback number; caller ID alone is not confirmation. The number is stored with the order, then the closing promises an office callback right away and says goodbye. Life-safety calls do not delay safety guidance for callback collection.

The Retell greeting and emergency closing are non-interruptible, and the complete closing accompanies the final end-call or transfer action; no adapter asks for a callback and hangs up before the answer. End-call/transfer fields are mutually exclusive. Emergency intent and confirmed callbacks persist across response supersession, audit failure and reconnect. The authoritative final event, not the requested action, proves the call ended. Triage instructions prohibit invented units, locations and affected residents; their prompt regression is not proof that a real model will always comply.

## Safe smoke-call checklist

The unit suite checks every emitted voice/triage tool schema against a conservative subset of Anthropic's strict-mode limits, and callback tests compare canonical signatures with `retell-sdk` 6.2.17. This does not replace a real API schema-acceptance check after changing tools or models. With explicit cost authorization, send the complete voice and triage tool sets to their configured models using automatic tool selection, as the application does. Do not force `tool_choice: tool` or `any` on models that reject those modes. Keep application-side Zod bounds: the six-citation triage limit is enforced locally because strict mode cannot express `maxItems`.

If callbacks return 401 while authenticated call lookup works, that does not prove the signing key is correct. Only the Retell key bearing the webhook badge can authenticate callbacks. A key without the badge produces exactly this pattern: deliveries carry well-formed signatures and fresh timestamps, yet both the official SDK and a manual HMAC reject their exact raw bodies. Set this application's `RETELL_API_KEY` to the badged key; do not move a shared badge and disrupt another application.

For a new 401, check the badged key, raw UTF-8 bytes and millisecond timestamp/five-minute freshness window. SDK-signed whitespace/Unicode bodies are covered through HTTP tests. Compare an exact failed body/signature and receipt time privately with the SDK; never reserialize the body, log credentials or disable verification. Without that evidence, do not assume every later 401 has the same cause.

Node's inherited environment overrides `.env`. When your platform injects `RETELL_API_KEY`, replace that variable securely and restart the process; merely editing the file leaves the injected wrong key in use. Only unset an inherited variable deliberately when using the local file instead.

Before a real call, run `pnpm build && pnpm lint && pnpm typecheck && pnpm test`. Integration tests use per-worker SQLite files in the OS temp directory and fake upstreams through real HTTP/WebSocket paths. These results prove code paths, not live account access, carrier provisioning or tunnel connectivity.

With separate approval and configuration in place:

1. Seed a test organization/property/unit/resident and property documents with synthetic data. Confirm the configured number/agent/property tuple and emergency destination without displaying secrets. Check `/healthz` and `/readyz`; ensure the application and proxy do not log the protected socket URL.
2. The tester calls the designated Retell-managed number. State the synthetic name/unit, report a routine leak, ask a document-backed policy question, interrupt a response and ask for confirmation of the logged order. Avoid testing an emergency transfer against a real emergency/service number.
3. Hang up normally. Inspect the call in Retell Call History and copy only its call ID. Use the read-only command below to compare final provider state with local persistence; it never purchases, routes, deletes, deploys or places a call.
4. Use the authenticated application call-detail endpoint to inspect the exact spoken transcript and document citations. Confirm one work order for the call, completed triage, matching property/org and no unspoken generated text. Check that triage facts trace to the request, explicit supplied context or retrieved documents, that caller reports remain distinct from verified facts, and that unknown details stay unknown. Recommendations may propose investigation, but must not invent affected residents or unit numbers (for example, infer a downstairs 3B from a caller in 4B). Verify the expected downstream webhooks if configured.
5. With explicit authorization, test a property emergency without a transfer destination: verify one emergency order, callback confirmation, no life-safety copy, the complete promised-callback farewell and the persisted number. Separately exercise life-safety pronunciation and a configured synthetic transfer destination, never a real emergency/service number. Repeat interruption/reconnect and test direct Twilio independently before production rollout if `both` is enabled.

```sh
pnpm exec tsx --env-file-if-exists=.env src/retell/check-call.ts --call-id RETELL_PROVIDER_CALL_ID
```

This read-only command takes the provider's `call_…` ID and requires `RETELL_API_KEY` and the database file; it prints IDs, states and counts, never keys, phone numbers or transcript text. Its returned `callId` is the local UUID for `GET /v1/calls/{id}`; its `providerCallId` is not accepted by that HTTP route. A live call is not validated until these checks pass during the actual temporary test session. Remaining live prerequisites are the webhook-badged key, current quick-tunnel hostname and socket secret, exact isolated agent/property/number binding, authorized number provisioning, and a real test call. No long-term deployment is required.

## Optional test-number lifecycle

See [retell-number-lifecycle.md](retell-number-lifecycle.md) for explicit enrollment, dry-run evidence and the strictly-more-than-15-day inactivity guard. No schedule is activated here. Calls and supported messaging must both be covered, and missing coverage blocks release. Unrelated numbers are never enrolled automatically. The operator owns any activation after a designated number is enrolled.

## Official references

Read against the official docs on 2026-11-04: [custom LLM overview](https://docs.retellai.com/integrate-llm/overview), [server setup](https://docs.retellai.com/integrate-llm/setup-websocket-server), [LLM integration](https://docs.retellai.com/integrate-llm/integrate-llm), [function calling](https://docs.retellai.com/integrate-llm/integrate-function-calling), [WebSocket protocol](https://docs.retellai.com/api-references/llm-websocket), [webhook security](https://docs.retellai.com/features/secure-webhook), [lifecycle callbacks](https://docs.retellai.com/features/webhook), [Get Call](https://docs.retellai.com/api-references/get-call), [Create Agent](https://docs.retellai.com/api-references/create-agent), [Update Agent](https://docs.retellai.com/api-references/update-agent), and [managed numbers](https://docs.retellai.com/deploy/purchase-number).
