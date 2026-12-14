# Install

## Local smoke test without provider credentials

With Node >=24.22.0 <24.23.0 and pnpm >=10 installed, run this from the repository root. It starts an isolated local instance with placeholder credentials and a temporary SQLite database; it does not place calls or exercise a real model or provider. Do not use these values for a real deployment.

```sh
pnpm install
SMOKE_DIR=$(mktemp -d)
env -i PATH="$PATH" HOME="$HOME" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 PUBLIC_BASE_URL=http://localhost:3000 \
  TANGERINE_DB_PATH="$SMOKE_DIR/tangerine.db" ANTHROPIC_API_KEY=placeholder \
  TELEPHONY_PROVIDER=twilio TWILIO_ACCOUNT_SID=AC00000000000000000000000000000000 TWILIO_AUTH_TOKEN=placeholder \
  pnpm exec tsx src/index.ts
```

In another terminal, run `curl -fsS http://localhost:3000/readyz` to check database readiness. Stop the server with Ctrl-C, then run `rm -rf "$SMOKE_DIR"` in the original shell to remove only the directory created for this test. The empty environment prevents inherited provider credentials from being used.

## Choose a provider

Set `TELEPHONY_PROVIDER=twilio` (default), `retell`, or `both`. Disabled adapters do not mount routes or require their credentials. With `both`, use separate provider numbers; both can serve the same property.

| Capability              | Direct Twilio                                                                  | Retell AI                                                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Account and number      | Your Twilio account, number and ConversationRelay access                       | Retell-managed Twilio or Telnyx number; no direct carrier account needed                                                                                     |
| Conversation            | Shared Claude agent and tools; Twilio handles audio/STT/TTS                    | Same agent and tools over Retell's custom-LLM WebSocket; Retell handles audio/STT/TTS                                                                        |
| Inbound routing         | Operator sets the property's `phoneNumber` through the CLI                     | Operator sets `RETELL_BINDINGS` with agent ID, number and property UUID; does not use `phoneNumber`                                                          |
| Transfer                | TwiML `Dial` to the property's emergency contact                               | Cold transfer only to an explicitly configured safe `emergencyTransferNumber`; never a model-selected number                                                 |
| Recording               | `RECORD_CALLS` enables application-controlled recording; default off           | Provider-managed recording/retention; not downloaded or exposed in application recording fields                                                              |
| Live work orders        | Routine orders per issue; emergency callback retries reuse the emergency order | One consolidated order per call; severity can increase, but later same-priority issue details stay in the transcript rather than being appended to the order |
| Interruptions and input | ConversationRelay interruption/reconnect and DTMF                              | Response supersession, authoritative transcript and reconnect; no DTMF action integration                                                                    |
| Supported call types    | Inbound voice                                                                  | Inbound Retell-managed phone calls only; not web calls, simulations or outbound calls through this adapter                                                   |

Both paths log emergencies immediately. Only gas, fire, smoke and carbon monoxide receive “leave the area and call nine one one.” Without a transfer destination, a property emergency stays open for callback confirmation, then says the office will call back right away and gives a complete goodbye. Confirmed callback numbers update the existing order; updates do not emit another `work_order.created` event. Post-call triage reuses an existing live-agent order.

## Prerequisites

- Docker (Compose v2)
- Node >=24.22.0 <24.23.0 and pnpm >=10 (`corepack enable`; the project pins pnpm 10.33.0)
- For Twilio: a direct Twilio account/number with ConversationRelay access. For Retell: a Retell account, its **webhook-badged API key**, permission to create an isolated custom-LLM agent, and approval for a dedicated managed number and usage charges.
- An Anthropic API key
- For direct Twilio development: ngrok or a public HTTPS tunnel. For Retell test sessions: a machine with Docker and `cloudflared` installed, using a temporary Cloudflare quick tunnel. No always-on deployment is required.

Why one Node minor: Tangerine keeps all its data through Node's built-in `node:sqlite`, a release-candidate module whose API can change between Node minors. `engines` in `package.json` and the Docker image therefore pin the 24.22 line (the image runs 24.22.2), and `test/unit/node-sqlite-api.test.ts` checks the calls the database layer relies on. Other Node versions make pnpm print an "Unsupported engine" warning; install a 24.22 release (for example `nvm install 24.22`) or use Docker to avoid it.

## Quick start: direct Twilio

Use `TELEPHONY_PROVIDER=twilio` in `.env` and uncomment `TANGERINE_DB_PATH=./tangerine.db` so every command uses the same local database. Replace angle-bracket placeholders below with the IDs returned by the preceding commands. For Retell, use the parallel quick start below; do not configure a direct carrier account.

```sh
cp .env.example .env            # fill in ANTHROPIC_API_KEY, TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN
pnpm install
pnpm db:migrate                 # creates the database file
pnpm cli org create --name "Acme Property Management"
# {"orgId":"<uuid>","apiKey":"tg_live_..."}   the key is shown once; store it
pnpm cli property create --org <orgId> --name "Maple Court" --address "100 Maple St" \
  --phone +15551234567 --emergency-phone +15559876543 --timezone America/New_York
pnpm dev
```

The local scripts (`pnpm dev`, `pnpm start`, `pnpm cli`, `pnpm db:migrate`) read `.env` from the project root (`--env-file-if-exists`), so nothing has to be exported by hand. The container gets the same file through the compose `env_file` instead.

There is no database server to start. The core owns one SQLite file at `TANGERINE_DB_PATH`; the image points it at `/data/tangerine.db`, so a checkout uncomments the line in `.env.example` and points it at a local path.

Node's inherited environment takes precedence over `.env`. Where a platform injects variables (a cloud development machine, a CI runner), update the injected variable securely and restart the process; editing `.env` alone will not replace it. Deliberately unset an inherited variable only when you intend the local file to supply it. Never print a secret to check which value won.

`--phone` is the Twilio number, in E.164. Inbound calls are routed to the property whose `phoneNumber` matches the dialed number. Numbers are bound to properties only by the operator, through the CLI (`property create --phone`, `property set-phone`); the API returns `phoneNumber` but never sets it, so one organization cannot claim another's line.

## Exposing the local server to Twilio

Twilio must reach the server over public HTTPS.

```sh
ngrok http 3000
```

Set `PUBLIC_BASE_URL` in `.env` to the ngrok origin (`https://abcd1234.ngrok.app`, no trailing slash) and restart `pnpm dev`. The relay WebSocket URL and the Twilio signature check are both derived from this value, so a stale value produces 403s on every Twilio webhook.

## Twilio console configuration

Phone Numbers, Manage, Active numbers, pick the number, Voice configuration:

| Setting             | Value                                             |
| ------------------- | ------------------------------------------------- |
| A call comes in     | Webhook, `https://<host>/twilio/voice`, HTTP POST |
| Call status changes | `https://<host>/twilio/voice/status`, HTTP POST   |

`<host>` is the host part of `PUBLIC_BASE_URL`. Twilio signs every request against the exact URL it called; Tangerine validates the signature against `PUBLIC_BASE_URL` plus the request path, not against the `Host` header, so a proxy that rewrites the scheme or host does not break validation as long as `PUBLIC_BASE_URL` is what Twilio dials. Set `TWILIO_VALIDATE_SIGNATURES=false` only for local tests that post unsigned requests.

## Quick start: Retell AI

This is the short, operator-run path for a temporary test session. [docs/RETELL.md](RETELL.md) has the detailed dashboard/API reference, safety constraints and recovery procedures. Do not reuse another application's number or agent. A new purchase, routing change or real call requires its own authorization; verify current number ownership rather than assuming a saved test number is still reserved.

### 1. Prepare a property on the test machine

Copy `.env.example` only for a new setup; do not overwrite existing secrets. Uncomment `TANGERINE_DB_PATH=./tangerine.db` and set `ANTHROPIC_API_KEY` securely. The CLI and migrations need nothing but the database file, so they can run before Retell bindings exist.

```sh
cp .env.example .env
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm cli org create --name "Acme Test"
pnpm cli property create --org <orgId> --name "Maple Court Test" --address "100 Maple St" --timezone America/New_York
```

Save the returned organization API key securely and the `propertyId`. Omit `--phone`: it is exclusively the direct-Twilio binding, not a place for a Retell number. Use synthetic resident/unit data for the smoke test.

### 2. Start the temporary tunnel and create the isolated agent

```sh
cloudflared tunnel --url http://127.0.0.1:3000
```

Keep this process running. Its new HTTPS origin becomes `PUBLIC_BASE_URL`; the app will start in step 3. Generate an independent random URL-safe socket secret (32–128 characters, preferably at least 32 random bytes encoded as base64url). Keep the full socket URL out of logs, screenshots and chat.

In Retell, create a distinctly named **Custom LLM** agent with an available voice. Set its custom-LLM URL to `wss://<tunnel-host>/retell/llm/<socket-secret>` (Retell appends the call ID), and its webhook URL to `https://<tunnel-host>/retell/webhook`. Enable `call_started`, `call_ended` and `call_analyzed` with a ten-second webhook timeout. Use `data_storage_setting: "everything"` and approved retention so final transcripts remain available for reconciliation. Record the agent ID.

After purchase approval, use Retell **Phone Numbers → Add number → Buy new number** for a dedicated Retell-managed number; leave outbound routing unset. Record its E.164 number and do not enable inbound routing until the app and test data below are ready. Retell manages the carrier; no Twilio SID or Telnyx key is needed.

### 3. Bind the number to the property and start Tangerine

Edit these values in `.env`; every `REPLACE` value and example number is a placeholder. This example uses the default Anthropic model provider; see [provider configuration](CONFIGURATION.md) for OpenAI or OpenRouter. `RETELL_API_KEY` must be the key with the **webhook badge**, not merely a key that succeeds on REST lookup. Supply it securely rather than copying it into a command or URL.

If your environment already injects `RETELL_API_KEY`, replace that variable securely with the badged key and restart. An exported/injected wrong key overrides the corrected value in `.env`.

```dotenv
TELEPHONY_PROVIDER=retell
PUBLIC_BASE_URL=https://REPLACE.trycloudflare.com
ANTHROPIC_API_KEY=REPLACE_SECURELY
RETELL_API_KEY=REPLACE_WITH_WEBHOOK_BADGED_KEY
RETELL_WEBSOCKET_SECRET=REPLACE_WITH_RANDOM_URL_SAFE_SECRET
RETELL_BINDINGS=[{"agentId":"agent_REPLACE","phoneNumber":"+15550002000","propertyId":"REPLACE_PROPERTY_UUID"}]
VOICE_MODEL=claude-sonnet-5-5
TRIAGE_MODEL=claude-opus-5-5
```

To use OpenRouter instead, set `TANGERINE_LLM_PROVIDER=openrouter` and `OPENROUTER_API_KEY` in place of `ANTHROPIC_API_KEY`, and set the two models to `anthropic/claude-sonnet-5.5` and `anthropic/claude-opus-5.5` or leave them out. These Anthropic models are served by Anthropic through OpenRouter, with the same requests as above; see [OpenRouter](CONFIGURATION.md#openrouter).

Leave the direct Twilio variables empty. If the Retell account also serves another application, set `RETELL_PROTECTED_NUMBERS` to that application's numbers so no binding or transfer can use them. Bind only the exact approved agent/number/property tuple. To test transfer, add `emergencyTransferNumber` to that binding only after approving a safe test destination; never use a real emergency number, the inbound number or another application's number.

```sh
pnpm build
pnpm start
```

In a separate shell, check `/healthz` and `/readyz` locally and through the current public origin. Authenticate with the organization API key from step 1, then seed a unit and resident; substitute the first response's `id` for `<unitId>`.

```sh
export TANGERINE_URL=http://localhost:3000
export TANGERINE_KEY=REPLACE_WITH_ORGANIZATION_API_KEY
curl -sS -X POST "$TANGERINE_URL/v1/properties/<propertyId>/units" \
  -H "Authorization: Bearer $TANGERINE_KEY" -H "Content-Type: application/json" \
  -d '{"label":"4B"}'
curl -sS -X POST "$TANGERINE_URL/v1/residents" \
  -H "Authorization: Bearer $TANGERINE_KEY" -H "Content-Type: application/json" \
  -d '{"name":"Test Resident","unitId":"<unitId>"}'
```

Seed the maintenance policy using the document example in [HTTP API](API.md#http-api), with this `propertyId`. Publish only the isolated Retell agent's draft and assign the dedicated number's inbound agent to that published version. If using the API, use `publish-agent-version` and weighted `inbound_agents`, not the deprecated singular field; exact requests are in [the deep reference](RETELL.md#retell-dashboard--api-setup).

### 4. Make and verify the authorized smoke call

Keep the machine awake through the call **and post-call triage**. On a cloud development machine that sleeps when idle, keep the host awake for the session; a detached app or tunnel process alone does not keep it awake.

The tester calls the approved number, gives the synthetic name/unit, reports a routine issue, asks a policy question and tests interruption. With separate approval, test a property emergency's callback confirmation and full farewell. Retell's web-call panel is not a substitute: this adapter deliberately accepts inbound bound phone calls only.

After hanging up, get the provider call ID (`call_…`) from Retell Call History and run:

```sh
pnpm exec tsx --env-file-if-exists=.env src/retell/check-call.ts --call-id <providerCallId>
```

The checker returns both `providerCallId` and `callId`. Use its `callId` **local UUID**, not Retell's `call_…` ID, for `GET /v1/calls/<callId>`. Expect the actual spoken transcript, completed triage with grounded citations, the right tenant/unit and one work order with any confirmed callback. Check real latency and playback; a schema test cannot prove those. Then stop the app and tunnel. Every new session needs a new tunnel origin and updated isolated-agent URLs; there is no always-on backend.

## Telephony troubleshooting

| Symptom                                            | Check and recovery                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Retell webhook 401 although Get Call works         | Use the **webhook-badged key** in `RETELL_API_KEY`. A key without the badge fails this way: the SDK also rejects the exact captured bodies with the configured key. Other 401s can come from modified raw bytes or timestamps outside the five-minute window; compare privately rather than disabling validation. Replace this app's configured key rather than moving a shared webhook badge and risking another app. |
| Updating an agent fails after publishing           | Published versions are immutable. Create a new draft with `POST /create-agent-version/{agent_id}`, update it, publish it, then rebind only the designated number to the new version.                                                                                                                                                                                                                                   |
| A previously working tunnel/agent stops connecting | Quick-tunnel URLs change every session. Update `PUBLIC_BASE_URL` and both isolated-agent URLs, restart the app and publish/rebind the new agent version. Keep the machine awake through triage; do not call while the session is down.                                                                                                                                                                                 |
| Retell socket rejects a call                       | Verify the independent socket secret and authenticated agent/number/property binding. Web/outbound calls and another application's numbers are intentionally rejected. Caller metadata cannot authorize a property.                                                                                                                                                                                                    |
| Call remains in progress after hangup              | Retell reconciliation re-fetches known pending calls every minute while the app is running; it is not instantaneous. Missing final transcripts fail closed. Check the badged key, retention and current backend before retrying.                                                                                                                                                                                       |
| Every voice turn or triage gets an Anthropic 400   | Use the current strict schemas: typed nullable enum branches, no unsupported API `maxItems`, and local Zod bounds. Run the schema regressions; a separately authorized real-API schema check is still required after changing tools/models. Do not force unsupported `tool_choice` modes.                                                                                                                              |
| Twilio webhook 403                                 | Match `PUBLIC_BASE_URL` to the exact public origin Twilio calls and check its auth token. Do not disable signature enforcement to fix a tunnel mismatch.                                                                                                                                                                                                                                                               |

## Running everything in Docker

Compose reads its settings from `.env`, which a fresh checkout does not have, so create it first:

```sh
cp .env.example .env
```

The app refuses to start without credentials for the providers it uses. With the defaults (`TELEPHONY_PROVIDER=twilio` and Anthropic models), set `ANTHROPIC_API_KEY`, `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` in `.env`, and `PUBLIC_BASE_URL` to the public HTTPS origin Twilio will call. To see the container run without real accounts, use the placeholder values from the [local smoke test](#local-smoke-test-without-provider-credentials): `ANTHROPIC_API_KEY=placeholder`, `TWILIO_ACCOUNT_SID=AC00000000000000000000000000000000` and `TWILIO_AUTH_TOKEN=placeholder`. The `PUBLIC_BASE_URL` in `.env.example` is enough for that. Do not use these values for a real deployment. For Retell, set the variables in [Quick start: Retell AI](#quick-start-retell-ai) instead.

```sh
docker compose up --build
```

Builds the image, starts the app on port 3000 and applies migrations at boot. After a few seconds `docker compose ps` shows the app as `healthy`, and `curl -fsS http://localhost:3000/readyz` answers `{"status":"ok"}`. `.env` is read by the app service; `TANGERINE_DB_PATH` is set to `/data/tangerine.db` inside the container on the `tangerine-data` volume, so the database survives a rebuild. There is no database service: nothing else has to be running, and the CLI works on the same file as the app.

Traces, metrics and a starter Grafana dashboard on the same machine: [docs/observability/README.md](observability/README.md) adds a collector, Jaeger, Prometheus and Grafana as a compose override.

The CLI inside the container. `node dist/cli.js` is the image's `tangerine` command, so any `tangerine <words>` in the other guides is `docker compose exec app node dist/cli.js <words>` here:

```sh
docker compose exec app node dist/cli.js bootstrap --name "Acme Property Management" --output-file /data/bootstrap.json
docker compose exec app node dist/cli.js org create --name "Acme Property Management"
docker compose exec app node dist/cli.js apikey create --org <orgId> --name integrations
docker compose exec app node dist/cli.js apikey create --org <orgId> --name front-desk --scopes read,write --property-ids <propertyId>
docker compose exec app node dist/cli.js apikey revoke --id <apiKeyId>
docker compose exec app node dist/cli.js property create --org <orgId> --name "Maple Court" --address "100 Maple St" --phone +15551234567
docker compose exec app node dist/cli.js property set-phone --org <orgId> --property <propertyId> --phone +15551234567
docker compose exec app node dist/cli.js migrate
```
