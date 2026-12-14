# Security policy

Tangerine handles phone calls, resident details and provider credentials, so we take reports seriously and appreciate responsible disclosure.

## Reporting a vulnerability

Please do not open a public issue, discussion or pull request for a security problem.

Report it privately through GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. Include what you found, how to reproduce it, and the impact you expect. We aim to acknowledge a report within three business days and to keep you updated until it is resolved. Please give us a reasonable time to ship a fix before disclosing anything publicly.

## Supported versions

| Version | Supported |
| ------- | --------- |
| 0.1.x   | Yes       |
| `main`  | Yes       |

Security fixes land on `main` and ship in the next 0.1.x release. Upgrade to the latest 0.1.x release to receive them.

## Secrets Tangerine relies on

Never commit any of these, paste them into an issue, or put them in a URL that gets logged. Set them through your platform's secret storage; `.env` is ignored by git and is for local development only.

- **Organization API keys** (`tg_live_...`, and `ml_live_...` for keys issued before the rename) authenticate every `/v1` route. Only a SHA-256 hash is stored and the plaintext is shown once, at creation. To revoke a key, set `revoked_at` on its `api_keys` row; it stops authenticating immediately.
- **Outbound webhook endpoint secrets** sign every delivery with HMAC-SHA256 over `<timestamp>.<raw body>`, sent as `X-Tangerine-Signature: t=<unix seconds>,v1=<hex>`. The secret is returned once, when the endpoint is created, and is stored in the database because Tangerine needs it to sign. Receivers should verify against the raw bytes before parsing and reject old timestamps; the [API guide](docs/API.md#webhooks) has a verifier. To rotate a secret, create a new endpoint with the same events, move your receiver to it, pause the old endpoint with `PATCH /v1/webhook-endpoints/<id>` and `{"active": false}`, then delete it. While both endpoints are active, each event is delivered once per endpoint with different delivery IDs, so expect duplicates during the overlap. Protect database backups accordingly.
- **`RETELL_WEBSOCKET_SECRET`** is the only credential on Retell's custom-LLM WebSocket, because Retell sends no authentication headers. It is part of the socket URL (`/retell/llm/<secret>/<call id>`), compared in constant time, and redacted from Tangerine's own request and error logs. Keep that URL out of reverse-proxy access logs, APM URL capture and screenshots. Use 32 to 128 random URL-safe characters, independent of any API key. To rotate it without refusing calls, set `RETELL_WEBSOCKET_PREVIOUS_SECRET` to the old value and `RETELL_WEBSOCKET_SECRET` to the new one, restart, move the agent's custom-LLM URL and every number to the new value, then clear the previous secret and restart again. Both values are compared in constant time and redacted the same way; an empty previous secret matches nothing. `/internal/status` reports `telephony.previousSocketSecretSupported` so an operator can confirm a cell honors the variable before relying on it. Even with a valid secret, a socket is only accepted for an inbound call whose agent and number match an operator-configured binding.
- **`RETELL_API_KEY`** verifies Retell's signed callbacks (HMAC over the exact raw body, with a five-minute freshness window) and looks calls up through Retell's API. Use the key with Retell's webhook badge.
- **`TWILIO_AUTH_TOKEN`** validates the `X-Twilio-Signature` on every Twilio webhook against `PUBLIC_BASE_URL`. Keep `TWILIO_VALIDATE_SIGNATURES=true` everywhere except local tests that post unsigned requests.
- **`ANTHROPIC_API_KEY`** is used for the live agent, triage and the simulation harness.

Webhook endpoint URLs are restricted to public hosts, and resolved again before every delivery, so a tenant cannot point deliveries at internal services.

## In scope

Anything in this repository: authentication and tenant isolation in the API, signature verification for Twilio, Retell and outbound webhooks, the Retell socket, webhook delivery (including server-side request forgery), and secret handling in logs. Vulnerabilities in Twilio, Retell or Anthropic themselves should go to those providers.
