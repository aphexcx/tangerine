# Api

## HTTP API

The public root (`GET /`) serves a small page for a self-hosted instance: the product name and
mark, the AGPL-3.0-only notice, and links to `GET /docs`, `GET /openapi.json`, `GET /healthz` and
`GET /readyz`. It is a self-contained document with no external assets and no client-side
JavaScript, and it follows the reader's light or dark color scheme. Copy and styles live in
`src/http/pages/instance.ts`.

Section 13 of the AGPL asks an operator running a modified version to offer its users the
corresponding source. `SOURCE_URL` is that offer: an optional absolute HTTPS URL, rendered as a
link in the page footer. When it is unset the page says no source link is configured rather than
showing a dead link or placeholder copy.

Every `/v1` route takes `Authorization: Bearer tg_live_...`. Keys are scoped to one organization. Keys issued before the rename to Tangerine start with `ml_live_` and keep working; new keys start with `tg_live_`. A key's plaintext is shown once, when it is created; Tangerine stores only its SHA-256 hash, so a lost key is replaced, not recovered. Errors are `{ "error": { "code", "message", "details?" } }` with a stable, machine-readable `code` and a `message` written for people. A request that fails schema validation is a 422 `validation_error` whose `details` lists the failed checks. Errors that the line routes under `/v1/lines` answer themselves are the one exception to this shape; see [Line setup](#line-setup). The OpenAPI document is at `GET /openapi.json`; `GET /docs` renders it as an interactive reference. A `PATCH` body must name at least one field; `{}` is a 422.

A request body on `/v1` and on `/mcp` is limited to 2,097,152 bytes (2 MiB), so the same write fits over HTTP and over MCP. The web chat widget routes accept 65,536 bytes, the Telnyx SMS and Twilio webhooks 262,144 bytes and the Retell webhook 2,097,152 bytes. All of these limits are defined in `src/http/body-limits.ts`. The limit is checked before the API key, webhook signature or body is examined. A larger declared `Content-Length`, a malformed one, or a chunked body that passes the limit gets a 413 `payload_too_large` with `Connection: close`, and the server stops reading the request. A client that keeps sending after the 413 may see the connection reset instead of the response. A chunked body that has not finished within 10 seconds gets a 408 `request_timeout`.

Every write except the few excluded below accepts an `Idempotency-Key` header, or an `idempotencyKey` argument over MCP, and stores its response for 24 hours: a retry with the same key and the same request returns the stored response without running the write again, and the same key with a different request or operation is a 422 `idempotency_key_reused`. A few writes are excluded: an excluded write stores nothing and refuses an idempotency key. Over HTTP an `Idempotency-Key` header on one is a 400 `idempotency_key_not_accepted` whose message names the operation and why it is not idempotent, over MCP the `idempotencyKey` argument is refused as unexpected (its tool does not declare it), and the CLI refuses `--idempotency-key`. They are credential operations (API keys, including the managed `POST /v1/api-keys` and `DELETE /v1/api-keys/{id}`, `POST /v1/pms/connections` and its rotation); writes whose response holds a secret that is kept nowhere else in plaintext, such as tour feed create and rotate, where only a hash of the feed token is kept; phone number quotes, which create nothing; resident import rows, which replay by row key; and the local `backup restore`, which runs outside any organization. Webhook creation is not excluded: its signing secret is already stored in plaintext on the endpoint for signing, so its stored response is replayed with the secret, and a client that retries does not lose it. Line setup, number confirmations and engineering reports keep the control plane's own idempotency. A property-scoped key replays only responses it stored itself, and only while the record is still within its properties; otherwise the replay is refused, with 409 `idempotency_scope_unavailable` for another key's response and 403 for a record outside the key's properties.

### Tours

Tour operations are available through HTTP and MCP. Property-restricted keys can access only their properties. Unknown and inaccessible tour, lead, and property IDs return 404. Read operations require read scope, booking and changes require write scope, and feed token operations require admin scope.

| HTTP                                                                            | MCP                 | Purpose                                                                         |
| ------------------------------------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------- |
| `GET /v1/properties/{propertyId}/tour-settings`                                 | `tour_settings_get` | Read settings, or null when not configured.                                     |
| `PUT /v1/properties/{propertyId}/tour-settings`                                 | `tour_settings_put` | Replace the settings.                                                           |
| `GET /v1/properties/{propertyId}/tour-slots?from=YYYY-MM-DD&through=YYYY-MM-DD` | `tour_slots`        | Compute slots for an inclusive date range.                                      |
| `GET /v1/tours`                                                                 | `tour_list`         | List tours, filtered by `propertyId`, `leadId`, `from`, `through`, or `status`. |
| `GET /v1/tours/{id}`                                                            | `tour_get`          | Read a tour.                                                                    |
| `POST /v1/tours`                                                                | `tour_create`       | Book a tour for an existing lead.                                               |
| `PATCH /v1/tours/{id}`                                                          | `tour_update`       | Move a booked tour or change its status, guide, or notes.                       |
| `POST /v1/tours/{id}/cancel`                                                    | `tour_cancel`       | Cancel a booked tour.                                                           |
| `GET /v1/properties/{propertyId}/tour-calendar`                                 | `tour_calendar_get` | Read the calendar as an iCalendar string.                                       |
| `POST /v1/properties/{propertyId}/tour-feed`                                    | `tour_feed_create`  | Create a calendar feed URL.                                                     |
| `POST /v1/properties/{propertyId}/tour-feed/rotate`                             | `tour_feed_rotate`  | Replace the feed URL.                                                           |
| `DELETE /v1/properties/{propertyId}/tour-feed`                                  | `tour_feed_revoke`  | Revoke the feed URL.                                                            |

Settings contain `enabled`, `hours`, `lengthMinutes`, `gapMinutes`, `noticeMinutes`, `horizonDays`, `capacity`, `guides`, `meetingInstructions`, and `feedIncludePhone`. The `hours` object uses weekday interval arrays and a `closures` date array, like property office hours. Property office closures also close tours. Dates and weekly hours use the property timezone. Slots are computed, not stored; the booking transaction rechecks availability and returns 409 when a slot is no longer available. Date ranges are inclusive and limited to 31 days. Times in responses are UTC instants. The existing free-text `tours` property fact remains separate.

Slots return at most six results. Optional `earliest` and `latest` filter the local start time inclusively in `HH:MM` format. Narrow the date or time range to request later results. The assistant offers no more than three at once. When a matched caller already has an upcoming tour, the call workflow offers to move it instead of booking another; staff bookings are not restricted by that rule.

Create accepts `propertyId`, `leadId`, `startAt`, and optional nullable `listingId`, `guide`, and `notes`. An `Idempotency-Key` header prevents duplicate creates on retry. MCP accepts the same key as `idempotencyKey`. Status is `booked`, `completed`, `cancelled`, or `no_show`. Only a booked tour can be changed; a move and a status change must be separate requests. The service records tour changes on the lead timeline and moves a new or contacted lead to `tour_booked` when booking. A tour timeline entry has kind `tour` and a body of `<change>: <start>`, where the change is `booked` for a new tour, `moved` for a new time on an existing tour, or the new status (`completed`, `cancelled`, `no_show`), and the start is the tour's ISO start time after the change. A moved entry is the same tour at its new time, not a second tour.

Feed creation and rotation return `url` once. The URL is a bearer secret: anyone with it can read the calendar without an API key. Share it only with trusted calendar clients and prevent it from entering logs, support tickets, and public pages. The feed includes booked and cancelled tours starting within the past 30 days or later, with cancellations marked `STATUS:CANCELLED` and a `LAST-MODIFIED` timestamp. It includes the prospect's name and recorded housing preferences; `feedIncludePhone` adds the phone number. Revoking or rotating the URL invalidates old subscriptions. This is a read-only feed, not two-way calendar sync.

The durable events `tour.booked`, `tour.rescheduled`, `tour.cancelled`, `tour.completed`, and `tour.updated` use the existing signed webhook envelope. `tour.updated` covers no-shows and changes to guide or notes. Their data contains `tourId`, `propertyId`, `leadId`, `status`, and `startAt`, not names or contact details.
### Office notifications

Read operations require `read`; changes and test notifications require `write`. The same operations are available through MCP.

| HTTP                                                                      | MCP                           | Purpose                                               |
| ------------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------- |
| `GET /v1/notification-contacts`                                           | `notification_contact_list`   | List contacts, optionally filtered by `propertyId`.   |
| `POST /v1/notification-contacts`                                          | `notification_contact_create` | Create a contact.                                     |
| `PATCH /v1/notification-contacts/{id}`                                    | `notification_contact_update` | Change a contact.                                     |
| `DELETE /v1/notification-contacts/{id}`                                   | `notification_contact_delete` | Delete a contact and cancel unsent deliveries.        |
| `POST /v1/notification-contacts/{id}/test`                                | `notification_contact_test`   | Queue a test for the body `propertyId`.               |
| `GET /v1/properties/{propertyId}/notification-settings`                   | `notification_settings_get`   | Read digest settings.                                 |
| `PUT /v1/properties/{propertyId}/notification-settings`                   | `notification_settings_put`   | Replace digest settings.                              |
| `GET /v1/properties/{propertyId}/notification-deliveries?from=...&to=...` | `notification_delivery_list`  | List deliveries in the half-open ISO timestamp range. |

Contacts have `name`, `email`, optional `phone`, `kinds`, and `digest`. The phone is stored only; no text is sent. Kinds are `new_lead`, `office_message`, `emergency`, `repair_request`, `tour_booked`, `tour_moved`, and `tour_cancelled`. A null `propertyId` applies to every property in the organization and requires an organization-wide key to create or manage. Restricted keys see and change only contacts attached to their allowed properties. A digest lists today's booked tours in local time, then yesterday's activity for the recipient's selected kinds and the property's call count.

Contacts expose `confirmationState` as `not_needed`, `pending`, `confirmed`, or `unknown`. `unknown` means the status could not be read; ask again later rather than assuming the recipient needs to confirm. When using an email bridge that requires confirmation, recipients must confirm their address before receiving any notification, including emergencies. Tell the office to confirm before relying on emergency email. Creating a contact or changing its address requests confirmation; a contact test also requests it when needed. Self-hosted SMTP does not require confirmation.

Settings are `digestEnabled`, `digestHour` (0 through 23 in the property's timezone), and `skipEmpty`; defaults are true, 8, and true. A daylight saving transition that skips the configured hour runs the digest at the next available hour. After an outage, only the most recent due digest is sent; older missed days are recorded without sending. Emergencies are sent independently of the digest. New call-based leads and repair requests wait for their saved summary when it is still pending.

Delivery states are `pending`, `sending`, `sent`, `failed`, `not_configured`, `unknown`, and `waiting_confirmation`. A test returns `pending` when queued and `not_configured` when no transport is configured. A delivery waiting for confirmation is not retried; later notifications can send after confirmation. `sent` means the transport accepted the message, not that a recipient read it. A lost SMTP response can leave the outcome `unknown`; it is not retried automatically because the server may already have accepted it. Check the office mailbox before taking further action. Transient failures are retried with backoff; a permanent or exhausted SMTP failure remains visible. Email bridge retries remain pending until the bridge returns a final outcome. Adding a transport allows `not_configured` deliveries to resume. Thirty days after a delivery becomes `sent`, `failed`, `unknown`, or `waiting_confirmation`, the worker clears its stored text and HTML while retaining delivery metadata. Delivery listing returns metadata only.

### Listings and property facts

Each path below is relative to `/v1/properties/{propertyId}`. Read operations require read scope; writes require write scope. The same operation definitions expose the MCP tools shown here. A key restricted to other properties receives the same 404 as for an unknown property.

| HTTP                           | MCP                   | Purpose                                     |
| ------------------------------ | --------------------- | ------------------------------------------- |
| `GET /listings`                | `listing_list`        | List all listings for one property.         |
| `GET /listings/{listingId}`    | `listing_get`         | Read one listing.                           |
| `POST /listings`               | `listing_create`      | Create a listing.                           |
| `PUT /listings/{listingId}`    | `listing_update`      | Replace a listing.                          |
| `DELETE /listings/{listingId}` | `listing_delete`      | Delete a listing.                           |
| `PUT /listings`                | `listing_replace_all` | Atomically replace the property's listings. |
| `GET /facts`                   | `property_facts_get`  | Read structured facts.                      |
| `PUT /facts`                   | `property_facts_put`  | Replace structured facts.                   |

Listing writes accept `label`, nullable `unitId`, `bedrooms` (zero means studio), `bathrooms`, nullable `squareFeet`, `rentMin`, nullable `rentMax`, nullable `deposit`, nullable `availableDate` (null means available now), `availableCount`, `leaseLengths` in months, nullable `special` (`text` and `endsOn`), `status` (`available`, `pending`, `off`), and `source` (`manual`, `import`, `connector`). Money is a nonnegative amount in the property's currency. `rentMax` cannot be less than `rentMin`; an expired special is rejected. The response adds `id`, `propertyId`, `updatedAt` for the last content change, and `confirmedAt` for the last verification.

Replace-all accepts `{ "items": [...] }`, with a stable UUID `id` on every listing. IDs are scoped to the property, so different properties may use the same ID. Repeating identical input leaves content and `updatedAt` unchanged but refreshes `confirmedAt` for each submitted listing. To confirm one listing without changing its content, send the same body to its update operation. The operation removes omitted listings in the same transaction and accepts an empty list. It accepts at most 1000 listings, and the whole body must also fit the 2 MiB request limit: 1000 listings whose text fields are all at their maximum fit in plain ASCII, but not when that text is mostly multi-byte characters.

Facts include `freshnessDays` (default 7), `officeHours`, `petPolicy`, `parking`, `utilitiesIncluded`, `applicationFee`, `applicationLink`, `fees`, `amenities`, `tours` and `leasingContact`. Office hours contain arrays of `{ "open": "09:00", "close": "17:00" }` for each lowercase weekday and a `closures` array of ISO dates, all interpreted in the property's timezone. Use empty arrays for closed days and null when the schedule is unknown. Pet policy has `kinds`, nullable `limit`, `fees` with name, amount and frequency, and `text`. Each general fee has `name`, `amount`, `frequency` (`one_time`, `monthly`, `yearly`) and `mandatory`. Contact has a name and nullable phone and email. Nullable fields use null for unknown values. See the OpenAPI schema for field limits.

The availability workflow searches by bedrooms, maximum rent and move-in date and returns at most five fresh rows. A listing whose `confirmedAt` is older than `freshnessDays` is not quoted. The limit does not expire property facts. If all matching listings are stale or none match, the assistant offers an office callback when the line can save a message; otherwise it asks the caller to contact the office. It does not reserve a home. When the workflow is entered, the server runs the same search with no filters and up to 10 rows, so a voice caller hears an answer without a lookup round trip. The assistant says that mandatory fees apply on top of a price and lists them when the caller asks; unknown fees must be confirmed by the office.

An office preparing a CSV for a later import can use these columns: `id,label,unitId,bedrooms,bathrooms,squareFeet,rentMin,rentMax,deposit,availableDate,availableCount,leaseLengths,specialText,specialEndsOn,status,source`. Use a stable UUID for `id`, ISO dates, blank nullable fields, and a semicolon-separated list of lease lengths in months. The import screen and CSV parser are not included here.

### Line setup

Line setup requires a configured control plane bridge and does nothing on a standalone self-hosted install.

When a control plane bridge is configured, `GET /v1/lines`, `GET /v1/lines/{id}` and `GET /v1/lines/{id}/applied` require read scope. `PUT /v1/lines/{id}/draft` and `POST /v1/lines/{id}/publish` require admin scope, the current `expectedVersion` and an `Idempotency-Key` header. The corresponding MCP tools are `lines_list`, `lines_get`, `lines_get_applied`, `lines_save_draft` and `lines_publish`; MCP writes require `idempotencyKey`. Read the line before editing, and check applied status after publishing. Publish accepts a revision but does not prove it reached the cell. A restricted key can access only lines bound to its allowed properties, never unbound lines. These scopes do not authorize spending.

For spoken department routing, add `routing.departments` to the line revision. Each department has a unique `id`, unique `label`, ordinary US or Canadian E.164 `number`, optional `officeHours`, and optional `showCallerNumber` boolean. Omitted hours use the property's structured office hours and timezone; absent hours mean closed. Set a custom workflow's `outcome` to `transfer` and its `departmentId` to a configured department ID. The workflow still accepts an office message when a transfer is not available. The destination cannot be one of the workspace's own numbers. The assistant asks for confirmation before connecting, and emergency handling takes precedence. See [Lines and workflows](guides/lines-and-workflows.md#route-to-a-department) for the full sequence and provider limitations.

Identical retries return the stored result, and reuse of a key with a different request returns 409. Results are retained for 24 hours, after which the key is treated as new. If the bridge is unavailable, direct calls return 503 and MCP discovery omits the line tools. Without a configured bridge, the tools and OpenAPI paths are omitted and these HTTP routes return 501 with `{ "error": { "code": "not_supported_here", "message", "requestId" } }`. Errors that the line routes answer themselves, validation failures included, are `{ "error": { "code", "message", "requestId", "fields?" } }`: the body carries the request ID and no `details`, and a 422 `validation_error` lists the failed checks in `fields` instead. Responses produced before or outside a line route keep the standard shape with no `requestId`, even on a `/v1/lines` path: the 404 `not_found` for an unknown route, the 413 `payload_too_large` and 408 `request_timeout` from the body limits, the 503 while the service is suspended, and the 500 `internal_error` for an unexpected failure. The public API and MCP share the existing per-key, per-process rate limit.

### Phone numbers

Number purchase and removal require a configured control plane bridge and do nothing on a standalone self-hosted install.

These operations require an external control plane bridge and an API key with read scope and access to the entire workspace. Property-restricted keys cannot use them. Spending is off by default; the workspace owner must grant the key a maximum workspace number count and explicitly permit removal. Quotes are limited to 30 per key per hour across purchases and removals. Confirmations are limited to five per key per hour and twenty per key per day. A grant can remain after its key is revoked, but the revoked key cannot authenticate. The feature may be disabled by the host; self-hosted instances without a bridge return `not_supported_here`.

| HTTP                                | MCP                        | Purpose                                                    |
| ----------------------------------- | -------------------------- | ---------------------------------------------------------- |
| `GET /v1/numbers`                   | `numbers_list`             | List workspace numbers.                                    |
| `POST /v1/numbers/purchase/quote`   | `numbers_quote_purchase`   | Quote a purchase for `propertyId` and optional `areaCode`. |
| `POST /v1/numbers/purchase/confirm` | `numbers_confirm_purchase` | Confirm a purchase quote.                                  |
| `POST /v1/numbers/removal/quote`    | `numbers_quote_removal`    | Quote removal of `resourceId`.                             |
| `POST /v1/numbers/removal/confirm`  | `numbers_confirm_removal`  | Confirm a removal quote.                                   |
| `GET /v1/numbers/operations/{id}`   | `numbers_get_operation`    | Read an operation.                                         |
| `GET /v1/numbers/operations`        | `numbers_list_operations`  | List the most recent 100 purchases and removals combined.  |

Quote amounts are integer minor currency units. Quotes expire and belong to the key that requested them. Confirm with `{ "operationId": "<quote id>" }` and an `Idempotency-Key` header, or `idempotencyKey` in MCP. Retrying the same confirmation with the same key returns the operation; using that key for another confirmation returns 409. A fresh idempotency key cannot reuse a consumed quote. Removal is immediate and irreversible, with no refund for the remaining billing period. Poll the operation until it reaches a terminal state. `manual_review` and uncertain states are not success, and must not be retried as a new purchase or removal.

Each quote includes `currentNumbers` and `resultingNumbers`. The list reports `removable` and a nullable `removalReason` for the calling key. Reasons are `protected`, `locked`, `last_number`, `no_removal_permission`, `not_bought_by_key`, and `not_active`. A removal quote checks visibility first, then protection, lock, last number, and grant permission, in that order. A grant can permit no removals, only numbers purchased by that key, or any number. A number without a recorded purchase by that key is not considered purchased by it. A lock blocks every key. Expired unconfirmed quotes cannot be confirmed and transition to `expired`.

Hosts upgrading this contract must deploy the matching control plane before enabling number operations on the updated service. An older control plane does not provide the required fields.

## Engineering reports

If you encounter an error or surprising behavior you cannot resolve, use `POST /v1/reports` or the `reports_create` MCP tool. Include the operation or tool name and relevant request IDs, what you expected and what happened. Omit request bodies, transcripts, resident information, API keys and bearer tokens. Continue helping the user while engineering investigates. Use `GET /v1/reports/{number}` or `reports_get` to read its status and any public reply. Any valid API key can use both operations, and reports are visible only within that workspace.

The report has a one-line `summary` (200 characters), `description` (4000), `operation` (200), `requestIds` (up to 20, each 128 characters), `expected` and `actual` (2000 each), `severity` (`blocking`, `degraded` or `question`), and optional `contactEmail` (254). An optional `Idempotency-Key` header, or `idempotencyKey` argument in MCP, makes a retry return the same report number. A key can file ten reports per hour and a workspace fifty per day. Self-hosted instances without the bridge return `not_supported_here` and point to the public issue tracker.

```sh
export TANGERINE_URL=http://localhost:3000
export TANGERINE_KEY=tg_live_...
```

Create a document (chunked and indexed for full-text search at write time; `propertyId: null` applies to every property in the org):

```sh
curl -sS -X POST "$TANGERINE_URL/v1/documents" \
  -H "Authorization: Bearer $TANGERINE_KEY" -H "Content-Type: application/json" \
  -d '{
    "propertyId": "<propertyId>",
    "title": "Maintenance responsibility policy",
    "kind": "policy",
    "content": "The landlord repairs plumbing, heating and appliances supplied with the unit. Tenants replace light bulbs and smoke detector batteries. After-hours emergencies: no heat below 55F, active water leak, no power, gas smell."
  }'
```

A document `title` holds at most 500 characters and its `content` at most 500,000 characters. A create or update over either maximum is a 422; documents stored before these maximums applied stay readable. `GET /v1/documents` lists documents without `content`, since documents can be large; `GET /v1/documents/{id}` returns one with its `content`.

List calls (voice by default; use `channel=all` to include other channels):

```sh
curl -sS "$TANGERINE_URL/v1/calls?limit=20" -H "Authorization: Bearer $TANGERINE_KEY"
```

Each list item includes `severity`, the highest urgency among its persisted triages, ordered
`emergency`, `urgent`, `routine`, `informational`. It is `null` when no triage exists, including
after call completion while triage is pending. It does not summarize work-order priority or prove
that triage is complete. Calls default to `reviewState: "unreviewed"`; filter the list with
`reviewState=unreviewed` or `reviewState=reviewed`. Set it explicitly with
`PATCH /v1/calls/<callId>/review` and JSON `{ "reviewState": "reviewed" }` or
`{ "reviewState": "unreviewed" }`. This is a durable manual marker, not a content revision or
triage completion marker: later transcript or triage changes do not reset it, and reviewing a call
before triage arrives does not automatically mark the later triage as reviewed.
Call list items, detail calls and review responses also include `reviewAllowedEvents`, containing
`markReviewed` and `markUnreviewed`, and `reviewRefusalReason`, which is null for successful
responses. Both events remain available in either state because repeating a state is a no-op.
These fields are additive; existing `reviewState` requests and responses remain unchanged.
An idempotency replay returns its original stored response, so a response recorded before these
fields were added can omit them until its 24-hour idempotency record expires.

Read one call with its transcript and triage:

```sh
curl -sS "$TANGERINE_URL/v1/calls/<callId>" -H "Authorization: Bearer $TANGERINE_KEY"
```

Work orders default to newest first. Use `GET /v1/work-orders?sort=emergency-first` to order all
matching orders by emergency priority first, then other open, assigned or in-progress orders,
then remaining orders. Each group is newest first. Keep the same sort and filters when following
`nextCursor`; a change in status between requests can move an order between pages.

Work order responses include `allowedEvents`, an array of event names, and `refusalReason`,
which is null when actions are available and otherwise has a machine-readable `code` and a
human-readable `message`. The events `set_open`, `set_assigned`,
`set_in_progress`, `set_resolved`, and `set_canceled` correspond to PATCH `status` values.
All five are currently allowed from every status, including reversals and the current status.
The array describes operator actions, not a new PATCH input. A replay of a response recorded before
these fields were introduced may omit them. Webhook payloads remain unchanged.

### Work order notes

`GET /v1/work-orders/<workOrderId>/notes` lists operator and caller notes newest first as
`{"items": [...], "nextCursor": null}`. It accepts `limit` (1 to 200, default 50) and `cursor`.
Each note has `id`, `workOrderId`, nullable `callId`, `body`, and ISO 8601 `createdAt`.

`POST /v1/work-orders/<workOrderId>/notes` accepts `{"body":"Sent plumber"}` and returns the
created note with status 201. The body is trimmed and must contain 1 to 10,000 characters. Operator
notes have a null `callId`, do not change the work order description, and emit
`work_order.note_added`. Send an `Idempotency-Key` to replay the same response on a retry without
creating a second note or event. Both endpoints return 404 for an unknown work order or one in
another organization. Listing requires read scope and creation requires write scope.

### Leads

`GET /v1/leads` lists leads with `propertyId`, `status`, `changedSince`, `phone`, `limit`, and `cursor` filters. `format=csv` adds a CSV string for that page to the JSON response; follow `nextCursor` to export all pages. Cells that could be interpreted as spreadsheet formulas are prefixed with an apostrophe. `GET /v1/leads/{id}` includes the call, note and status timeline.

`q` searches for a case-insensitive name substring. A query containing only digits, spaces, `+`, `-`, `(`, `)` and `.` also matches phone digits when it has at least three digits. It is limited to 200 characters and combines with the other filters. `sort=created` is the default, ordered by creation time and ID descending. `sort=activity` orders by last activity time and ID descending. Cursors belong to their sort and cannot be used with the other sort. Activity ordering is not a snapshot: a lead whose activity changes between pages can move across the cursor and be missed or appear again. Restart the listing to see the current order.

`POST /v1/leads` creates a walk-in with required `propertyId`, `name` and E.164 `phone`, plus optional `email`, `moveInDate`, `bedrooms`, `budget`, `pets`, `leaseLength`, `source`, `questions` and `notes`. Budget is the caller's maximum monthly amount. A lead is one person: a property has at most one open lead for the same phone and name, so people who share a number keep separate leads. Names compare ignoring ASCII case, leading and trailing spaces, and repeated spaces, tabs or line breaks. A create for an open lead with the same phone and name, or an update that would make one, returns 409. Filter the list by `phone` to see every lead on a shared number. `PATCH /v1/leads/{id}` updates those fields or `status`: `new`, `contacted`, `tour_booked`, `applied`, `leased` or `lost`. A lost lead requires `lostReason`. `POST /v1/leads/{id}/notes` takes `{ "body": "..." }`. `DELETE /v1/leads/{id}` deletes the lead and timeline, not its call records.

List and get require read scope, create, update and add note require write scope, and delete requires admin scope. Restricted keys see only permitted properties; an inaccessible lead and an unknown lead both return 404. MCP exposes the same operations as `lead_list`, `lead_get`, `lead_create`, `lead_update`, `lead_add_note` and `lead_delete`.

Update a work order (status, and `externalRef` to link it to the ticket in your own system):

```sh
curl -sS -X PATCH "$TANGERINE_URL/v1/work-orders/<workOrderId>" \
  -H "Authorization: Bearer $TANGERINE_KEY" -H "Content-Type: application/json" \
  -d '{"status": "assigned", "externalRef": "WO-20481"}'
```

Create a webhook endpoint (the `secret` is returned once):

```sh
curl -sS -X POST "$TANGERINE_URL/v1/webhook-endpoints" \
  -H "Authorization: Bearer $TANGERINE_KEY" -H "Content-Type: application/json" \
  -d '{"url": "https://pm.example.com/hooks/tangerine", "events": ["call.completed", "call.triaged", "work_order.created"]}'
```

The URL must point at a public host: loopback, link-local, private and single-label hostnames (and URLs with credentials) are rejected, and the host is resolved and checked again before every delivery. In production only `https` is accepted. Pause an endpoint without losing its delivery history, or change its `url` or `events`, with a PATCH:

```sh
curl -sS -X PATCH "$TANGERINE_URL/v1/webhook-endpoints/<endpointId>" \
  -H "Authorization: Bearer $TANGERINE_KEY" -H "Content-Type: application/json" \
  -d '{"active": false}'
```

Triage text from any channel (email, portal ticket). Same model, tools and validation as the post-call triage:

```sh
curl -sS -X POST "$TANGERINE_URL/v1/triage" \
  -H "Authorization: Bearer $TANGERINE_KEY" -H "Content-Type: application/json" \
  -d '{"propertyId": "<propertyId>", "text": "Unit 4B. Kitchen faucet has been dripping for a week, now there is water under the sink."}'
```

The response includes the triage classification, recommended action, citations, and confidence.
Raw model tool input is internal. It is not returned by this endpoint, call detail, or triage
webhooks. There is no read-by-ID route for standalone triages, so keep the response if you need
it later. Triages of calls are embedded in `GET /v1/calls/<callId>`.

## Webhooks

Events: `call.completed`, `call.triaged`, `conversation.completed`, `conversation.triaged`, `work_order.created`, `work_order.updated`, `work_order.note_added`, `work_order.unit_linked`, `office_message.created`, `lead.created`, `lead.updated`, `tour.booked`, `tour.rescheduled`, `tour.cancelled`, `tour.completed`, `tour.updated`. An endpoint receives only the events it lists, so existing subscriptions are unchanged. Each delivery is one POST with a JSON envelope `{ id, type, createdAt, data }`. The shapes are documented in the OpenAPI document as `WebhookEnvelope`, and the examples below are checked against those schemas in the test suite.

Tour events carry identifiers and timing, without names or contact details:

```json
{
  "id": "00000000-0000-4000-8000-000000000001",
  "type": "tour.booked",
  "createdAt": "2026-11-03T14:00:00.000Z",
  "data": {
    "tourId": "00000000-0000-4000-8000-000000000002",
    "propertyId": "00000000-0000-4000-8000-000000000003",
    "leadId": "00000000-0000-4000-8000-000000000004",
    "status": "booked",
    "startAt": "2026-11-04T15:00:00.000Z"
  }
}
```

```json
{
  "id": "00000000-0000-4000-8000-000000000005",
  "type": "tour.rescheduled",
  "createdAt": "2026-11-03T14:05:00.000Z",
  "data": {
    "tourId": "00000000-0000-4000-8000-000000000002",
    "propertyId": "00000000-0000-4000-8000-000000000003",
    "leadId": "00000000-0000-4000-8000-000000000004",
    "status": "booked",
    "startAt": "2026-11-04T16:00:00.000Z"
  }
}
```

```json
{
  "id": "00000000-0000-4000-8000-000000000006",
  "type": "tour.cancelled",
  "createdAt": "2026-11-03T14:10:00.000Z",
  "data": {
    "tourId": "00000000-0000-4000-8000-000000000002",
    "propertyId": "00000000-0000-4000-8000-000000000003",
    "leadId": "00000000-0000-4000-8000-000000000004",
    "status": "cancelled",
    "startAt": "2026-11-04T16:00:00.000Z"
  }
}
```

```json
{
  "id": "00000000-0000-4000-8000-000000000007",
  "type": "tour.completed",
  "createdAt": "2026-11-04T16:30:00.000Z",
  "data": {
    "tourId": "00000000-0000-4000-8000-000000000002",
    "propertyId": "00000000-0000-4000-8000-000000000003",
    "leadId": "00000000-0000-4000-8000-000000000004",
    "status": "completed",
    "startAt": "2026-11-04T16:00:00.000Z"
  }
}
```

```json
{
  "id": "00000000-0000-4000-8000-000000000008",
  "type": "tour.updated",
  "createdAt": "2026-11-04T16:30:00.000Z",
  "data": {
    "tourId": "00000000-0000-4000-8000-000000000002",
    "propertyId": "00000000-0000-4000-8000-000000000003",
    "leadId": "00000000-0000-4000-8000-000000000004",
    "status": "no_show",
    "startAt": "2026-11-04T16:00:00.000Z"
  }
}
```

Both lead events carry `{leadId, propertyId, status, lastActivityAt}` in `data`. They contain no contact details or notes. Fetch the lead with an authorized key for its full record.

```json
{
  "id": "00000000-0000-4000-8000-000000000001",
  "type": "lead.created",
  "createdAt": "2026-01-01T12:00:00.000Z",
  "data": {
    "leadId": "00000000-0000-4000-8000-000000000002",
    "propertyId": "00000000-0000-4000-8000-000000000003",
    "status": "new",
    "lastActivityAt": "2026-01-01T12:00:00.000Z"
  }
}
```

```json
{
  "id": "00000000-0000-4000-8000-000000000004",
  "type": "lead.updated",
  "createdAt": "2026-01-01T12:30:00.000Z",
  "data": {
    "leadId": "00000000-0000-4000-8000-000000000002",
    "propertyId": "00000000-0000-4000-8000-000000000003",
    "status": "contacted",
    "lastActivityAt": "2026-01-01T12:30:00.000Z"
  }
}
```

`office_message.created` carries identifiers and status only, not message text or contact information:

```json
{
  "id": "00000000-0000-4000-8000-000000000001",
  "type": "office_message.created",
  "createdAt": "2026-01-01T12:00:00.000Z",
  "data": {
    "messageId": "00000000-0000-4000-8000-000000000002",
    "propertyId": "00000000-0000-4000-8000-000000000003",
    "callId": "00000000-0000-4000-8000-000000000004",
    "conversationId": null,
    "kind": "custom",
    "identityStatus": "unverified",
    "createdAt": "2026-01-01T12:00:00.000Z"
  }
}
```

`call.completed`, sent when the call ends, before triage:

```json
{
  "id": "6f1d2c8e-7b7a-4c0e-9f3a-2d4b5e6f7a8b",
  "type": "call.completed",
  "createdAt": "2026-11-02T18:04:11.000Z",
  "data": {
    "call": {
      "id": "0b2a7c1e-3d4f-4a5b-8c6d-7e8f9a0b1c2d",
      "twilioCallSid": "CAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "provider": "twilio",
      "providerCallId": "CAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "channel": "voice",
      "propertyId": "a3c1e5f7-9b2d-4e6f-8a0c-1d3e5f7a9b2c",
      "residentId": null,
      "unitId": null,
      "fromNumber": "+15551234567",
      "toNumber": "+15550001000",
      "status": "completed",
      "startedAt": "2026-11-02T18:01:02.000Z",
      "endedAt": "2026-11-02T18:04:10.000Z",
      "durationSeconds": 188,
      "handoffReason": null
    }
  }
}
```

`call.triaged`, sent when the post-call triage finishes. `workOrder` is null when the triage created none (for example an informational call):

```json
{
  "id": "9e8d7c6b-5a4f-4e3d-9c2b-1a0f9e8d7c6b",
  "type": "call.triaged",
  "createdAt": "2026-11-02T18:04:40.000Z",
  "data": {
    "call": {
      "id": "0b2a7c1e-3d4f-4a5b-8c6d-7e8f9a0b1c2d",
      "twilioCallSid": "CAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "provider": "twilio",
      "providerCallId": "CAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "channel": "voice",
      "propertyId": "a3c1e5f7-9b2d-4e6f-8a0c-1d3e5f7a9b2c",
      "residentId": null,
      "unitId": null
    },
    "triage": {
      "id": "c4d5e6f7-a8b9-4c0d-9e1f-2a3b4c5d6e7f",
      "callId": "0b2a7c1e-3d4f-4a5b-8c6d-7e8f9a0b1c2d",
      "propertyId": "a3c1e5f7-9b2d-4e6f-8a0c-1d3e5f7a9b2c",
      "category": "plumbing",
      "urgency": "urgent",
      "responsibility": "landlord",
      "summary": "No hot water since last night.",
      "recommendedAction": "Dispatch a plumber to inspect the water heater.",
      "requiresVendor": true,
      "vendorTrade": "plumber",
      "citations": [
        {
          "documentId": "d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a",
          "chunkId": "e5f6a7b8-c9d0-4e1f-9a2b-3c4d5e6f7a8b",
          "quote": "The landlord repairs plumbing, heating and appliances supplied with the unit."
        }
      ],
      "confidence": 0.88,
      "model": "claude-opus-5-5",
      "createdAt": "2026-11-02T18:04:40.000Z"
    },
    "workOrder": {
      "id": "f0e1d2c3-b4a5-4968-8776-5544332211aa",
      "orgId": "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d",
      "propertyId": "a3c1e5f7-9b2d-4e6f-8a0c-1d3e5f7a9b2c",
      "unitId": null,
      "residentId": null,
      "callId": "0b2a7c1e-3d4f-4a5b-8c6d-7e8f9a0b1c2d",
      "triageId": "c4d5e6f7-a8b9-4c0d-9e1f-2a3b4c5d6e7f",
      "status": "open",
      "priority": "urgent",
      "category": "plumbing",
      "title": "Inspect water heater",
      "description": "No hot water since last night.\n\nRecommended: Dispatch a plumber to inspect the water heater.",
      "externalRef": null,
      "createdAt": "2026-11-02T18:04:40.000Z",
      "updatedAt": "2026-11-02T18:04:40.000Z"
    }
  }
}
```

A conversation's `fromNumber` is null only for web chat, which has no phone number.

`conversation.completed`, sent when a web chat or SMS conversation ends, before triage:

```json
{
  "id": "3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f",
  "type": "conversation.completed",
  "createdAt": "2026-11-02T18:04:11.000Z",
  "data": {
    "conversation": {
      "id": "6d7e8f9a-0b1c-4d2e-8f3a-4b5c6d7e8f9a",
      "twilioCallSid": null,
      "provider": "web",
      "providerCallId": "2f3a4b5c-6d7e-4f8a-9b0c-1d2e3f4a5b6c",
      "channel": "web_chat",
      "propertyId": "a3c1e5f7-9b2d-4e6f-8a0c-1d3e5f7a9b2c",
      "residentId": null,
      "unitId": null,
      "fromNumber": null,
      "toNumber": null,
      "status": "completed",
      "startedAt": "2026-11-02T17:45:00.000Z",
      "endedAt": "2026-11-02T18:04:10.000Z",
      "durationSeconds": 1150,
      "handoffReason": null
    }
  }
}
```

`conversation.triaged`, sent when the post-conversation triage finishes. `workOrder` is null when the triage created none:

```json
{
  "id": "4d5e6f7a-8b9c-4d0e-8f2a-3b4c5d6e7f8a",
  "type": "conversation.triaged",
  "createdAt": "2026-11-02T18:04:40.000Z",
  "data": {
    "conversation": {
      "id": "6d7e8f9a-0b1c-4d2e-8f3a-4b5c6d7e8f9a",
      "twilioCallSid": null,
      "provider": "web",
      "providerCallId": "2f3a4b5c-6d7e-4f8a-9b0c-1d2e3f4a5b6c",
      "channel": "web_chat",
      "propertyId": "a3c1e5f7-9b2d-4e6f-8a0c-1d3e5f7a9b2c",
      "residentId": null,
      "unitId": null
    },
    "triage": {
      "id": "c4d5e6f7-a8b9-4c0d-9e1f-2a3b4c5d6e7f",
      "callId": "6d7e8f9a-0b1c-4d2e-8f3a-4b5c6d7e8f9a",
      "propertyId": "a3c1e5f7-9b2d-4e6f-8a0c-1d3e5f7a9b2c",
      "category": "plumbing",
      "urgency": "routine",
      "responsibility": "landlord",
      "summary": "Kitchen faucet drips.",
      "recommendedAction": "Ask the resident to describe the leak.",
      "requiresVendor": false,
      "vendorTrade": null,
      "citations": [],
      "confidence": 0.7,
      "model": "claude-opus-5-5",
      "createdAt": "2026-11-02T18:04:40.000Z"
    },
    "workOrder": null
  }
}
```

`work_order.created`, sent for every new work order whether it came from triage, from the agent during the call, or from `POST /v1/work-orders`:

```json
{
  "id": "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
  "type": "work_order.created",
  "createdAt": "2026-11-02T18:04:40.000Z",
  "data": {
    "workOrder": {
      "id": "f0e1d2c3-b4a5-4968-8776-5544332211aa",
      "orgId": "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d",
      "propertyId": "a3c1e5f7-9b2d-4e6f-8a0c-1d3e5f7a9b2c",
      "unitId": null,
      "residentId": null,
      "callId": null,
      "triageId": null,
      "status": "open",
      "priority": "routine",
      "category": "plumbing",
      "title": "Dripping faucet",
      "description": "Kitchen sink drips",
      "externalRef": null,
      "createdAt": "2026-11-02T18:04:40.000Z",
      "updatedAt": "2026-11-02T18:04:40.000Z"
    }
  }
}
```

`work_order.note_added`, sent when a caller adds information to an open request on their unit during a call (the voice agent's `add_work_order_note`, or a callback request on a noted request), or when an operator creates a note. Voice notes are appended to the work order description before the event is emitted. Operator notes leave the description unchanged and have a null `callId`:

```json
{
  "id": "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
  "type": "work_order.note_added",
  "createdAt": "2026-11-03T14:20:05.000Z",
  "data": {
    "workOrder": {
      "id": "f0e1d2c3-b4a5-4968-8776-5544332211aa",
      "orgId": "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d",
      "propertyId": "a3c1e5f7-9b2d-4e6f-8a0c-1d3e5f7a9b2c",
      "unitId": "b4c5d6e7-f8a9-4b0c-8d1e-2f3a4b5c6d7e",
      "residentId": "c5d6e7f8-a9b0-4c1d-9e2f-3a4b5c6d7e8f",
      "callId": "0b2a7c1e-3d4f-4a5b-8c6d-7e8f9a0b1c2d",
      "triageId": null,
      "status": "open",
      "priority": "routine",
      "category": "hvac",
      "title": "Repair bathroom exhaust fan",
      "description": "Fan stopped working.\n\nCaller note (Nov 3, 2026, 9:20 AM): Mildew is starting because steam does not clear.",
      "externalRef": null,
      "createdAt": "2026-11-02T18:04:40.000Z",
      "updatedAt": "2026-11-03T14:20:05.000Z"
    },
    "note": {
      "id": "d6e7f8a9-b0c1-4d2e-8f3a-4b5c6d7e8f9a",
      "workOrderId": "f0e1d2c3-b4a5-4968-8776-5544332211aa",
      "callId": "1c3b8d2f-4e5a-4b6c-9d7e-8f9a0b1c2d3e",
      "body": "Mildew is starting because steam does not clear.",
      "createdAt": "2026-11-03T14:20:05.000Z"
    }
  }
}
```

`work_order.unit_linked`, sent when an order the agent filed before the caller was confirmed (an emergency logged first, or a request attributed by caller ID) is linked to the unit and resident that `lookup_resident` then confirmed. It follows that order's `work_order.created`, which had `unitId` null or, for a caller-ID attribution, the attributed unit:

```json
{
  "id": "3c4d5e6f-7a8b-4c9d-8e0f-2a3b4c5d6e7f",
  "type": "work_order.unit_linked",
  "createdAt": "2026-11-03T02:11:09.000Z",
  "data": {
    "workOrder": {
      "id": "e1f2a3b4-c5d6-4e7f-8a9b-0c1d2e3f4a5b",
      "orgId": "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d",
      "propertyId": "a3c1e5f7-9b2d-4e6f-8a0c-1d3e5f7a9b2c",
      "unitId": "b4c5d6e7-f8a9-4b0c-8d1e-2f3a4b5c6d7e",
      "residentId": "c5d6e7f8-a9b0-4c1d-9e2f-3a4b5c6d7e8f",
      "callId": "2d4c9e3a-5f6b-4c7d-8e9f-0a1b2c3d4e5f",
      "triageId": null,
      "status": "open",
      "priority": "emergency",
      "category": "safety",
      "title": "Emergency reported by phone",
      "description": "Gas smell in the kitchen.",
      "externalRef": null,
      "createdAt": "2026-11-03T02:10:51.000Z",
      "updatedAt": "2026-11-03T02:11:09.000Z"
    }
  }
}
```

`work_order.updated` is sent when a work order's status actually changes through the API or a PMS sync, with `changed` containing `status`, and when the voice agent escalates an order, reclassifies it or attaches the resident verified later in the call, or a repeated escalation adds the confirmed callback number or caller-stated identity to the description, or a transfer check finds an emergency again, with `changed` naming the fields that were rewritten:

```json
{
  "id": "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b",
  "type": "work_order.updated",
  "createdAt": "2026-11-03T16:02:00.000Z",
  "data": {
    "workOrder": {
      "id": "f0e1d2c3-b4a5-4968-8776-5544332211aa",
      "orgId": "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d",
      "propertyId": "a3c1e5f7-9b2d-4e6f-8a0c-1d3e5f7a9b2c",
      "unitId": null,
      "residentId": null,
      "callId": null,
      "triageId": null,
      "status": "assigned",
      "priority": "routine",
      "category": "plumbing",
      "title": "Dripping faucet",
      "description": "Kitchen sink drips",
      "externalRef": "WO-20481",
      "createdAt": "2026-11-02T18:04:40.000Z",
      "updatedAt": "2026-11-03T16:02:00.000Z"
    },
    "changed": ["status"]
  }
}
```

Headers: `Content-Type: application/json`, `X-Tangerine-Event` (the type), `X-Tangerine-Delivery` (the id, stable across retries; use it to dedupe), `X-Tangerine-Signature`.

Respond with any 2xx within 10 seconds. Anything else, including redirects, is retried with backoff: 30s, 1m, 5m, 15m, 1h, 3h, 6h (8 attempts in all, about 10.5 hours), then the delivery is marked `failed`. Deliveries and their last error are visible in the API. `PATCH /v1/webhook-endpoints/<id>` with `{"active": false}` pauses an endpoint: pending deliveries wait and no new ones are created until it is set back to `true`.

The signature is `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" with the endpoint secret>`. Verify it against the raw request bytes, before parsing JSON, and reject timestamps older than a few minutes:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyTangerine(secret, rawBody, header, toleranceSeconds = 300) {
  const parts = Object.fromEntries(
    header.split(",").map((kv) => kv.split("=").map((s) => s.trim())),
  );
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - t) > toleranceSeconds) return false;
  // Node's hex decoder stops at the first non-hex character; without this check a 64-character
  // non-hex v1 decodes short and timingSafeEqual throws instead of returning false.
  if (!/^[0-9a-f]{64}$/i.test(parts.v1)) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(parts.v1, "hex"));
}
```

The reference implementation is `src/webhooks/sign.ts`.
# Resident imports

Creating residents and submitting import rows require an organization-wide API key or a console session. Property-scoped API keys receive the same 403 response for both operations, regardless of phone number. Scoped keys may read import results attributable to their allowed properties and current residents, plus redacted results for those properties. Failed rows and legacy rows without a known property are omitted because their resident cannot be verified.

Deleting a resident or property also requires an organization-wide key because deletion can redact unowned import failures or clear references in other properties.

Property-scoped keys can use authorized property, unit, resident, document, call, work order, note and property-specific triage operations. Records without a verifiable property association are excluded. Event feeds, event streams, webhook and PMS administration, widget key administration, organization administration, and other organization-wide operations require an organization-wide key because their records or effects cannot be limited reliably to properties. Organization-wide policy text can appear in property-attributed records.

A property-scoped key is minted by the local operator with `tangerine apikey create --property-ids <id,id>` or the stdio MCP tool `apikey_create` with `property-ids` (a comma-separated string or an array), or through `POST /v1/api-keys` on the managed-private listener with `propertyIds` under a signed control-plane assertion. Minting is not available on the public API or over HTTP MCP, and a property-scoped key cannot mint keys (403). Duplicate ids are removed. An empty list is refused with 422 and never mints an organization-wide key. Every id must name a property of the key's organization: an id from another organization and an id that does not exist get the same 422 `validation_error`, `property-ids must name properties of this organization`, which does not say which id failed. The mint response includes `propertyIds` only for a property-scoped key, so an organization-wide mint returns the same fields as before. The key list includes `propertyIds` for every key, null for an organization-wide key.

Deleting a property leaves its id in every key's list. The key keeps its remaining properties; a key whose properties are all deleted sees no property records and still sees shared company-wide documents, like any property-scoped key. A key's list is never cleared or set to null, so deletion never makes a key organization-wide.

Scoped call responses omit unit and resident identity links, and scoped work order responses omit unit, resident, call and triage links, because those linked records can move or belong to a different property. Legacy notes without a verifiable source are omitted.

`POST /v1/resident-imports/{importId}/rows` accepts `{ "rows": [...] }`, where `importId` is a client-generated UUID. Each row contains `rowKey` (a stable nonempty string of at most 200 characters), `propertyId`, `unitId`, `name`, `phone` and optional nullable `email`. IDs are UUIDs, the phone is E.164, and name is trimmed and limited to 200 characters. Each request accepts 1 to 100 distinct row keys; an import accepts at most 1,000 distinct keys. Select existing property and unit IDs explicitly; the unit must belong to the property and organization.

The POST response is `{ "items": [{ "rowKey": "...", "status": "created" | "matched" | "failed", "residentId": "uuid" | null, "error": "message" | null, "allowedEvents": ["retry" | "replay"], "refusalReason": null | { "code": "write_unavailable" | "import_redacted", "message": "..." } }] }`. For an organization-wide key with write scope, `allowedEvents` indicates whether an unchanged row can be retried or replayed. It is empty when the import is redacted. Property-scoped or read-only keys always receive an empty list and `write_unavailable`, without exposing hidden rows. `refusalReason` is otherwise `import_redacted` for a redacted import, or null. Actual submission still requires the original row data and must pass all existing validation. `GET /v1/resident-imports/{importId}` returns the same items plus a `redacted` boolean, true when any visible result has been redacted. An empty or unredacted import returns `redacted: false`. Scoped keys see only their authorized results, so their flag does not disclose hidden rows. Row order is not guaranteed for GET. Keep the import ID and row keys to recover after refresh. A request commits as one transaction, including each result and its resident creation. Retrying the same key and data replays successful results and retries failed rows; changing data for a recorded key returns 409. Concurrent retries serialize. A caller must use a new key for corrected data and reconcile the old failure separately.

Matching searches all resident phone records in the organization, including additional phones. Multiple matches fail; a single match succeeds only if the name and unit match and any supplied email matches. Existing residents and their phone records are never changed by import. A new phone creates a resident and its primary phone through the existing database trigger, making that resident available to the existing caller recognition flow. Results contain IDs and errors but not input rows; no CSV parsing, preview, job completion marker, or expiry is provided by this API.

Deleting a resident preserves linked import outcomes and counts while redacting their row keys, request hashes, resident IDs, and errors. It also conservatively redacts all failed import rows in the organization, including rows unrelated to that resident, because failed rows do not identify which residents they concern. Imports containing redacted rows cannot be retried. Submission returns HTTP 409 with `{"error":{"code":"import_redacted","message":"This import was redacted. Start a new import."}}`; start a new import after reconciling the remaining rows.

`PATCH /v1/properties/{id}/units/{unitId}` accepts `{ "label": "..." }` and returns the unit. It returns 404 for a property or unit outside the organization and 409 for a duplicate label in the property.

# Internal usage repair pagination

`GET /internal/usage` is authenticated with `INTERNAL_API_TOKEN`, not a public `/v1` endpoint. The `limit` defaults to 500 and is capped at 500. Without `repairAfter`, it returns up to `limit` of the newest eligible calls from the hour at or before the cursor, together with the forward page, and does not include `repairNextCursor`. Without a cursor there are no repair rows.

To page the entire repair window, send `repairAfter=` with the original `cursor`. Repair rows are selected by the original update-time window and paged oldest first by `(endedAt, callId)`. The response merges each repair page with the forward page and sorts the result by `(updatedAt, callId)`. It adds `repairNextCursor`: if it is non-null, repeat the request with the same original `cursor` and the returned value as `repairAfter` until it is null. Each response also contains its usual forward page and `nextCursor`; deduplicate calls by `callId`, and finish repair pagination against the original cursor before advancing it. `limit` applies separately to the repair and forward pages, so a response can contain up to twice that number of rows. A nonempty malformed `repairAfter`, or any `repairAfter` supplied without `cursor`, returns 400.

The repair window is a moving-data query, not a snapshot. A call committed behind an already-consumed repair page requires another complete sweep while its `updatedAt` remains within the cursor's one-hour overlap. The cursor does not track database commit time, so a late row can already be outside the overlap when it commits.
