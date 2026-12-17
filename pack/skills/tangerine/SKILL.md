---

name: tangerine
description: Operate a Tangerine instance through its operations registry over MCP or the CLI, discovering the contract first instead of guessing operation names or flags.
---

# Operating Tangerine

Tangerine is open-source voice AI for property management, with SMS, web chat and an HTTP API. Use this skill when an
agent has to read or change a running instance: properties, residents, units, documents, calls,
triage, work orders, webhook endpoints, and the durable event log.

Do not use it to provision a cell, bind phone numbers, change telephony routing, or run destructive
cleanup. Hosted number purchase and removal are available only when the workspace owner grants the
key spending permission. Follow the number workflow below before confirming either action.

## On a Gas City box

The `tangerine` pack runs Tangerine on this box against its own SQLite store. Its MCP server, also
named `tangerine`, is the stdio transport described below: it needs no key and has all three scopes.
Wherever this skill says `tangerine <words>`, run `gc tangerine cli <words>` instead; it uses the
same store. If the MCP server is missing or the CLI says Tangerine is not installed, ask the owner to
run `gc tangerine install`, then `gc tangerine check`. Do not install it yourself unless asked, and
never write provider keys into chat or a work log; they belong in the pack's settings file.

## Phone number workflow

The number tools require a configured control plane bridge and do nothing on a standalone self-hosted install.

Use `numbers_list` to inspect the workspace. Request `numbers_quote_purchase` with a property ID and
optional area code, or `numbers_quote_removal` with a number resource ID. Read the price, expiration
and any removal consequences. Confirm only the intended quote with its `operationId` and a stable
`idempotencyKey`, using the matching `numbers_confirm_purchase` or `numbers_confirm_removal` tool.
Poll `numbers_get_operation` until it finishes. A pending or manual-review state is not success. If
the result is uncertain, do not create a new quote or confirmation as a replacement; retry with the
same idempotency key and follow the existing operation. A property-restricted key cannot manage numbers.

Registry operations share a contract. `schema` and `mcp` are separate CLI commands.

## 1. Read the contract first

Run this before choosing an operation:

```sh
tangerine schema
```

If `tangerine` is not on your PATH, `node dist/cli.js` from a built checkout, or
`docker compose exec app node dist/cli.js` in Docker, is the same command. `docs/DEVELOPMENT.md` shows how to link it.

It prints one JSON object: `{"schemaVersion":1,"operations":[...]}`. Each operation carries:

- `id`: the stable identity, such as `property.list`.
- `summary`, `risk` (`read`, `write`, `destructive`, `credential`, `routing`) and `scope` (`read`,
  `write`, `admin`).
- `idempotent`: whether a write stores and replays an idempotency key.
- `localOnly`: whether it runs only against the local store.
- `mcp` and `mcpTool`: whether it is an MCP tool, and the tool name.
- `cli`: the CLI words, such as `["property","list"]`.
- `http`: the method and path, or `null`.
- `input`: JSON Schema for arguments; `output` is the result schema when declared, otherwise null.

Read `input` before you call. Its `properties` describe operation arguments; the CLI also accepts
global flags such as `--org` and `--mode`. Read `risk` and `scope` before a write, and `localOnly`
before choosing a transport.

If an operation is absent from the registry, do not infer one from
a REST path, an older document, a version of Tangerine you used before, or the shape of its name.
Do not guess a flag from a field name you remember. Say the capability is unavailable and stop.

If the instance is remote and its build may differ from the local CLI, read `tools/list` from the
MCP server you are actually connected to. That list describes tools available to your credentials
and transport, not every operation in the remote registry.

## 2. Pick an operation and call it

Find the operation by what it does, then choose a surface. Operations share handlers, but validation,
metadata, confirmation and availability differ between MCP and the CLI.

| What you need        | Operation id        | CLI words           | MCP tool            |
| -------------------- | ------------------- | ------------------- | ------------------- |
| List properties      | `property.list`     | `property list`     | `property_list`     |
| Show one property    | `property.get`      | `property show`     | `property_get`      |
| List work orders     | `work-order.list`   | `work-order list`   | `work_order_list`   |
| Create a work order  | `work-order.create` | `work-order create` | `work_order_create` |
| Follow the event log | `event.list`        | `events list`       | `event_list`        |

### Over MCP

The tool name is the operation id with each `.` and `-` replaced by `_`. The dotted operation id is
also accepted as a tool name, so `property.list` and `property_list` reach the same operation.

A `tools/call` looks like this:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "work_order_list", "arguments": { "limit": 20 } }
}
```

The result carries a text copy in `result.content`; non-null object results also have
`result.structuredContent`. Operation errors carry `error.data.code` and `error.data.status`;
validation and unexpected errors may not.

Tools are filtered by the key's scopes and by whether the operation is local-only. A tool you cannot
see is a tool you cannot use; a call outside the key's scopes is still refused with `scope_denied`
if you guess its name.

### Over the CLI

```sh
tangerine work-order list --limit 20
```

The CLI prints the operation's result as one JSON object by default. Add `--envelope` when you need
`meta.operation`, `meta.status` and `meta.replay`, or `--format jsonl` when you are consuming a list
a line at a time.

## 3. Local and remote are different contracts

### Local mode

```sh
tangerine --mode local --data-dir /var/lib/tangerine property list --limit 20
```

Local mode opens the SQLite file directly, so it can run every operation, including the ones marked
`localOnly`. `TANGERINE_DATA_DIR` is the environment equivalent of `--data-dir`. If the store holds
more than one organization, pass `--org` to name the one you mean.

The stdio MCP transport is also a local operator:

```sh
tangerine mcp --data-dir /var/lib/tangerine
```

It has no key and all three scopes, because whoever can start it can already read the file. Never
expose stdio to a network. Start the HTTP transport only on the host that owns the data directory:

```sh
tangerine mcp --transport http --host 127.0.0.1 --port 8787 --path /mcp --data-dir /var/lib/tangerine
```

Over HTTP the actor is the bearer key, the key's scopes filter `tools/list`, and local-only
operations never appear.

### Remote mode

```sh
tangerine --mode remote property list --limit 20
```

Set `TANGERINE_API_URL` and `TANGERINE_API_KEY` securely first. Remote mode sends the operation over `/v1`. `TANGERINE_API_URL`, `TANGERINE_API_KEY` and
`TANGERINE_MODE` are the environment equivalents. Prefer the environment to `--api-key`, so the key
does not appear in the process list.

There is no fallback from remote to local. A mistyped URL must not write to a different database.

### What is local-only

These operations are marked `localOnly: true` in this build. They run only through the local CLI or
the stdio MCP transport; a remote CLI, an HTTP MCP call, or the `/v1` API cannot reach them.

<!-- local-only:start -->

```text
organization.create
organization.set-caller-recognition
property.set-phone
event.follow
apikey.create
apikey.list
apikey.revoke
audit.list
doctor
backup.status
backup.verify
backup.restore
migrate.status
schema.describe
```

<!-- local-only:end -->

A remote CLI invocation of one of these fails before it sends anything, with a message that it runs
only against the local store. MCP-exposed local-only operations fail with `operation_local_only`
over HTTP. `event.follow` is not an MCP tool. Move to the host that owns the store instead of retrying remote.

## 4. Idempotency keys on writes

Every write stores and replays a key unless its schema says `"idempotent": false`. Check the
operation's schema before relying on one.

- CLI: `--idempotency-key <value>`.
- MCP: an `idempotencyKey` argument beside the operation's own fields.
- HTTP: the `Idempotency-Key` header.

Mint one key per intended effect and reuse it only for retries of the same request:

```sh
tangerine work-order create --propertyId "$PROPERTY_ID" --title "Leaking tap" --priority routine --idempotency-key "$IDEMPOTENCY_KEY"
```

A retry with the same key, the same operation and the same input returns the stored response instead
of running the handler again. A local CLI `--envelope` marks a replay with `"replay": true` in
`meta`. A remote CLI envelope cannot reliably establish whether a response was replayed.

A different input, a different operation, or a key already used elsewhere in the organization is a
duplicate: `422 idempotency_key_reused`, which the CLI reports as exit 2. Recover deliberately:

1. Read the resource the original request would have changed.
2. If the original effect landed, you are done. Do not retry with a new key.
3. If it did not land and you still need the effect, mint a new key and send the correct request.
4. Never reuse a key to mean "do it again"; a key identifies one request, not one intention.

Keys are retained for 24 hours. After that, the same key is a new request.

A write with `"idempotent": false` stores nothing and refuses an idempotency key: HTTP answers 400
`idempotency_key_not_accepted`, MCP answers "Unexpected idempotencyKey" and the CLI refuses
`--idempotency-key`, so send it without one. Those are the
credential writes, writes whose response holds a secret kept nowhere else in plaintext (such as
`tour.feed-rotate`, whose feed token is stored only as a hash), number quotes,
`resident-import.rows` and `backup.restore`. Do not retry one of those after a timeout until you
have read the state and know whether the first call applied.

`webhook.create` stays idempotent because its signing secret is already stored in plaintext on the
endpoint, so a replay returns it.

## 5. Destructive work: dry run first, then `--yes`

An operation with `risk: "destructive"` requires `--yes`. Without it the CLI exits 2 and names the
flag. `--yes` is a confirmation, not authorization: get explicit human approval before running a
destructive operation, and do not treat one approval as covering a different operation.

Every destructive operation in this registry also declares a plan, so `--dry-run` prints what would
happen and writes nothing:

```sh
tangerine property delete --id "$PROPERTY_ID" --dry-run
```

The output is the handler's plan, not the input echoed back. For a property delete it includes the
property and the cascade counts for units, documents, calls and work orders. Read it, compare it
with what the human approved, and only then run:

```sh
tangerine property delete --id "$PROPERTY_ID" --yes
```

On a write that declares no plan, `--dry-run` exits 2 with a message that the operation does not
describe a dry run. That is a refusal, not a successful preview. Do not follow it with `--yes`.

The routing and credential operations that declare a plan (`property.set-phone`, `pms.connect`,
`pms.rotate`) also honour `--dry-run`; `pms.disconnect` is destructive and does too. They still need
the admin scope, and they still need a human decision.

## 6. Pagination: follow the cursor

Cursor-paginated list operations take `limit` (default 50, maximum 200) and `cursor`, and return
`{"items":[...],"nextCursor":"..."}`. Start at the beginning with no cursor:

```sh
tangerine call list --limit 100
```

Pass the previous page's `nextCursor` as `--cursor` to get the next page:

```sh
tangerine call list --limit 100 --cursor "$CURSOR"
```

Stop when `nextCursor` is null or absent. Over MCP, the arguments are `limit` and `cursor`, and the
result has the same shape.

`--all` follows `nextCursor` on eligible lists, with a 1,000-page guard. For example,
`tangerine work-order list --all` collects pages; `--format jsonl` prints items line by line.
Use `--all` only with read-only eligible lists: eligibility is checked after the first execution,
so an ineligible operation can already have run before refusal.

Some operations are unpaginated (`unit.list`, `pms.list`, `apikey.list`). Their schema has no
`cursor`, and the registry marks them so a caller does not wait for a page that will never come.
Events use `after` instead of `cursor` and do not support `--all`; page them as described below.

## 7. Following events

The durable event log is the reconciliation surface. Its cursor is `seq`, an integer that is
strictly increasing per organization.

Poll one page with:

```sh
tangerine events list --after "$SEQ" --limit 100
```

The result is `{items, nextCursor}`. Process the page in order, then set `SEQ` to `nextCursor`. An
empty page echoes the cursor you sent, so `after = nextCursor ?? after` never resets to the head.

For a long-running consumer, use the follower on the host that owns the store. It is local-only and
has no MCP tool, because a tool call that returns only when a human stops it is a hung agent:

```sh
tangerine events follow --cursor-file /var/lib/tangerine/agent.cursor
```

- `--cursor-file` is the follower's memory. It is replaced atomically with `{"seq":N}` after each
  event is printed. Run the same command again and it resumes at `N + 1`.
- With neither a cursor file nor `--after`, it starts at the head and follows only new events.
- To replay history, pass `--after 0` with a new or deleted cursor file:

```sh
tangerine events follow --after 0 --cursor-file /var/lib/tangerine/agent.cursor
```

- `--limit <n>` exits 0 after printing `n` events. With no file and no `--after` it starts at the
  head, so a small limit can wait indefinitely for new events rather than returning an empty page.
- `SIGINT` exits 130; `SIGTERM` exits 0. Either way the cursor file names the last event printed.

The follower advances its cursor after stdout accepts each event, not after a downstream consumer
processes it. Interruption can repeat an event, while downstream failure can lose unprocessed events.
For durable processing, use event listing or your own acknowledgement and checkpoint only after
processing; deduplicate on `seq` per organization.

Event types are additive. Ignore a type you do not know rather than failing the loop. The full type
list and field contract are in `docs/headless/EVENTS.md`.

Alternatively, `GET /v1/events/stream` serves the same log as Server-Sent Events, resuming from
`Last-Event-ID`. It is not an operation, and `events follow` is still the local CLI's resumable form.

## 8. Exit codes and error codes

The CLI's exit code is part of the contract:

| Exit | Meaning                | Typical cause                                                                              |
| ---- | ---------------------- | ------------------------------------------------------------------------------------------ |
| 0    | success                | none                                                                                       |
| 1    | operation failed       | 5xx, vendor unavailable, database unreachable, `backup.verify` says `ok:false`             |
| 2    | usage or configuration | bad flag, invalid input, `--yes` missing, `idempotency_key_reused`, no mode resolved       |
| 3    | not found              | 404                                                                                        |
| 4    | conflict               | 409, a unique violation                                                                    |
| 5    | not permitted          | 401, 403, `scope_denied`, `operation_local_only`                                           |
| 6    | rate limited           | 429                                                                                        |
| 7    | waiting on a human     | `pending_approval` (reserved: approvals are not in this build, so no operation returns it) |
| 130  | interrupted            | `events follow` stopped with SIGINT                                                        |

On MCP, an operation failure arrives as a JSON-RPC error whose message carries the API error code
(`scope_denied`, `not_found`, …); an unexpected failure is `-32603` (`INTERNAL_ERROR`) with no
detail, and argument validation is `-32602` with the zod issues. On HTTP, the body is
`{"error":{"code":"...","message":"..."}}` with the matching status.

- `scope_denied` (403, exit 5). The key lacks the scope the operation requires. Stop. Ask for a key
  with that scope, or use a different operation; do not retry, loop, or look for a bypass.
- `operation_local_only` (501 over MCP; exit 5 if a server returns it). The operation runs only on
  the host that owns the store. Run it with the local CLI or the stdio MCP transport; a remote
  retry will never succeed. A remote CLI may say `runs only against the local store` and exit 2
  before sending anything; that is the same condition.
- `idempotency_key_reused` (422, exit 2). This key was used for a different request. Follow section
  4: read the resource, then decide whether the original effect landed. Do not automatically mint a
  new key and repeat a write.
- `idempotency_key_not_accepted` (400, exit 2). The write is not idempotent and refuses a key; the
  message names the reason. Send it again without the key only after reading the state, since it
  replays nothing.
- `rate_limit` or `rate_limited` (429, exit 6). Wait for `Retry-After` when the response supplies it,
  otherwise back off exponentially with jitter. Retry reads freely, and writes only when the same
  idempotency key makes the retry safe. Do not hammer a write without a key.
- `pending_approval` (exit 7) is reserved for approvals, which this build does not implement:
  no operation returns it today. If a future server does, the request was recorded, an approval id
  was printed, and the work did not take effect. Do not retry; report the id and wait.
- `validation_error` (422, exit 2). The arguments do not match the operation's `input` schema.
  Re-read the schema, fix the call, and do not retry the same payload.
- `dry_run_unsupported` (400, exit 2). The operation has no plan to preview. Do not run it with
  `--yes` on the assumption that the dry run succeeded.
- `conflict` (409, exit 4). Read the existing resource and reconcile; a unique field already holds
  the value you tried to set.
- `not_found` (404, exit 3). Re-list and use a current id. Do not retry with the same one.
- `unauthorized` (401, exit 5). The key is missing, invalid or revoked. Stop and report it; do not
  print it.
- `internal_error` (500, exit 1). Retry a read at most once. Do not retry an unkeyed write; read the
  state first.
- Exit 1 with a `backup.verify` report whose `ok` is false is a failed drill, not a warning. Report
  the report and stop.

For any code not listed here, stop and report it. Do not invent a recovery.

## 9. The schema is the only list of operations

This skill must never state an operation that the registry does not list, and neither should you.
Before naming an operation, check `tangerine schema` or the connected server's available `tools/list`.
Before naming an operation argument, check its `input.properties`; CLI global flags are separate.

The documents in `docs/` and this skill can lag the binary. The schema of the instance you are
talking to is authoritative.

## 10. Read, write, escalate

Read before you write, and scope reads to one property when the task is about one property:

```sh
tangerine property list --limit 100
tangerine property show --id "$PROPERTY_ID"
tangerine resident list --propertyId "$PROPERTY_ID" --limit 100
tangerine document list --propertyId "$PROPERTY_ID" --limit 100
tangerine work-order list --propertyId "$PROPERTY_ID" --status open --limit 100
```

Writes need a reason, an idempotency key where the schema supports one, and a human decision when
the operation is destructive. Propose the call and its effect; do not take it silently.

Escalate, do not perform:

- Binding or unbinding a phone number (`property.set-phone`, telephony bindings).
- Minting or revoking API keys (`apikey.create`, `apikey.revoke`).
- Connecting, rotating or disconnecting a PMS credential (`pms.connect`, `pms.rotate`, `pms.disconnect`).
- Deleting properties, residents, documents or webhook endpoints (`property.delete`,
  `resident.delete`, `document.delete`, `webhook.delete`).
- Restoring a backup or changing migrations (`backup.restore`).
- Changing property documents, webhook endpoints or organization settings (`document.update`,
  `webhook.update`, `organization.update`).

Never print an API key, a PMS credential or an `Authorization` header. Use the environment or the
MCP client's secret store. If a task needs one of the operations above, explain what it would change
and ask the human to approve or run it.
