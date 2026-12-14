# Channels

## Web chat widget

Set `WEB_CHAT_ENABLED=true` to mount the widget routes. Create a publishable key for a property with
the organization API key; the plaintext key is returned once and only its hash is stored:

```bash
curl -X POST http://localhost:3000/v1/widget-keys \
  -H "Authorization: Bearer $TANGERINE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"propertyId":"<uuid>","allowedOrigins":["https://www.example.com"],"branding":{"title":"Maple Court maintenance"}}'
```

Embed the script with the returned `tg_pub_...` key:

```html
<script src="https://api.example.com/widget/v1/widget.js" data-key="tg_pub_..."></script>
```

The default look is Tangerine's: cream paper, the tangerine-peel accent, the green leaf focus colour,
a Georgia title, and the Tangerine mark in the launcher and header. The palette is defined as custom
properties inside the widget's closed shadow root, and the embed chooses values through key branding
or script attributes.

Branding lives on the key and is set through `branding` when the key is created or with `PATCH
/v1/widget-keys/{id}`:

| Field          | Effect                                                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `color`        | Six-digit hex for the launcher, send button, user messages and brand wordmark. The widget picks dark brown or white text for contrast. |
| `accentColor`  | Six-digit hex for launcher and send focus rings and the eyebrow above the title.                                                       |
| `logoUrl`      | An `https://` image that replaces the Tangerine mark in the header and launcher. If it fails to load the mark returns.                 |
| `position`     | `bottom-right` (default) or `bottom-left`.                                                                                             |
| `launcherText` | Launcher label, up to 40 characters. An empty string leaves the icon-only launcher.                                                    |
| `fontSize`     | `default` or `large`.                                                                                                                  |
| `darkMode`     | `auto` (default, follows the visitor), `light`, or `dark`.                                                                             |
| `legalLinks`   | `{ "privacy": "...", "terms": "..." }` adds links to the footer. Both must be `https://`.                                              |
| `storage`      | `memory` (default) or `session`, as above.                                                                                             |

A single embed can override the visual fields without a PATCH by setting `data-color`,
`data-accent-color`, `data-logo`, `data-position`, `data-launcher-text`, `data-font-size` and
`data-theme` on the script tag. Key branding wins where both set it. A custom logo needs its origin in
the page's `img-src` CSP.

The widget creates a session, streams replies over WebSocket, and falls back to a fetch-based SSE
reader. The session token stays in memory by default; set `branding.storage` to `session` on the key
to keep it in `sessionStorage` across reloads. The public routes are `GET /widget/v1/config`,
`POST /widget/v1/sessions`, `POST /widget/v1/sessions/{id}/messages`,
`GET /widget/v1/sessions/{id}/events`, `GET /widget/v1/sessions/{id}/ws`,
`GET /widget/v1/sessions/{id}/transcript` and `POST /widget/v1/sessions/{id}/close`. The admin routes
are `POST/GET /v1/widget-keys` and `PATCH/DELETE /v1/widget-keys/{id}`.

The embedder's Content Security Policy must allow the widget origin in `script-src` and the API
origin in `connect-src`, including `wss://` for the WebSocket. Restrictive style policies must also allow the widget's injected style and inline style changes. The widget uses a closed shadow root,
`textContent` for every message, and no inline scripts or `eval`. `GET /widget/v1/demo?key=...`
serves a local demo page when `WIDGET_DEMO=true`.

`GET /v1/calls` accepts `channel=voice|sms|web_chat|all`; it defaults to `voice` so existing
consumers keep their current view. Text conversations emit `conversation.completed` and
`conversation.triaged` instead of the `call.*` events.

## SMS

Set `SMS_ENABLED=true` with a Telnyx API key and either the webhook public key or gateway trust credentials to mount
`POST /sms/telnyx/webhook`. Map a number to a property in `sms_numbers`; the adapter resolves the
organization and property from the inbound `to` number, creates one open SMS conversation per
`(number, sender)`, and replies only inside that conversation. There is no outbound-send API.

STOP, STOPALL, UNSUBSCRIBE, CANCEL, QUIT, END and OPT OUT record an organization-wide suppression
and a per-number opt-out and receive an acknowledgement. START opts the sender back in before replying.
Other messages from a suppressed sender, including HELP, receive no reply; HELP is also rate-limited.
SMS and web chat rate limits are counted in memory by each process, so a restart resets them.
Webhook bodies over 262,144 bytes and widget request bodies over 65,536 bytes get a 413 before any
signature or key check.
Delivery receipts update `channel_messages`. Sends retry network errors, 429 and 5xx
up to three times with the same idempotency key; a failed segment is recorded and a system turn notes
the non-delivery. `SMS_DRY_RUN=true` logs instead of sending and is for local tests only.

## Property management systems

Tangerine registers three read-only PMS connectors. Rentvine mirrors properties, units, residents and open work orders; experimental Buildium mirrors rental properties, units and current tenants; experimental AppFolio mirrors properties, units and current tenants. Both experimental connectors require an explicit credential opt-in. A sync worker maintains the local mirror, but resident authorization also requires a live PMS check and fails closed during an outage. Review the [connector reference](integrations/pms.md), [Buildium limitations](integrations/buildium.md) and [AppFolio assumptions](integrations/appfolio.md) before use.

1. Generate one sealing key and securely retain and distribute the same keyring to every server and CLI process sharing the database. Credentials are encrypted at rest with AES-256-GCM under `PMS_CREDENTIAL_KEYS`, a comma-separated list of `id:base64key` pairs whose first entry seals new values: `export PMS_CREDENTIAL_KEYS="k1:$(openssl rand -base64 32)"`.
2. In Rentvine, create an API user whose role can read properties, units, leases, tenants and work orders and nothing else, then create an access key and secret for it.
3. Connect. The credential is read from standard input, never from a flag, so it stays out of shell history and the process list. Delete the file afterwards.

Each sealing key must encode exactly 32 bytes in canonical standard base64 or base64url,
with or without the final padding character. Whitespace around a pair is allowed, but
whitespace inside a key, mixed alphabets, extra padding and empty comma-separated entries are
rejected. Leave the variable unset or wholly blank if PMS sealing is not configured.
Before an upgrade, check the deployment's environment against the new image without starting it:

```sh
docker run --rm --network none --env-file <deployment.env> --entrypoint node <new-image> dist/cli.js doctor
```

Keep the entrypoint override, the isolated network and the absence of a data volume: the image's
own entrypoint ignores these arguments and starts the server, restoring and replicating the store
when Litestream is configured.
The check exits 1 and names each invalid setting without its value, giving the fixed
`PMS_CREDENTIAL_KEYS` sentence for a rejected keyring, or exits 0 with its normal report. It does
not check the settings only the server requires, so exit 0 does not prove the server will start.

```sh
# rentvine.json: {"accessKey": "...", "secret": "..."}
pnpm cli pms connect --org <orgId> --kind rentvine --account <subdomain> < rentvine.json
pnpm cli pms status --org <orgId>              # status, last sync, last error; never the secret
pnpm cli pms sync --org <orgId> [--full true]  # refresh now; a full pass also detects deletes
pnpm cli pms rotate --org <orgId> < new.json   # verify the new credential, then replace the old
pnpm cli pms disconnect --org <orgId> --yes    # delete the credential, stop sync, keep mirrored rows
```

For experimental Buildium access, use a client with read permission for rental properties, units, leases and tenants, and connect with `--kind buildium --account sandbox` or `--account production`. The credential JSON on standard input is `{"clientId":"...","clientSecret":"...","experimental":true}`. The same status, sync, rotate and disconnect commands apply. No Buildium sandbox or customer account has validated this connector; do not use it for production identity decisions until the limitations in its guide are independently reviewed and validated. For AppFolio setup and its required `experimental: true` credential field, see the [AppFolio guide](integrations/appfolio.md).

Connecting verifies the credential with the vendor before anything is stored. A credential the vendor later rejects moves the connection to `auth_failed`, which stops sync until it is rotated; other failures normally back off from one minute to an hour, while rate limits use the supplied retry delay. The mirror keeps serving the last good data. The same operations are on the API: `POST /v1/pms/connections`, `GET /v1/pms/connections`, `POST /v1/pms/connections/{id}/sync`, `POST /v1/pms/connections/{id}/credentials` and `DELETE /v1/pms/connections/{id}`. To rotate the sealing key, put a new key first in `PMS_CREDENTIAL_KEYS`, run `pnpm cli pms reseal`, then drop the old key.

**Caller recognition** is off by default. When an organization turns it on, a caller whose number belongs to exactly one resident in the whole organization, with a current unit at the dialed property, is greeted by first name as a question ("Hi, is this Dana?"). The greeting is all it adds: the caller still has to state their unit before the agent shares or changes anything about a resident or their requests, a "no" or a shared number reveals nothing, and a "no" stops that number greeting anyone. Configured workflows search shared documents selected for that workflow and shared company-wide documents; legacy calls also require sharing and use their profile's document-kind rules. Turn recognition on with `pnpm cli org set-caller-recognition --org <orgId> --mode greet_first_name` or `PATCH /v1/organization` with `{"callerRecognition": "greet_first_name"}`.

**Recording disclosure** is on by default for an organization. Its spoken text can be customized, but must be nonempty; disabling the disclosure requires an explicit off setting rather than an empty message. Configure it through the organization update operation using the CLI, API, or MCP; see the [operations runbook](headless/OPERATIONS.md#recording-disclosure) for the interfaces. This setting controls the announcement, not whether a provider records the call. Check the recording and disclosure requirements that apply to your deployment.
