# Tangerine Architecture

Tangerine answers maintenance calls through **direct Twilio ConversationRelay or Retell AI**, using the same configurable maintenance agent, tools, tenant model and post-call triage. The providers own audio, speech recognition, synthesis and telephony; Tangerine processes text and durable business state.

## Scope and boundaries

Supported: inbound voice, spoken transcripts, document-grounded triage, work orders, bearer-authenticated organization APIs and signed outbound integration webhooks. Direct Twilio and Retell can run independently or together. Retell-only operation needs no direct carrier account. Provider selection changes transport, not the maintenance agent.

The application does not implement outbound calling, Retell web-call/simulation transport, vendor dispatch or an operator management UI. The page at `GET /` is informational and, when `SOURCE_URL` is configured, carries the AGPL-3.0 section 13 source offer. Retell recordings stay provider-managed. Optional test-number lifecycle tooling audits explicitly enrolled numbers and refuses release when complete inactivity evidence is unavailable.

Setup belongs in [INSTALL.md](INSTALL.md); [RETELL.md](RETELL.md) is the detailed Retell operator reference. The reference live-test setup is a temporary machine behind a Cloudflare quick tunnel, not an always-on service.

## Provider adapter contract

`src/telephony/types.ts` defines `TelephonyAdapter`:

| Member         | Responsibility                                                                                |
| -------------- | --------------------------------------------------------------------------------------------- |
| `provider`     | Stable identity: `twilio` or `retell`                                                         |
| `capabilities` | Explicit transfer and recording modes, not a claim that every provider has identical behavior |
| `mount(app)`   | Register only that provider's authenticated HTTP and WebSocket routes                         |
| `run(signal)`  | Run provider background work until cancellation; Retell uses it for reconciliation            |
| `drain()`      | Stop and settle active sessions before the shared database connection closes                  |

`createTelephonyAdapters` composes the enabled adapters from `TELEPHONY_PROVIDER`. The composition root mounts them, starts their workers and drains them on shutdown. Disabled routes and credentials are not required. This is a two-provider contract, not a generic plugin framework.

Twilio exposes `twiml-dial` and `application-controlled` recording; Retell exposes `retell-cold-transfer` and `provider-managed` recording. `RECORD_CALLS` affects Twilio only. Retell transfer destinations come from an explicit safe binding, not a tool result or the property's legacy Twilio emergency phone.

## Shared services and persistence

- The composition root builds `Deps` (`src/deps.ts`) and passes each module what it needs. A few process-wide holders stay module-level instead: usage telemetry, configured during startup and read by `recordUsage` across the codebase and by `usageFromEvent` for every webhook event; the Buildium request queues; and the migration journal, version and error-marking caches. `test/unit/module-state.test.ts` lists them and fails on any new one.
- Hono serves the application API and enabled transports on one port. Per-organization API keys are hashed at rest; provider webhooks use separate authentication.
- With the default Anthropic provider, Claude Sonnet 5.5 is the default live voice model and Opus 5.5 handles triage. Both are independently configurable.
- SQLite/Drizzle stores organizations, properties, units, residents, documents/chunks, calls/turns, triages, work orders and outbound webhook deliveries in one file the process owns. Document search uses an FTS5 external-content index over the chunks, not an embedding service.
- Triage and webhook delivery use durable rows and leases without an external queue. Run one replica per SQLite data directory.
- Each call has a unique `(provider, providerCallId)` identity. Retell IDs never occupy `twilioCallSid`; that legacy API field is null for Retell.
- `properties.phoneNumber` remains the operator-only direct-Twilio routing field. Retell has independent agent/number/property bindings, allowing both providers to serve the same property without stealing its number. The API cannot assign either provider's routing.
- Caller ID is attribution, not identity or tenant authorization. The shared `lookup_resident` tool requires the stated name and unit before exposing a resident's requests.

## Direct Twilio lifecycle

```text
Twilio number rings
  -> POST /twilio/voice          signature + operator-bound To number; create call
  <- TwiML Connect/ConversationRelay with signed per-call token
  -> WS /twilio/relay            verify token on setup before loading context
       prompt                   append caller turn; stream model text; execute tools
       interrupt                abort generation; truncate to spoken text
       dtmf                     forward digit input to the shared agent
       end                      send committed handoffData
  -> POST /twilio/voice/action   recover durable emergency; Say/Dial/Hangup or resume callback collection
  -> POST /twilio/voice/status   close terminal call; enqueue completion and triage
```

The relay maintains an agent/history per socket and splits text into sentences for TTS. Reconnect loads persisted turns; a ready durable emergency immediately returns its handoff, while an unfinished property callback stays open. The six-hour stale-call reaper is **Twilio-only** and closes calls whose terminal status callback never arrived.

## Retell lifecycle

```text
Retell-managed inbound number reaches isolated custom-LLM agent
  -> WS /retell/llm/:secret/:callId
       constant-time secret check; exclusive database lease
       authenticated Get Call -> exact agent + called number + property binding
       create/reuse provider-scoped call; send config and protected initial greeting
       response_required / reminder_required -> shared agent and tools
       update_only -> persist authoritative spoken transcript
  -> POST /retell/webhook (call_started / call_ended / call_analyzed)
       verify raw-body signature; use payload only as lookup ID
       authenticated Get Call -> verified final transcript and terminal state
       stop/drain socket; acquire finalization lease; close transactionally
  -> triage worker -> triage + reuse/create work order -> integration webhooks
```

`src/retell/service.ts` rejects non-phone/outbound calls and verifies the agent and called number against `RETELL_BINDINGS`. Socket metadata, dynamic variables and webhook-supplied transcript/tenant fields cannot override the authenticated lookup. A number belongs to one configured property; protected/duplicate/unsafe transfer bindings are refused.

The socket secret is independent from the Retell API key. Retell callbacks authenticate HMAC-SHA256 over the exact raw UTF-8 body plus timestamp, using the webhook-badged API key and a five-minute freshness window. Parsing JSON happens only after verification. REST lookup success alone does not prove the key can verify webhooks.

### Response supersession and spoken history

Each response starts a fresh shared agent from Retell's full spoken transcript plus trusted local tool audit rows, not the prior generated-but-unspoken draft. Duplicate/stale response IDs are ignored. A newer response ID aborts the old generation, but already-committed tool effects remain durable. Only one generation/tool sequence runs at a time; at most the latest pending response is queued. Reminders do not append another caller utterance.

Transcript synchronization replaces spoken turns while retaining local tool audit records. Speech/actions from aborted responses are suppressed. This avoids treating speculative output discarded by Retell as something the caller heard. Emergency intent and confirmed callbacks are stored with their order, so recovery does not depend on a missing audit row or another successful model decision.

A lease row claimed in SQLite prevents simultaneous sockets across replicas. A reconnect while the old socket drains is refused retryably. Four seconds without an incoming frame terminates a blackholed socket; the lease is released only after in-flight work settles. API lookup, model responses, database waits, frame sizes and session capacity are bounded (five-second API timeout, 30-second response timeout, four admitted Retell sessions per replica).

### Terminal callbacks and reconciliation

Either `call_ended` or `call_analyzed` can finalize a call; duplicates and reversed order are safe. Terminal state, verified spoken transcript, completion deliveries and pending triage state commit transactionally. Later callbacks cannot rewrite a closed call's transcript or restart completed triage. A requested end/transfer is not proof of call termination.

The adapter's reconciliation loop runs every minute and checks up to 20 known in-progress Retell calls whose state is at least a minute old, skipping local active sockets. It re-fetches authenticated provider state and uses the same finalization/lease path as callbacks. It cannot discover a call that never reached this application, and it does not run while the temporary backend is down.

Connected terminal calls require an end timestamp and authoritative final transcript; missing/removed transcripts defer closure for operator recovery rather than inventing speech. `not_connected` calls can close without a transcript. Retell calls are never age-closed by the Twilio reaper.

## Shared voice tools and emergency policy

Tools include `search_documents`, `lookup_resident`, `get_open_work_orders`, `add_work_order_note`, `create_work_order`, `escalate_emergency`, `reject_caller_recognition` and `end_call`. Configured workflows also use `select_workflow` and `save_custom_message`. Every model input is parsed with Zod. Strict model schemas use the API-supported subset; stronger local limits remain enforced. Prompts are stable per property for caching; per-call facts belong in the conversation.

Retell uses one consolidated live-agent work order per call, with transactional locking for replay/concurrency. Severity can increase but never downgrade. Later same-priority issue details stay in the spoken transcript, rather than creating/appending orders. Twilio keeps routine per-issue behavior, while emergency callback retries reuse the emergency order. Callback updates are persisted in the order without emitting another creation event. A caller note on an open order emits `work_order.note_added`, and an order filed before the caller was confirmed emits `work_order.unit_linked` when `lookup_resident` links it to the unit. Priority escalation and callback-number updates emit no event.

Follow-up calls about a request already on file use `add_work_order_note`. It appends a dated caller note to the confirmed caller's own open order and records a `work_order_notes` row linking the order to the call. While the confirmed unit has open orders from earlier calls, the first `create_work_order` of a call is refused with that list, unless the model has already seen it through `get_open_work_orders`, a note or a persisted tool turn. A distinct problem goes through on the second call. Tool results state exactly what happened ("Not created", "Nothing was added", "No new work order was created"), so the agent has no successful result to misreport.

The shared agent speaks digits as words. A streaming normalizer turns phone numbers, times, amounts, unit labels and other numbers into words before text reaches either transport, and history records the spoken form. If the model opens a reply with a holding line of its own, such as "Let me check on that." or "One moment.", the agent drops that sentence before it reaches either transport, so the caller never hears it.

On a normal turn the caller hears nothing between the end of their turn and the first word of the answer. There is no acknowledgement when a workflow is selected or a tool starts, and no filler. The only hold phrases are a safety net for a stalled model provider, timed by `FIRST_HOLD_PHRASE_MS` and `SECOND_HOLD_PHRASE_MS` in `src/agent/speech.ts`. If no answer text has gone out 5 seconds after the caller's turn reached the server, both transports say "One moment." If there is still no answer text 5 seconds after that phrase was sent, they say "Still working on that." once, so a response has at most two hold phrases and never the same one twice. No hold phrase is said once answer text has started, and on Retell none once the caller's live transcript shows they have started talking again. On Retell, no hold phrase is said for a reminder after the caller went quiet, or in the emergency workflow, where the safety instruction comes first. On both transports, a response whose first tool call is `escalate_emergency` or `end_call` gets no hold phrase once the model starts writing it, so a hold phrase cannot push back the safety instruction or the farewell; a transfer keeps them, because its wait includes the emergency check and the destination reads. On Retell, once the streamed `escalate_emergency` input names a property emergency, a caller who has heard no answer text yet in that response hears "I'm treating this as an emergency." It is not a hold phrase and claims nothing is logged. A hold phrase said earlier in the response never holds it back. It is said at most once per response, and not when an emergency was already logged in the call, after answer text has started, or for a life-safety kind, whose safety instruction stays first. When the caller's own words in the call describe fire risk, the server says "If you see flames or smoke, leave and call 911." straight after it, at most once per call. Fire risk is read only from the caller's turns, never the agent's: sparks, a burning or smoky smell, smoke, flames, fire, scorching or melting, anything electrical such as an outlet, wire, breaker or panel, or an appliance, cord or switch that is hot or heating up. In doubt it is said, because it is conditional. Each property can turn it off or replace its wording with `fireSafetyNoticeEnabled` and `fireSafetyNoticeText`. Both sentences become the start of the agent's reply in the model's history, so the model does not repeat them. Both hold phrases are listed in `SERVER_ACKNOWLEDGEMENTS`, which department-offer recognition and message capture strip ahead of the model's words, so an offer spoken after a hold phrase is still recognized. The 5-second wait replaces an earlier rule that kept every wait under about 3 seconds with acknowledgements and fillers: callers then heard a hold phrase on almost every turn, and silence was preferred.

`src/agent/emergency.ts` owns disposition/copy for both transports. Only explicitly reported gas, fire, smoke or carbon monoxide invokes “leave the area and call nine one one.” Other property emergencies receive an emergency-priority order and, without a transfer destination, require a stated/confirmed callback before the office-callback promise and goodbye. Caller ID alone is insufficient. Life-safety guidance does not wait for callback collection. The order records the number as the one the caller gave, since the agent does not read it back. While a callback number is pending, a caller who asks about something else hears that the office will follow up on other questions; the agent does not offer to come back to it.

Emergency intent and the work order commit together. Non-emergency handoffs cannot overwrite it. Retell sends the complete emergency closing with a non-interruptible final action; Twilio speaks it through TwiML before dialing/hanging up. Pending property callbacks never ask a question and immediately hang up. Normal resolved/callback endings remain distinct from emergencies.

## Triage and outbound integration

After closure, the triage worker reads transcript and tenant context, searches documents and calls `submit_triage`. It validates citations against retrieved chunk IDs and verbatim quotes; a responsibility ruling without valid citations becomes unclear. Grounding instructions prohibit invented units, building layouts or reported damage, but prompt tests are not a guarantee of model adherence. The same runner serves `POST /v1/triage`; call triages are returned in `GET /v1/calls/{id}`.

Triage attaches to an existing live-agent order instead of creating a duplicate, raising priority when needed. A call that only added a note enriches the noted order instead, and keeps that order's original triage link when it has one. Such a call's triage is recorded as informational unless the model rates it urgent or emergency, which can raise the noted order's priority. Enrichment never lowers priority, never changes category, and skips an order that was closed in the meantime; if that closed-order call is rated urgent or emergency, triage files a new order instead, because the call reports something the closed request no longer covers. Triage `responsibility` means who pays according to the documents: "landlord repairs, billed to the tenant" is `tenant`, and `requiresVendor` still says whether a visit is needed.

A callback requested at the end of a follow-up call that has no order of its own is recorded as a note on the request that call noted, instead of a new "Callback requested" order. A callback from a caller `lookup_resident` never confirmed, or one the agent marks as a question rather than a repair, stays on the call (`handoffReason` and `handoffData`) and files no order; post-call triage still decides whether the call needs one. On Retell, a question callback on a call that already has its own order links that order, without creating one (direct Twilio links no order for any callback on a call with its own order); an unconfirmed caller's callback does not, so its `handoffData` has no `workOrderId`. The `call.completed` webhook carries `handoffReason` but not the callback summary, which is read from the call API. Direct Twilio rebuilds the agent with an unconfirmed caller after a relay reconnect, so a callback after a reconnect files no order and is left to triage. `create_work_order` refuses `informational` priority, because a question that needs no visit is not a work order.

`lookup_resident` also links this call's unlinked orders to the confirmed unit and resident, so an emergency order logged before confirmation still carries its unit. `escalate_emergency` records any name and unit the caller said. A workflow switch cuts the model's history, so when the model leaves them null the server takes them from the call's earlier stated lookup or, failing that, from the caller's own earlier words ("this is Robert", "unit one zero one"), still marked unverified. A name after "it's", "I'm" or "I am" counts only when the same turn states a unit, and days, months, holidays and nationalities are not read as names after those words. After "this is" days and holidays are not read as names, and after "my name is" or "name's" only common non-name words such as "Sorry" or "Yes" are refused. For a property emergency on an unconfirmed caller it then runs the resident lookup itself, after the order is committed, and waits at most one second; it does so only when that lookup would link this call's orders rather than switch the call's subject. A match links the order and rewrites its identity line to say it was verified from the stated name and unit, and a miss or a slow lookup leaves the order as logged. Life-safety emergencies skip this lookup so nothing delays their closing. The triage worker lease expires after 15 minutes; errors retry with backoff, up to five attempts. Calls with no caller speech are skipped.

Outbound integration events are listed in the [API reference](API.md#webhooks); an endpoint receives only the events it subscribes to. They use `X-Tangerine-Signature` over timestamp/body, not either provider's inbound signature format. Deliveries are at-least-once, use up to eight attempts including the initial attempt, and expose their state through the API. Consumers deduplicate by delivery ID.

## Failure modes

| Failure                                      | Behavior and recovery                                                                                                                                                                                                                           |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Retell webhook 401                           | Reject before JSON parsing. A wrong signing key was confirmed during live testing; use the webhook-badged key. Also check exact bytes and timestamp freshness privately. Never disable verification or move another app's badge casually.       |
| Twilio webhook 403                           | Reject invalid signature; check auth token and exact public origin/path.                                                                                                                                                                        |
| Invalid Retell socket secret/binding         | Secret fails before upgrade; authenticated call/agent/number/property mismatch is refused. Metadata cannot grant access.                                                                                                                        |
| Socket drop/reconnect                        | Retell preserves the active call and releases ownership after drain; reconnect uses spoken history. Twilio recovers persisted state. Terminal callbacks/reconciliation, not socket closure alone, finish Retell calls.                          |
| Model unavailable or timed out               | Retell returns a bounded fallback without fabricating work; committed emergency disposition is recovered on the failure path or next response. Twilio ends the failed relay with an apology, and its action route recovers durable emergencies. |
| Emergency interrupted after order commit     | Recover the saved tier/callback without duplicate orders; retain life-safety severity and use the approved closing when ready.                                                                                                                  |
| Retell terminal event lacks final transcript | Return retryable failure/defer reconciliation; do not synthesize a transcript. Review provider retention.                                                                                                                                       |
| Callback lost or backend asleep              | Reconciliation repairs known Retell rows when the backend returns; Twilio's age reaper is separate. Temporary hosting is not reliable unattended production hosting.                                                                            |
| Published agent points at old tunnel         | Create a new isolated draft version, update URLs, publish and rebind only the approved number. Published versions cannot be patched.                                                                                                            |
| Tool/database or triage failure              | Persisted work is not inferred from speech; tool errors reach the model, triage retries, and outbound webhook failures remain visible. No vendor dispatch is implemented.                                                                       |
| Unknown direct-Twilio To number              | Reject with 404 TwiML and hang up.                                                                                                                                                                                                              |

## Other hardening and operations

API authorization remains organization-scoped. Outbound webhook destinations reject private/reserved networks and are resolved again on every delivery. Migrations use a SQLite immediate transaction so concurrent boots cannot race. Transcript writes serialize by call.

Shutdown aborts workers, stops HTTP/WebSocket admission, drains provider sessions and waits for in-flight writes before closing the database connection; the process has a ten-second forced-exit bound. Logs use local/provider IDs and redact Retell socket paths. Reverse proxies must also redact the full secret-bearing URL.

Unit tests exercise fake transports/models and strict schemas; integration tests use per-worker SQLite files and real HTTP/WebSocket paths with fake upstreams. SDK conformance tests verify canonical Retell signatures. None proves live account setup, audible speech or hallucination-free output; separately authorized live/schema checks are required. See [installation](INSTALL.md) for startup and troubleshooting and [configuration](CONFIGURATION.md) for environment variables.
