export type Feature = {
  id: string;
  summary: string;
  reach: string;
  drive: string;
  gotchas: readonly string[];
  capabilities: Readonly<Record<string, string>>;
};

export const FEATURES: readonly Feature[] = [
  {
    id: "operation-telemetry",
    summary: "The operation runner emits a usage event and a span on the same request trace.",
    reach: "Delete a synthetic document through the HTTP API with OTLP export enabled.",
    drive:
      "Receive and decode the exported usage event and operation span on an internal receiver.",
    gotchas: ["This scenario checks one destructive operation, not every risk or export signal."],
    capabilities: {
      "telemetry.operation-otlp": "The outbound event and span retain the declared operation risk.",
    },
  },
  {
    id: "voice-lines",
    summary:
      "Inbound phone calls answered by the voice agent on a Retell-bound number, either the legacy maintenance agent or a configured line built from workflows.",
    reach:
      "A caller dials a number listed in RETELL_BINDINGS. Retell fetches the custom LLM socket at /retell/llm/<secret>/<call_id> and posts call_started, call_ended and call_analyzed to /retell/webhook.",
    drive:
      "verify/retell/caller.ts placeCall: registers the call in the fakes, signs the webhooks with the cell's Retell key, speaks one caller line per response_required frame and waits for content_complete and an idle model before the next.",
    gotchas: [
      "The binding's line field selects a configured line; a binding without it is the legacy maintenance agent.",
      "Spoken hold phrases depend on model latency, so fixtures are recorded in passes until the replayed prefix is stable.",
      "A call's cutOffs name caller lines that first cut the agent's previous turn to its first half, ending mid-sentence with no punctuation, as Retell's transcript does when the caller interrupts.",
    ],
    capabilities: {
      "voice.line.legacy": "A binding without a line answers with the legacy maintenance agent.",
      "voice.line.configured": "A binding with a line answers with the configured workflows.",
      "voice.identify.resident":
        "The agent confirms a resident by stated name and unit and links the call to them.",
      "voice.caller_words.after_selection":
        "What the caller said before a workflow is selected stays in view after it, so the agent does not ask for it again.",
      "voice.caller_identity.at_selection":
        "The agent passes the caller's own name and unit when it selects a workflow, and the server keeps them only when the caller said them, so a neighbour's unit is not recorded as the caller's.",
      "voice.caller_identity.no_invented_unit":
        'A time such as "in at ten thirty" is not taken as the caller\'s unit; the agent asks for the unit instead.',
      "voice.answer.hedge":
        "On a line named in RETELL_ANSWER_HEDGE_LINES, an answering request with no first event after 2.5 s gets one identical second request, and only the first to answer is spoken.",
      "voice.turn.stray_sound":
        "Noise or a bare backchannel that cut the agent off mid-sentence gets the unfinished question again, and unintelligible audio after a finished question gets one neutral re-ask, with no apology either way.",
      "voice.turn.hold_phrase_overlap":
        "A sound, backchannel or unfinished fragment over a server hold phrase gets the reply the agent was about to give, with no apology and no second hold phrase, even when Retell lists the caller turn before the agent turn it interrupted.",
      "voice.end_call.direct_farewell":
        "The farewell in end_call's arguments is spoken as is, with no further model request, and the call ends.",
      "voice.retell.interruption_sensitivity":
        "With RETELL_INTERRUPTION_SENSITIVITY set, each Retell socket sends one update_agent frame with that interruption_sensitivity before any response, and the call log records the value sent.",
      "voice.work_order.stated_only":
        "A repair call's work order holds only what the caller said, and its after-logging note leaves out backchannels and the closing.",
    },
  },
  {
    id: "voice-workflows",
    summary: "The built-in and custom workflows a configured line routes a caller into.",
    reach:
      "A configured line built from the front_desk template, which enables every built-in workflow and one custom office message workflow.",
    drive:
      "One scenario per workflow; each asserts the workflow switch recorded on the call and the rows the workflow writes.",
    gotchas: [
      "Workflow selection is the model's choice, so a caller line must name its need plainly.",
    ],
    capabilities: {
      "voice.availability.loaded_listings":
        "A caller whose first words ask what a two bedroom costs hears the rent from the first answering request after the router, which holds the listings the server loaded when the availability workflow was entered; no listing search runs first, and the answer is short and says fees apply on top.",
      "voice.leads.shared_number":
        "People who share a phone number keep separate leads through the inquiry and tour tools, and the same person calling again updates only their own lead.",
    },
  },
  {
    id: "emergencies",
    summary:
      "Emergency handling on every channel: life-safety kinds get the safety instruction, property emergencies get an emergency work order and either a transfer or a confirmed callback number.",
    reach:
      "Any caller describing gas, fire, smoke, carbon monoxide or a property emergency on any line.",
    drive:
      "Voice scenarios with and without a transfer destination on the binding; the handoff reason, handoff data and work order priority are asserted.",
    gotchas: [
      "Caller ID is never a confirmed callback number; the caller must state or confirm one.",
    ],
    capabilities: {
      "emergency.callback_collection":
        "Without a transfer destination the call stays open until a callback number is confirmed and stored.",
      "emergency.transfer":
        "With a transfer destination on the binding the call is cold-transferred to it after the closing.",
      "emergency.stated_identity":
        "A name and unit said before the emergency reach the emergency order, and the lookup tried after logging links the order to that unit and resident.",
      "emergency.prompt_acknowledgement":
        "A caller who confirms a property emergency hears a real sentence with no hold phrase in that reply, which also logs the emergency; when the model has said nothing yet, the server's sentence claims nothing is logged.",
      "emergency.fire_safety_notice":
        "A caller who describes fire risk on a property emergency hears the server's fire safety sentence once, straight after the emergency sentence, and no 911 advice from the model.",
      "emergency.no_later_promise":
        "A question about something else during an emergency gets the office follow-up line, not a promise to handle it later in the call.",
      "emergency.callback_given":
        "The emergency order records the callback number as the one the caller gave, not as a confirmed number.",
    },
  },
  {
    id: "post-call",
    summary:
      "What happens after a call: finalization from Retell's final record and post-call triage.",
    reach: "call_ended and call_analyzed webhooks, then the triage worker.",
    drive:
      "The caller posts both terminal webhooks; the runner polls the call through the API until triage leaves pending and running.",
    gotchas: ["Finalization reads the transcript from Get Call, not from the socket."],
    capabilities: {
      "post_call.finalize.webhook":
        "A terminal webhook closes the call with Retell's final transcript.",
      "post_call.finalize.reconciliation":
        "A call whose terminal webhooks were lost is closed by the reconciliation loop.",
      "post_call.triage": "Triage runs once per finished call and completes.",
      "post_call.webhook_queue":
        "A finished call creates a durable event and queues it only for active endpoints subscribed to that event.",
      "post_call.webhook_delivery":
        "A signed outbound webhook is received over HTTPS from the running image.",
    },
  },
  {
    id: "notifications",
    summary:
      "Notification email to property contacts: a test send and the delivery record it leaves.",
    reach:
      "POST /v1/notification-contacts/{id}/test and the notification worker in the running image.",
    drive:
      "The fakes SMTP listener receives the message; the runner reads the delivery back through the API.",
    gotchas: [
      "Without SMTP_SECURE, Core requires STARTTLS for any SMTP host other than localhost, ::1 or 127.x, and the fakes host is none of them.",
      "The fakes SMTP listener offers STARTTLS with a certificate the runner generates per run; only a scenario that sends mail mounts it into the cell as NODE_EXTRA_CA_CERTS.",
    ],
    capabilities: {
      "notifications.email_delivery":
        "A test notification is delivered over SMTP from the running image and its delivery reads back as sent.",
    },
  },
  {
    id: "text-channels",
    summary:
      "Conversations by SMS through Telnyx and by the web chat widget, served by the same agent and tools.",
    reach:
      "POST to the Telnyx inbound webhook route, and the web chat routes when WEB_CHAT_ENABLED is set.",
    drive:
      "Signed inbound SMS webhooks to the cell and replies observed at the Telnyx fake; web chat through its public HTTP routes.",
    gotchas: [
      "SMS replies are sent to the Telnyx fake, which journals them instead of delivering them.",
    ],
    capabilities: {
      "sms.conversation":
        "With a pre-provisioned number, a signed inbound text stores one conversation and sends one provider reply even if the inbound event is redelivered.",
      "web_chat.conversation":
        "A web chat visitor gets agent replies and the conversation is stored.",
    },
  },
  {
    id: "lifecycle",
    summary:
      "What a deployment relies on beyond requests: fresh boot, migration from a pinned release, rollback compatibility, and the restore drill.",
    reach: "The built image's entrypoint and its CLI with --entrypoint node.",
    drive:
      "Every scenario boots the image on a fresh volume and records the migration ledger; lifecycle scenarios boot two images on one volume.",
    gotchas: [
      "The upgrade and rollback baseline is rebuilt from pinned release source, not taken from the published registry artifact.",
      "Until UPGRADE_BASELINE in verify/lib/upgrade.ts names an earlier public release, lifecycle-upgrade and lifecycle-rollback are not registered and their capabilities are declared gaps.",
    ],
    capabilities: {
      "lifecycle.boot.fresh": "The image migrates a fresh volume and answers readiness.",
      "lifecycle.config.pms_keys":
        "The image accepts a valid PMS sealing keyring and the shipped CLI rejects malformed lists.",
      "lifecycle.upgrade.from_release":
        "A volume written by a pinned release source rebuild migrates forward and its rows survive.",
      "lifecycle.rollback.previous_release":
        "A pinned release source rebuild boots, reads, and writes on the migrated volume.",
      "lifecycle.restore_drill":
        "The shipped drill checks a populated local replica and refuses unconfigured or unavailable replicas.",
      "lifecycle.s3_restore":
        "The image restores from S3 after volume loss, resumes replication on the configured interval, and refuses to boot from a damaged or inaccessible replica.",
    },
  },
  {
    id: "property-scoped-keys",
    summary:
      "API keys limited to named properties: minted by the local operator or the asserted managed route, then held to those properties on every operation.",
    reach:
      "tangerine apikey create --property-ids, the stdio MCP tool apikey_create, and POST /v1/api-keys on the managed-private listener.",
    drive:
      "The image CLI and a stdio MCP process started with cell.cli; the minted keys then call /v1 and POST /mcp.",
    gotchas: [
      "The managed route needs a service-issued key, minted inside the image with service-key generation and issue, and a write assertion signed with the per-run MANAGED_WRITE_ASSERTION_SECRET.",
      "The managed-private listener binds only a unique-local IPv6 address, so the runner gives the cell a fixed address on an internal IPv6 network.",
      "Bridged report operations reach the fakes HTTPS listener with the per-run bridge credential; the fake checks the signed claims and journals the key's property list.",
    ],
    capabilities: {
      "keys.property-scoped.mint.stdio-mcp":
        "The local stdio MCP tool apikey_create mints a key limited to the named properties and refuses foreign, unknown and empty lists alike.",
      "keys.property-scoped.mint.managed":
        "The asserted managed route mints a key limited to the named properties of the asserted organization.",
      "keys.property-scoped.enforce":
        "A property-scoped key is held to its properties on HTTP and MCP for refused, gate, related-gate and handler operations.",
      "keys.property-scoped.control-plane":
        "A property-scoped key's list reaches the control plane on bridged operations.",
    },
  },
  {
    id: "api-and-mcp",
    summary:
      "Every registry operation through the HTTP API under /v1 and through MCP over HTTP, with one API key.",
    reach: "Bearer key from bootstrap; /v1 routes and POST /mcp with tools/call.",
    drive:
      "Cell.api and Cell.mcp in verify/lib/cell.ts send the public host header the cell expects.",
    gotchas: ["MCP refuses a request whose Host is not the PUBLIC_BASE_URL host."],
    capabilities: {},
  },
  {
    id: "body-limits",
    summary:
      "Every HTTP route that takes a body caps its size and the time to receive it, and documents cap their title and content.",
    reach:
      "POST to /v1, /mcp, /retell/webhook, /widget, /sms and /twilio with a declared, streamed or stalled body; create documents through the HTTP API and MCP.",
    drive:
      "verify/scenarios/http-body-limits.ts speaks HTTP/1.1 over a raw socket so it can declare a length without sending it, stream chunks past the limit or stop mid-body.",
    gotchas: [
      "Over the limit is refused before routing, so /twilio answers 413 even when no Twilio provider is configured and its at-limit request reaches 404.",
      "The stalled case takes the full 10 s receive timeout per transport.",
    ],
    capabilities: {
      "http.body-limit.api":
        "/v1 and /mcp refuse a body over 2 MiB, declared or streamed, with 413 payload_too_large and a closed connection before the key check, and accept one of exactly 2 MiB.",
      "http.body-limit.retell-webhook":
        "/retell/webhook refuses a body over 2 MiB with 413 before the signature check and verifies one of exactly 2 MiB.",
      "http.body-limit.web-chat":
        "Web chat refuses a body over 64 KiB with 413 and opens a session for one of exactly 64 KiB.",
      "http.body-limit.telnyx":
        "The Telnyx SMS webhook refuses a body over 256 KiB with 413 before the signature check and verifies one of exactly 256 KiB.",
      "http.body-limit.twilio": "Twilio routes refuse a body over 256 KiB with 413.",
      "http.body-timeout":
        "A chunked body on /v1 or /mcp not finished within 10 s gets 408 request_timeout and a closed connection.",
      "api.document.maxima":
        "The HTTP API stores a document title of 500 characters and content of 500,000 and refuses one more of either with 422.",
      "mcp.document.maxima":
        "MCP document_create stores a title of 500 characters and content of 500,000 and refuses one more of either with -32602.",
    },
  },
];
