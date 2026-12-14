# Optional test-number lifecycle guard

This tooling enrolls one explicitly designated Retell-managed test number in a local file and performs read-only inactivity audits. **Release is deliberately disabled**, including for the `release` command: Retell's available history cannot prove exhaustive call and messaging inactivity. No schedule is installed or activated. No purchase, routing change, outbound call, SMS or deletion endpoint is invoked.

Numbers listed in `RETELL_PROTECTED_NUMBERS` (comma-separated E.164, read by these commands from the environment) belong to other applications and are hard-blocked before API access. Set it before running any command against an account shared with another application. Never call, enroll, modify, rebind or release them, and never modify their agents/LLMs. Create a separate Tangerine agent and separately authorized test number. Foreign voice or SMS agent bindings, dynamic inbound webhooks, fallback routing, custom carrier numbers and configuration changes since enrollment are refused. Intended existing bindings need an explicit agent-ID confirmation; that confirmation cannot override foreign bindings or the protected number.

## Enrollment

After the authorized test number and its new Tangerine agent are configured, record the purchase timestamp from the receipt. `last_modification_timestamp` is not a purchase date. Keep the enrollment file on persistent operator storage outside source control; it contains no API key. The file is created with mode 0600 and exclusive creation, so an existing enrollment cannot silently be replaced. The command requires `RETELL_API_KEY` but never displays it.

```sh
pnpm exec tsx --env-file-if-exists=.env src/retell/lifecycle/cli.ts enroll \
  --number +15550002000 --file /persistent/private/tangerine-test-number.json \
  --agent-id agent_TANGERINE_TEST \
  --purchased-at 2026-11-04T00:00:00.000Z \
  --purchase-reference authorized-purchase-receipt \
  --confirm-test-number +15550002000 \
  --confirm-existing-bindings agent_TANGERINE_TEST
```

All values above are placeholders. Never substitute a protected number. `--confirm-existing-bindings` is only needed if the designated number already has its intended Tangerine agent bound. Unbound numbers still require `--agent-id` to declare the intended agent; configure the number before enrollment to avoid a later modification mismatch. The tool does not create/update agents or number bindings. Purchase time is operator-attested, not provider-certified; this is another reason the current tool cannot authorize release.

## Fresh dry run

`audit` is the default command. It re-fetches the exact enrolled number and its bindings, scans both inbound and outbound call history, and scans the declared agent's chat history conservatively. It follows current cursor pagination through `POST /v3/list-calls` and `POST /v3/list-chats`; number ownership uses `GET /get-phone-number/{number}` without enumerating unrelated account numbers. If account listing is needed manually, the current endpoint is `GET /v2/list-phone-numbers`, not the removed legacy list endpoint.

```sh
pnpm exec tsx --env-file-if-exists=.env src/retell/lifecycle/cli.ts audit \
  --number +15550002000 --file /persistent/private/tangerine-test-number.json
```

The dry run reports counts, active-session presence, the latest observed call/chat end time or purchase baseline, and whether that observation is **strictly greater than 15 × 24 hours** old. Exactly 15 days does not qualify. An ongoing session blocks inactivity even if it began more than 15 days ago. Future/invalid timestamps, missing final timestamps, API errors, unexpected filters, or missing/repeating cursors fail closed. Each query requests 100 records per page and fails closed after 100 pages with more results, or over 10,000 records. No caller numbers or message/transcript content are printed.

The output always has `coverageVerified: false` and `eligibleForRelease: false`. A recent call or supported messaging session positively proves activity; absence from these lists does not prove inactivity. Chat activity is conservatively scoped to the intended agent because exhaustive per-number messaging coverage is unavailable, so even an unrelated chat with that same agent prevents a false inactivity conclusion. Number ownership is checked fresh on every invocation.

`release --number ... --file ...` performs the same fresh audit and then exits unsuccessfully. There is no DELETE implementation or force flag. A successful dry-run command is not release authorization. The operator owns any future schedule activation after explicit enrollment; do not activate a release schedule against this implementation.

## Why release remains blocked

The official [Get Phone Number schema](https://docs.retellai.com/api-references/get-phone-number) states that early inbound call and SMS setup failures may never create history records. The [data retention policy](https://docs.retellai.com/accounts/data-retention) says expired calls/chats disappear from API responses; sessions may also be manually deleted. The [chat list](https://docs.retellai.com/api-references/list-chat) cannot certify a complete per-number messaging ledger. Paging every visible row does not resolve those gaps.

To implement safe automatic release later, obtain a provider-supported complete number-level call/message activity ledger or durable reconciled events with retention, deletion and initial-setup coverage, verify the purchase baseline and number generation, and add an immediate pre-delete ownership/activity recheck. Keep the protected-number and foreign-binding guards. Do not infer activity coverage merely from SMS currently being disabled, from empty history, from a nickname, or from the application's own call table.
