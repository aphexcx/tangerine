# The event stream

Tangerine records webhook events in the event log before creating subscribed delivery rows.
An integration can receive signed POSTs, and an agent can follow, resume, and replay events using a cursor.

This is the operator and agent contract for that log. The webhook envelope, signature, and delivery behavior are documented in the [API reference](../API.md).

## The event

| Field       | Type   | Meaning                                                                        |
| ----------- | ------ | ------------------------------------------------------------------------------ |
| `id`        | UUID   | The event's identity. A webhook delivery's `event_id` is this value.           |
| `seq`       | int    | Position in the organization's log. Starts at 1, strictly increasing, no gaps. |
| `type`      | string | What happened.                                                                 |
| `createdAt` | ISO    | When the event row was created.                                                |
| `data`      | object | The same `data` the webhook envelope carries for the same event.               |

`seq` is the cursor. It is computed inside the transaction that writes the event, so two events
never share one, and a reader that remembers the last `seq` it saw can ask for "everything after
this" without a timestamp and without missing a row written in the same millisecond.

Each row also records the operation that produced it when one did (`work-order.update`), and null
when the producer was not an operation, such as a triage worker, a voice tool or a provider callback.

The event API does not update or delete rows. Organization deletion can remove them. A new webhook
delivery records the event in its `event_id` column; the webhook envelope's `id` is the delivery ID.

## Types

Webhook endpoints can receive these types. The stream also declares `approval.requested` and
`approval.decided`, which are not emitted in this build.

| Type                                                                                  | `data`                                                                             | Emitted by                                                     |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `call.completed`                                                                      | `{call}`                                                                           | closing a voice conversation                                   |
| `call.triaged`                                                                        | `{call, triage, workOrder}`                                                        | the post-call triage worker                                    |
| `conversation.completed`                                                              | `{conversation}`                                                                   | closing an SMS or web chat conversation                        |
| `conversation.triaged`                                                                | `{conversation, triage, workOrder}`                                                | the triage worker for a text conversation                      |
| `work_order.created`                                                                  | `{workOrder}`                                                                      | `work-order.create`, the voice tool, the triage worker         |
| `work_order.updated`                                                                  | `{workOrder, changed}`                                                             | `work-order.update`, a PMS sync, a voice escalation            |
| `work_order.note_added`                                                               | `{workOrder, note}`                                                                | the voice tool `add_work_order_note`, `work-order-note.create` |
| `work_order.unit_linked`                                                              | `{workOrder}`                                                                      | the voice tool linking a unit mid-call                         |
| `office_message.created`                                                              | `{messageId, propertyId, callId, conversationId, kind, identityStatus, createdAt}` | creation of an office message                                  |
| `lead.created`, `lead.updated`                                                        | `{leadId, propertyId, status, lastActivityAt}`                                     | lead creation or update                                        |
| `tour.booked`, `tour.rescheduled`, `tour.cancelled`, `tour.completed`, `tour.updated` | `{tourId, propertyId, leadId, status, startAt}`                                    | tour booking, move, cancellation, completion, or other update  |

Voice notes are appended to the work order description. Operator notes leave the description
unchanged and have a null `callId`.

`work_order.updated` fires only when a field actually changes. The PATCH handler, the PMS mirror
that writes a provider record's status and the PMS outcome lookup that closes an order emit
`["status"]` in `changed`. A voice escalation that raises an order's priority, reclassifies it or attaches the resident verified later in the call,
a repeated escalation that adds the confirmed callback number or caller-stated identity to the
description, and a transfer check that finds an emergency again, emit the fields they rewrote, such as
`["priority", "category", "description"]`. Every one of them goes through one producer and one
serializer, so the log and the deliveries always carry the same shape. A PATCH that repeats the
status the row already has writes no event and no delivery. Deliveries can be retried, and a status
can change away and back.

Clients should ignore types they do not know rather than fail on them.

## `GET /v1/events`

```
GET /v1/events?after=<seq>&limit=<1..200>
```

Returns events whose `seq` is greater than `after`, oldest first:

This requires read scope and an organization-wide key; property-scoped keys are denied.

```json
{
  "items": [
    {
      "id": "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
      "seq": 42,
      "type": "work_order.updated",
      "createdAt": "2026-11-05T14:02:11.000Z",
      "data": { "workOrder": { "id": "…", "status": "assigned" }, "changed": ["status"] }
    }
  ],
  "nextCursor": "42"
}
```

- `after` is absent or `0` to start at the oldest event the organization has.
- `limit` defaults to 50 and rejects values above 200.
- `nextCursor` is the `seq` of the last event in the page. **Pass it as `after` for the next call.**
  It does not depend on the page being full: a page of three events of a two-hundred cap still
  returns a cursor.
- An empty page echoes the cursor the request sent (`null` only when the organization has no events
  and no cursor was given). A poll loop can therefore do `after = response.nextCursor ?? after`
  forever and never lose its place or reset to the head.
- Events are per organization. A key for one organization never sees another's rows, and each
  organization's walk starts at its own `seq` 1.
- Every read of the log is one statement over the `(org_id, seq)` index, so any number of pollers,
  followers and streams read it without a transaction or a held lock.

## `GET /v1/events/stream`

Server-Sent Events over the same log, for a client that would rather be pushed to:

```
GET /v1/events/stream[?after=<seq>]
Last-Event-ID: <seq>
```

- Each event is one message: `id: <seq>` and `data: {…}` with the same object `GET /v1/events`
  returns.
- The stream sends `retry: 3000`, so a browser `EventSource` reconnects after three seconds.
- A reconnect sends `Last-Event-ID` automatically, and the stream resumes at the next `seq`. That is
  the same cursor as `after`; either works, and `after` wins when both are present.
- With neither a cursor nor a header, the stream starts at the head: it follows new events and does
  not replay the history. Use `?after=0` to replay from the beginning.
- An idle connection gets a `: heartbeat` comment every 15 seconds, so a proxy does not close it.
- A connection closes thirty minutes after it opens. The client reconnects with its cursor; the
  bound exists so a proxy cannot pin a connection forever.
- The stream holds no transaction and holds no lock. It reads the log once per second while idle,
  and immediately again while a full page says the log is ahead of it. A client that disconnects
  ends the loop.
- It authenticates with the same bearer key as every `/v1` route, and a suspended instance refuses
  it like any other route. Streaming has no OpenAPI entry, because its response is not a JSON
  document.

## `events list`

```
tangerine events list --after <seq> --limit <n>
tangerine --mode remote --api-url URL --api-key KEY events list --after 42
```

Prints the page object above. `--format jsonl` prints one event per line, and an invalid `--after`
is a usage error (exit 2).

## `events follow`

```
tangerine events follow [--after <seq>] [--limit <n>] [--cursor-file <path>]
```

Prints one JSON object per event, one per line, as each event commits. It is the follower a
cron-driven agent runs; there is no MCP tool for it, because a tool call that returns only when a
human stops it is a hung agent.

- `--cursor-file` is the follower's memory. After each event is printed the file is replaced
  atomically with `{"seq":N}`, where `N` is the event just printed. Start the next run with the same
  file and it resumes after `N`.
- The start point is the furthest of `--after` and the cursor file. To replay history, pass `--after 0` with a new or deleted
  cursor file.
- With neither a file nor `--after`, the follower starts at the head and follows new events.
- `--limit <n>` stops after `n` events and exits 0. Without it, the follower runs until a signal.
- `SIGINT` stops it and exits **130**. `SIGTERM` stops it cleanly and exits 0. The cursor file is
  updated after each printed event; it may not exist if no event was printed.
- Each event is written before the cursor advances, so interruption can repeat an event. Writing to
  stdout does not guarantee that a downstream consumer processed it.

## `event_list` (MCP)

The registry operation `event.list` is exposed as the MCP tool `event_list` with the same `after`
and `limit` arguments and the same page object the HTTP route returns. `event.follow` has no tool
form.

## What an event is not

An event is not a job queue and not a delivery guarantee. A webhook delivery is retried, signed and
may fail; the event row is written once, in the transaction that wrote the change, whether or not
any endpoint is subscribed. Reading the log is how an agent reconciles what happened; the webhook is
how an existing integration is told.
