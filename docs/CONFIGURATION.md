# Configuration

## Environment variables

From `.env.example`. `PUBLIC_BASE_URL` and the selected LLM provider's API key are required; the database needs no credentials. Direct Twilio requires its account SID/auth token. Retell requires an independent socket secret and normally its webhook-badged API key; gateway modes can replace the account key. `TELEPHONY_PROVIDER` selects `twilio` (default), `retell`, or `both`; disabled providers do not mount routes. Gateway modes have additional credential requirements. See [Retell configuration](RETELL.md).

| Variable                                | Default                    | Purpose                                                                                                                          |
| --------------------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                  | `3000`                     | HTTP and WebSocket listen port                                                                                                   |
| `LOG_LEVEL`                             | `info`                     | pino level: `trace`, `debug`, `info`, `warn`, `error`, `fatal`                                                                   |
| `LOG_PRETTY`                            | `false`                    | Human-readable logs through pino-pretty. Not installed in the image; keep `false` in containers                                  |
| `PUBLIC_BASE_URL`                       |                            | Public HTTPS origin both providers reach; update every tunnel session                                                            |
| `API_RATE_LIMIT_REQUESTS`               | `120`                      | Maximum requests per key per window on the public API and MCP listener                                                           |
| `API_RATE_LIMIT_WINDOW_SECONDS`         | `60`                       | Per-key rate limit window in seconds                                                                                             |
| `CONTROL_PLANE_BRIDGE_URL`              |                            | HTTPS control plane bridge base URL, supplied by the control plane; legacy `/lines` URLs remain supported                        |
| `CONTROL_PLANE_BRIDGE_CREDENTIAL`       |                            | Per-cell credential supplied by the control plane. Keep it secret; do not set it for self-hosted use                             |
| `GIT_COMMIT`                            |                            | Commit the image was built from, reported by `GET /version`; empty means unknown                                                 |
| `BUILT_AT`                              |                            | Build time reported by `GET /version`; empty becomes null                                                                        |
| `INTERNAL_API_TOKEN`                    |                            | Bearer token for `GET /internal/usage` and `GET /internal/status`; unset means those routes are not mounted                      |
| `SERVICE_STATE`                         | `active`                   | `active` or `suspended`; suspended refuses new work with a static message and a 503 API                                          |
| `TANGERINE_DB_PATH`                     |                            | The SQLite file the core owns. Defaults to `/data/tangerine.db`, the image's volume; point it at a local path for a checkout     |
| `TANGERINE_CHECKPOINT_INTERVAL_SECONDS` | `300`                      | How often the app truncates the write-ahead log. `0` leaves checkpointing to Litestream, which the image sets when it replicates |
| `TANGERINE_LLM_PROVIDER`                | `anthropic`                | `anthropic`, `openai`, or `openrouter`; the selected provider's key must be nonblank at startup                                  |
| `ANTHROPIC_API_KEY`                     |                            | Required when `TANGERINE_LLM_PROVIDER=anthropic`                                                                                 |
| `OPENAI_API_KEY`                        |                            | Required when `TANGERINE_LLM_PROVIDER=openai`                                                                                    |
| `OPENROUTER_API_KEY`                    |                            | Required when `TANGERINE_LLM_PROVIDER=openrouter`                                                                                |
| `VOICE_MODEL`                           | Provider-dependent         | Live agent model; defaults to `claude-sonnet-5-5`, `gpt-5-mini`, or `anthropic/claude-sonnet-5.5`, respectively                  |
| `TRIAGE_MODEL`                          | Provider-dependent         | Triage model; defaults to `claude-opus-5-5`, `gpt-5`, or `anthropic/claude-opus-5.5`, respectively                               |
| `TELEPHONY_PROVIDER`                    | `twilio`                   | Enable `twilio`, `retell`, or `both`; credentials required only for enabled adapters                                             |
| `RETELL_API_KEY`                        |                            | Retell webhook-badged key for API lookup and raw-body signature verification                                                     |
| `RETELL_BASE_URL`                       | `https://api.retellai.com` | Where the REST client sends Get Call; override to point at a gateway                                                             |
| `RETELL_AUTH_MODE`                      | `account`                  | `account` sends `RETELL_API_KEY`; `gateway` sends `RETELL_GATEWAY_TOKEN` instead                                                 |
| `RETELL_GATEWAY_TOKEN`                  |                            | Token for gateway mode                                                                                                           |
| `RETELL_GATEWAY_TOKEN_REFRESH_URL`      |                            | Gateway token refresh endpoint; empty keeps the boot token                                                                       |
| `RETELL_GATEWAY_TOKEN_FILE`             |                            | Where both refreshed tokens are persisted; empty uses `gateway-token.json` beside `TANGERINE_DB_PATH`                            |
| `WEBHOOK_TRUST_MODE`                    | `retell`                   | `retell` verifies the providers' own webhook signatures; `gateway` verifies the gateway HMAC on both webhook routes              |
| `RETELL_GATEWAY_WEBHOOK_SECRET`         |                            | Shared secret for `X-Tangerine-Gateway-Signature` on the Retell webhook; required in gateway trust mode                          |
| `SMS_GATEWAY_WEBHOOK_SECRET`            |                            | Separate gateway secret for the SMS webhook; required when gateway trust is on and SMS is enabled                                |
| `RETELL_WEBSOCKET_SECRET`               |                            | Independent 32–128 URL-safe secret protecting the custom-LLM socket URL                                                          |
| `RETELL_WEBSOCKET_PREVIOUS_SECRET`      |                            | Optional second accepted socket secret for a rotation overlap; empty matches nothing; must differ from the current secret        |
| `RETELL_BINDINGS`                       | `[]`                       | JSON agentId/phoneNumber/propertyId bindings; empty routes no numbers; optional safe emergencyTransferNumber                     |
| `RETELL_PROTECTED_NUMBERS`              |                            | Comma-separated E.164 numbers of other apps on the same Retell account; bindings, transfers and lifecycle refuse them            |
| `RETELL_OPENING_ROUTER`                 | `true`                     | Configured lines ask a small router model for the opening workflow (Anthropic provider only); `false` turns it off for the cell  |
| `RETELL_RECONCILE_POLL_MS`              | `60000`                    | How often the cell looks for Retell calls still open after their terminal webhooks were lost                                     |
| `RETELL_RECONCILE_AFTER_MS`             | `60000`                    | How long a Retell call must be idle before that check reads it from Retell and closes it                                         |
| `RETELL_ANSWER_HEDGE`                   | `false`                    | `true` gives every answering request on every Retell call a second request after 2.5 s with no event, whatever the line          |
| `RETELL_ANSWER_HEDGE_LINES`             |                            | Comma-separated line ids whose answering request gets a second request after 2.5 s with no event; empty is off, `all` is refused |
| `RETELL_INTERRUPTION_SENSITIVITY`       |                            | 0 to 1, sent on each Retell socket open as `interruption_sensitivity`; lower needs more caller speech to interrupt; empty is off |
| `TWILIO_ACCOUNT_SID`                    |                            | Twilio account SID                                                                                                               |
| `TWILIO_AUTH_TOKEN`                     |                            | Twilio auth token. Signs and validates webhooks                                                                                  |
| `TWILIO_VALIDATE_SIGNATURES`            | `true`                     | Set `false` only for local tests posting unsigned requests                                                                       |
| `RECORD_CALLS`                          | `false`                    | Direct Twilio only: start recording via REST; Retell recording is provider-managed                                               |
| `WORKER_POLL_MS`                        | `2000`                     | Sweeper poll interval when idle (triage, webhook delivery, PMS sync)                                                             |
| `SMTP_HOST`                             |                            | SMTP server for office notifications. Set with `SMTP_FROM` to enable self-hosted email.                                          |
| `SMTP_PORT`                             | `587`                      | SMTP server port.                                                                                                                |
| `SMTP_SECURE`                           | `false`                    | Use implicit TLS for SMTP. When false, STARTTLS is required except for loopback hosts.                                           |
| `SMTP_USER`                             |                            | Optional SMTP authentication username.                                                                                           |
| `SMTP_PASSWORD`                         |                            | Optional SMTP authentication password.                                                                                           |
| `SMTP_FROM`                             |                            | Sender address for self-hosted notifications.                                                                                    |
| `CONSOLE_BASE_URL`                      |                            | Optional console URL included in notification emails.                                                                            |
| `WEB_CHAT_ENABLED`                      | `false`                    | Mount the web chat widget routes and the text conversation service                                                               |
| `WIDGET_DEMO`                           | `false`                    | Serve the local widget demo page at `/widget/v1/demo` when web chat is enabled                                                   |
| `TRUSTED_PROXY_CIDRS`                   |                            | Comma-separated proxy CIDRs whose `X-Forwarded-For` hops are trusted; empty trusts none                                          |
| `SMS_ENABLED`                           | `false`                    | Enable the Telnyx SMS adapter when the API key and webhook trust credentials are configured                                      |
| `SMS_PROVIDER`                          | `telnyx`                   | SMS provider; only `telnyx` is implemented                                                                                       |
| `TELNYX_API_KEY`                        |                            | Telnyx Messaging API key                                                                                                         |
| `TELNYX_PUBLIC_KEY`                     |                            | Base64 Ed25519 public key for Telnyx webhook signatures                                                                          |
| `TELNYX_MESSAGING_PROFILE_ID`           |                            | Telnyx messaging profile that owns the sending number                                                                            |
| `TELNYX_API_BASE_URL`                   | `https://api.telnyx.com`   | Telnyx API base URL; override only for a fake provider in tests                                                                  |
| `SMS_DRY_RUN`                           | `false`                    | Log SMS sends instead of calling the provider; never enable in production                                                        |
| `SOURCE_URL`                            |                            | Optional absolute HTTPS URL of this deployment's corresponding source; renders the instance page's licence link                  |
| `PMS_CREDENTIAL_KEYS`                   |                            | `id:base64key` pairs sealing PMS credentials; first one seals. Needed only once an org connects a PMS                            |
| `NODE_ENV`                              | `development`              | `development`, `test` or `production`                                                                                            |

`CONTROL_PLANE_BRIDGE_URL` and `CONTROL_PLANE_BRIDGE_CREDENTIAL` connect the instance to an external control plane and do nothing on a standalone self-hosted install, so leave both empty.

The image build sets `GIT_COMMIT` and `BUILT_AT` from its build arguments, and the service reads them only from the environment, never from git or a shell. `TANGERINE_DB_PATH=:memory:` keeps the store in process memory and loses it at exit, so use it only in tests.

## OpenRouter

With `TANGERINE_LLM_PROVIDER=openrouter`, a model whose id starts with `anthropic/` goes to OpenRouter's Anthropic Messages endpoint, `https://openrouter.ai/api/v1/messages`, through the same Anthropic SDK code as the `anthropic` provider. The voice agent and triage send the request they send to Anthropic: the prompt cache marker, the effort and thinking settings, streamed text and tool calls, tool results with the thinking blocks before them, two retries and the 60 second timeout. Usage comes back in the same fields, including cached and thinking tokens. Any other model on OpenRouter keeps the chat completions endpoint and its translation, as before.

OpenRouter changes some requests unless told otherwise, so each Anthropic request also carries:

- `provider: {"only": ["anthropic"], "allow_fallbacks": false}`. Only Anthropic's own serving answers, never Amazon Bedrock, Google Vertex, Azure or Claude Platform on AWS, and no fallback model is named. When Anthropic cannot serve, OpenRouter's error is handled like the same error from Anthropic: 408, 429 and 5xx are retried, other errors are not.
- `thinking: {"type": "adaptive", "display": "omitted"}` when the request sets no thinking, on `claude-sonnet-5.5`, `claude-opus-5.5` and `claude-haiku-5.5`. This is Anthropic's own default; OpenRouter otherwise asks for summarized thinking text, which the caller never hears.
- `x-anthropic-beta: structured-outputs-2025-11-13` when a tool is strict, because OpenRouter otherwise removes `strict` from the tool.

The request id stored and logged with each model call is OpenRouter's `X-Generation-Id`. The key goes only to `openrouter.ai`, as a bearer token; `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` play no part. The opening router runs when `VOICE_MODEL` is an `anthropic/` model and asks `anthropic/claude-haiku-5.5`.

What still differs from Anthropic direct:

- OpenRouter turns on fine-grained tool streaming for every streamed request with tools, so a tool call's arguments arrive in smaller pieces, unvalidated until the call ends.
- Billing, credits and rate limits are OpenRouter's. A 402 for its in-flight budget with `Retry-After` is retryable; any other 402 is not.
- Pinned to Anthropic, a call fails when Anthropic is unavailable on OpenRouter, as it would on Anthropic direct; it does not move to another cloud.

To compare the two providers on the same simulated calls, run the [simulation harness](../sim/README.md) once with each provider's settings.
