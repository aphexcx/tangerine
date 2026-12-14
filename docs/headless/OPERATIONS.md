# Operations runbook

## Tours

Configure `tour_settings_put` before offering appointments. Use `tour_slots` with an inclusive local date range, then `tour_create` with the selected UTC start and a lead ID. Supply an idempotency key on create. A 409 means the selected slot is no longer available; retrieve slots again. Use `tour_update` to move or complete a tour and `tour_cancel` to cancel it. The corresponding HTTP routes and field definitions are in [the API reference](../API.md#tours).

Slots are limited to six per request. Filter start times with `earliest` and `latest` in the property's local `HH:MM` time, or narrow the dates for later results.

An admin can create, rotate, or revoke a feed with `tour_feed_create`, `tour_feed_rotate`, and `tour_feed_revoke`. The returned URL is a bearer secret that exposes prospect details to anyone who has it. Keep it out of logs and share it only with trusted calendar clients. The feed includes phone numbers only when `feedIncludePhone` is enabled.

Every operator capability is one registered operation. `tangerine schema` prints the contract: id, risk,
scope, CLI words, MCP tool name and the JSON Schema of its input and output. Nothing in this document
invents a command that the registry does not declare. `tangerine` is the command from `package.json`;
[Development](../DEVELOPMENT.md#headless-operation) shows how to put it on your PATH from a checkout, and
`node dist/cli.js` is the same command in a built checkout or the Docker image.
The document's `schemaVersion` changes only when the shape of the document changes, not when an
operation is added or changed.

## Modes

```
tangerine <operation words> [flags]                  # local: the data directory
tangerine --mode remote --api-url URL --api-key KEY <words> [flags]
```

Local mode opens the SQLite file and calls the pipeline in process. Remote mode sends the same operation
over `/v1`. Environment equivalents: `TANGERINE_DATA_DIR`, `TANGERINE_API_URL`, `TANGERINE_API_KEY`,
`TANGERINE_MODE`.

## MCP

`lead_list` accepts `q` to search lead names or phone digits and `sort` as `created` (default) or `activity`. Phone searches need at least three digits and may contain only digits, spaces, `+`, `-`, `(`, `)` and `.`. The same parameters apply to `GET /v1/leads`, including CSV pages. Keep the sort unchanged when following a cursor. Activity can move leads across a cursor between requests, so restart the list to see the current order.

Use `reports_create` when you encounter an error or surprising behavior you cannot resolve. Include the relevant request IDs and operation or tool name, but omit personal information, transcripts, request bodies and secrets. Continue helping the user while engineering investigates. `reports_get` checks the report number for status and any public reply. An optional `idempotencyKey` makes a retry safe. Both tools accept any valid API key; without a configured control plane they return `not_supported_here` and point to the public issue tracker.

Number purchase and removal require a configured control plane bridge and do nothing on a standalone self-hosted install. When a bridge is configured, use `numbers_list`, then `numbers_quote_purchase` or `numbers_quote_removal`. Read the returned price, expiration and removal consequences before calling the matching confirmation tool with the quote's `operationId` and a stable `idempotencyKey`. Poll `numbers_get_operation` until the operation finishes. Never interpret a pending or manual-review state as success or start a replacement operation to resolve uncertainty. The owner must grant spending to the key before confirmation, and a property-restricted key cannot access these tools. See [Phone numbers](../API.md#phone-numbers) for limits and the HTTP equivalents.

`tangerine mcp` serves the registry as MCP tools over JSON-RPC 2.0. It is a transport, not an
operation: the tool list, input schemas and annotations are generated from the registry, and every call
runs through the same pipeline as `/v1`.
The normal API listener also serves the HTTP transport at `/mcp`.

```
tangerine mcp                                            # stdio, the local operator
tangerine mcp --transport http --port 8787               # streamable HTTP at /mcp
tangerine mcp --transport http --port 8787 --path /rpc   # another path
```

Over stdio the actor is the local operator: surface `mcp`, no key, all three scopes. Local-only
operations are included, because the operator already holds the store. Over HTTP the actor is the API
key on `Authorization: Bearer <key>`, so the key's scopes filter `tools/list`: a key does not see a
tool it cannot call. A call outside its scopes is refused by the pipeline with `scope_denied`.
HTTP exposes only registry operations with public HTTP routes, excluding credential-risk operations
and operations marked `mcp: false`. Local-only operations remain available over stdio. Direct calls
cannot bypass these exclusions. The event stream has no registry operation or JSON response, and the
widget routes are separate channel endpoints, so neither is represented as an MCP tool.

The HTTP transport uses the official MCP SDK in stateless mode and accepts MCP POST requests with
both `application/json` and `text/event-stream` in the Accept header. GET and DELETE return 405;
there are no sessions or server-initiated streams. Requests are limited to 1 MiB and 10 seconds to
receive the body. The Host header must match `PUBLIC_BASE_URL`, and an Origin header, when present,
must match its origin. A reverse proxy must preserve that public Host and terminate TLS. Configure
`PUBLIC_BASE_URL` to the externally visible HTTPS origin, including a non-default port if needed.
Bearer keys are secrets and must not be embedded in browser code.
Each tool call returns when its operation completes, as it does over the API.
The API listener shares a per-key limit across `/v1` and `/mcp`, defaulting to 120 requests per
60 seconds. Set `API_RATE_LIMIT_REQUESTS` and `API_RATE_LIMIT_WINDOW_SECONDS` to change it. A
separately launched HTTP MCP process enforces its own independent in-memory limit.

The tool name is the operation id with `.` and `-` replaced by `_`; the dotted id is accepted as an
alias. Annotations carry the risk: `readOnlyHint` for reads, `destructiveHint` for destructive
operations and `idempotentHint` for an idempotent one. A write accepts an optional `idempotencyKey`
argument beside its own fields.

## Recording disclosure

The organization recording disclosure is enabled by default, with the message “This call may be
recorded.” You can customize its spoken text with a nonempty message, or explicitly turn the
disclosure off. An empty message is not an off switch; setting the text to `null` restores the
default message.
The disclosure controls the announcement, not call recording itself: `RECORD_CALLS` controls direct
Twilio recording, while Retell recording and retention are provider-managed. Operators are responsible
for meeting applicable recording and disclosure requirements.

Read the current organization with `tangerine org show`, `GET /v1/organization`, or the MCP tool
`organization_get`. Update the disclosure with `tangerine org update`, `PATCH /v1/organization`,
or the MCP tool `organization_update`. Run `tangerine schema` for the CLI flags and input schema;
for a remote MCP server, inspect `tools/list` for that server's current input schema. An API or
HTTP MCP key needs the write scope to update the organization.

For example, customize the message or explicitly turn the announcement off with the CLI:

```sh
tangerine org update --org <orgId> --recordingDisclosureText 'This call may be recorded for quality assurance.'
tangerine org update --org <orgId> --recordingDisclosureEnabled false
```

The equivalent `PATCH /v1/organization` bodies or `organization_update` MCP arguments are
`{"recordingDisclosureText":"This call may be recorded for quality assurance."}` and
`{"recordingDisclosureEnabled":false}`. Set `recordingDisclosureEnabled` to `true` to re-enable it.

## Fire safety sentence

On a voice call, when the server says the property emergency sentence ("I'm treating this as an
emergency.") and the caller's own words in the call describe fire risk, such as sparks, a burning
smell, smoke or something electrical heating up, the server says straight after it: “If you see
flames or smoke, leave and call 911.” It is said at most once per call, never for a property
emergency with no fire risk, and never on the life-safety path, which has its own instruction.

The sentence is on by default for every property. Set `fireSafetyNoticeEnabled` to `false` to turn
it off. Set `fireSafetyNoticeText` to replace its wording: plain text on one line, 1 to 200
characters, one or two sentences ending with `.`, `!` or `?`. Setting the text to `null` restores the
default wording. Read the setting with `tangerine property show`, `GET /v1/properties/{id}` or the
MCP tool `property_get`, and change it with `tangerine property update`,
`PATCH /v1/properties/{id}` or the MCP tool `property_update`. An API or HTTP MCP key needs the
write scope to change it.

```sh
tangerine property update --id <propertyId> --fireSafetyNoticeText 'If you see flames or smoke, get out and call 911.'
tangerine property update --id <propertyId> --fireSafetyNoticeEnabled false
```

## Exit codes

| Exit | Meaning                | Typical cause                                                   |
| ---- | ---------------------- | --------------------------------------------------------------- |
| 0    | success                | none                                                            |
| 1    | operation failed       | 5xx, vendor unavailable, database unreachable                   |
| 2    | usage or configuration | bad flag, invalid input, `--yes` missing                        |
| 3    | not found              | 404                                                             |
| 4    | conflict               | 409, a unique violation such as a phone bound to two properties |
| 5    | not permitted          | 401, 403, `scope_denied`, `operation_local_only`                |
| 6    | rate limited           | 429                                                             |
| 7    | waiting on a human     | `pending_approval`                                              |
| 130  | interrupted            | `events follow` stopped with SIGINT                             |

A command that fails with an error prints one line on standard error, `error: <message>`; an
unexpected error such as a database failure adds its code in parentheses when it has one.
`backup verify` reports a failed drill through its printed report and exit 1, without an error line.
Run with no command words, `tangerine` prints the usage text on standard error and exits 2.

## Common flags

`--org` (which organization, when the store holds more than one), `--idempotency-key`,
`--dry-run` (destructive and routing operations, plus any write that declares a plan), `--all`,
`--limit`, `--cursor`, `--format json|jsonl|table`, `--envelope`, `--quiet`, `--verbose`, `--yes`
(required for destructive operations).

Flags take the form `--flag value`; there is no `--flag=value` form. Operations listed by
`tangerine schema` also accept a boolean input given bare, as `--flag`, and collect a repeated flag
into a list input.

`--limit` and `--cursor` apply only to operations that declare them. Check `tangerine schema` for operation-specific flags.
`--all` follows `nextCursor` one call per page, so a local run opens the store once per page instead
of holding it open for the whole listing.

Examples:

```
tangerine property list --all --format jsonl
tangerine work-order list --status open --limit 100
tangerine property delete --id <id> --dry-run
tangerine property delete --id <id> --yes --idempotency-key <uuid>
tangerine audit list --operation property.delete --outcome ok
tangerine doctor
```

### Audit outcomes

`tangerine audit list` and local stdio MCP's `audit_list` include all outcomes by default.
Filter by `ok`, `error` or `pending` with `--outcome` on the CLI or `outcome` in MCP.
There is no HTTP or remote MCP audit list endpoint. Existing `ok` and `error` records and filters
are unchanged. The unfiltered response is not compatible with a validator that accepts only
`ok` and `error`. Update that validator to accept `pending`, or make two filtered queries, one
for each terminal outcome. There is no combined terminal-only filter.

A transactional mutation and its success audit commit together. For a mutation outside that
transaction, the server commits a tenant-scoped `pending` record before invoking the handler.
If no organization is selected, or the server cannot record the intent, it does not invoke the
handler.
It updates that record to `ok` when the operation's advertised result is confirmed, or to
`error` when it can establish that the operation was not applied. For asynchronous operations,
success can mean acceptance, not eventual completion by an upstream service.

`pending` means no confirmed final outcome was recorded. It has no status or error code and
does not prove the operation is still running. The process may have stopped, the outcome may be
uncertain or partial, or the audit update may have failed. A confirmed
success still returns success when the final audit update fails; the server logs the audit ID
for investigation. Check the affected resource or provider before taking another action.
Do not replay an operation based on a pending record. Pending records do not expire into a
terminal outcome or trigger retries, and they provide no exactly-once guarantee.
If a nontransactional operation succeeds but the server cannot cache its response, it returns
the confirmed result and logs the cache failure. A later request with the same key might not
have a saved response to replay.

## Backups and migrations

Four operations cover the data directory. All are `localOnly`: the HTTP API never mounts them.
Operation auditing may write to the live database. They are MCP-visible but local-only, so they appear over the
local stdio transport and never over HTTP or a remote caller.

| Command                             | Risk        | What it reports or does                                                                                                                                                                                                  |
| ----------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tangerine backup status`           | read        | `databasePath`, `sizeBytes`, `replicationConfigured`, `configPath` and `schemaVersion`. Replication counts as configured when `LITESTREAM_CONFIG` or `LITESTREAM_S3_BUCKET` is set.                                      |
| `tangerine backup verify`           | read        | Restores the newest replica into a temporary directory, checks it against the live file, prints the report, and deletes the temporary copy.                                                                              |
| `tangerine backup restore --output` | destructive | Validates the newest replica, publishes it to a new `--output` path, and prints the same report. Needs `--yes`; `--dry-run` prints `{outputPath, livePath}` first. Relative paths resolve against the working directory. |
| `tangerine migrate status`          | read        | `applied` (rows in `__drizzle_migrations`), `journal` (migrations this build ships) and `agree`.                                                                                                                         |

`backup verify` and `backup restore` print the drill's report: `ok`, `problems`, `details` and `counts`,
which holds the live and restored row count for properties, residents, resident phones, calls, call
turns, document chunks and work orders. A restore that lags the live database is fine; a restore that
has zero rows in a checked table with live rows is not, and `ok` is false. Both commands exit 1 when
`ok` is false. `backup restore` leaves the destination unchanged on a failed validation.
`pnpm db:restore-drill` also exits 1 on a mismatch.

`configPath` defaults to `/etc/litestream.yml`, the template the image ships, and `LITESTREAM_CONFIG`
overrides it. With neither variable set, `backup status` reports `"replicationConfigured": false` and
the other two refuse with exit 2 before Litestream is invoked.

The restore playbook, in the order it is run:

1. Stop the service.
2. `tangerine backup restore --output /var/lib/tangerine/tangerine.db.restored --yes`
3. Read the report: `ok` must be true, and each `counts` pair must be plausible.
4. Move the live file aside; never delete it.
5. Move the restored file into place, start the service, run `tangerine doctor`.

`backup restore` never replaces an existing file and refuses SQLite journal, WAL, and shared-memory
paths. Use a new filename if you kept an earlier restore.

## Events

The durable event log, and the two commands an agent drives it with. The full contract, fields,
ordering, resume, and the additive type list, is in [EVENTS.md](EVENTS.md).

| Command                   | Risk | What it reports or does                                                                                                                                                                                      |
| ------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tangerine events list`   | read | One page of events after `--after <seq>`, oldest first: `{items, nextCursor}`. `--limit` defaults to 50 and rejects values above 200; `--format jsonl` prints one event per line.                            |
| `tangerine events follow` | read | One JSON object per event, printed as each event commits. `--cursor-file <path>` remembers the last `seq`; `--after` sets a minimum cursor; `--limit` stops after that many. Local only: it has no MCP tool. |

`events follow` is the agent's poll loop with the process owning it:

```
tangerine events follow --cursor-file /var/lib/tangerine/agent.cursor
```

It prints and advances the cursor after each event; interruption can repeat an event, and stdout
does not acknowledge downstream processing. `--limit` counts the events printed; it is not a page
size. `SIGINT` exits 130 (interrupted), `SIGTERM` exits 0.
With neither a cursor file nor `--after` it starts at
the head, following only new events; `--after 0` with a new or deleted cursor file replays the log.

The SSE view, `GET /v1/events/stream`, serves the same log to a long-lived HTTP client with
`Last-Event-ID` resume. It is not an operation: the response is a stream, so it has no CLI command
and no OpenAPI entry, but it authenticates with the same bearer key as every other `/v1` route.

## PMS credentials from a file

The legacy `pms connect --org --kind --account` and `pms rotate --org` read the credential JSON from
standard input and still do. The registry forms of the same two operations take a file instead, so the
credential never appears in argv, shell history or the process list:

```
tangerine pms connect --kind rentvine --accountRef <subdomain> --credential-file /run/secrets/rentvine.json
tangerine pms rotate --id <connectionId> --credential-file /run/secrets/rentvine.json
```

The registry form names the vendor account `--accountRef`; the legacy form calls it `--account`. The
file must be a regular file: `0600`, or `0640` when a deployment group has to read it. A file the group
can write, or anyone outside the owner can read, exits 2 with the file's mode and the operation does not
run. Both forms seal the credential the same way and never print it, and `--dry-run` on `pms connect`
prints the kind and account reference without calling the vendor.
# Office notifications

Use `notification_contact_list`, `notification_contact_create`, `notification_contact_update`, and `notification_contact_delete` to manage recipients. Use `notification_settings_get` and `notification_settings_put` for a property's local digest hour, enablement and empty-digest policy. Use `notification_delivery_list` with a property and a timestamp range to inspect attempts and final states. `notification_contact_test` queues a test for one contact and property; inspect its returned state before saying it was sent. These names are MCP tools and the same registry exposes HTTP operations in [the API reference](../API.md#office-notifications).

When using an email bridge that requires confirmation, recipients must confirm before any office email, including emergency notifications. Tell the office to confirm before relying on emergency email. Contact `confirmationState` can be `not_needed`, `pending`, `confirmed`, or `unknown`. When it is `unknown`, ask again later rather than assuming confirmation is needed. A delivery blocked by confirmation is recorded as `waiting_confirmation` and is not retried.

An `unknown` outcome means a transport may have accepted the message before its response was lost. It is not proof of delivery or failure. Check the recipient's mailbox before acting; retrying blindly can create a duplicate.
