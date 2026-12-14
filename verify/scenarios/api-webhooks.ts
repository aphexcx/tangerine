import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { PUBLIC_HOST } from "../lib/cell.js";
import { WEBHOOK_HOST } from "../lib/fakes-tls.js";
import type { Scenario } from "../lib/scenario.js";

type Endpoint = {
  id: string;
  orgId: string;
  url: string;
  events: string[];
  active: boolean;
  createdAt: string;
  secret?: string;
};
type Delivery = {
  id: string;
  endpointId: string;
  orgId: string;
  eventType: string;
  payload: Record<string, unknown>;
  status: string;
  attempts: number;
  lastError: string | null;
  lastStatusCode: number | null;
  deliveredAt: string | null;
};

const UNKNOWN = "00000000-0000-4000-8000-0000000000ff";
const SECRET = /^whsec_[A-Za-z0-9_-]{43}$/;

export const apiWebhooks: Scenario = {
  name: "api-webhooks",
  summary:
    "An operator subscribes, lists, pauses, repoints and deletes webhook endpoints and reads their deliveries through HTTP and MCP; the signing secret appears only in the create reply, a lead event is delivered over HTTPS to the active subscriber and not to a paused one subscribed to the same event, unsafe URLs and invalid input are refused the same way on both transports, read-only and property-scoped keys cannot manage endpoints, another tenant sees nothing, and an idempotent create replays the same endpoint; deleting the endpoint redacts its stored reply, so a retry with the same key is refused and the secret is gone.",
  proves: [
    "api.webhook.create",
    "mcp.webhook.create",
    "api.webhook.list",
    "mcp.webhook.list",
    "api.webhook.update",
    "mcp.webhook.update",
    "api.webhook.delete",
    "mcp.webhook.delete",
    "api.webhook.deliveries",
    "mcp.webhook.deliveries",
  ],
  line: { kind: "legacy" },
  receivesWebhooks: true,
  async run({ cell, world, observe }) {
    const home = world.propertyId;
    const other = JSON.parse(await cell.cli(["org", "create", "--name", "Birch Lane Rentals"])) as {
      orgId: string;
      apiKey: string;
    };
    const as = async (
      key: string,
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      const response = await fetch(`${cell.url}/v1${path}`, {
        method,
        headers: {
          host: PUBLIC_HOST,
          authorization: `Bearer ${key}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null };
    };
    const httpError = (reply: { status: number; body: unknown }) => {
      const error = (
        reply.body as {
          error?: { code: string; message: string; details?: { path: (string | number)[] }[] };
        } | null
      )?.error;
      return {
        status: reply.status,
        code: error?.code ?? null,
        message: error?.message ?? null,
        fields: error?.details?.map((d) => d.path.join(".")) ?? null,
      };
    };
    const key = async (name: string, scopes: string, propertyIds?: string) =>
      (
        JSON.parse(
          await cell.cli([
            "apikey",
            "create",
            "--org",
            world.orgId,
            "--name",
            name,
            "--scopes",
            scopes,
            ...(propertyIds ? ["--property-ids", propertyIds] : []),
          ]),
        ) as { apiKey: string }
      ).apiKey;
    const withoutSecret = ({ secret, ...rest }: Endpoint) => ({
      ...rest,
      secret: typeof secret === "string" && SECRET.test(secret) ? "whsec" : "missing",
    });
    const endpointsIn = (orgId: string) =>
      cell
        .query<{ url: string; active: number }>(
          "select url, active from webhook_endpoints where org_id = ? order by url",
          orgId,
        )
        .map((row) => [row.url, row.active]);

    const hookUrl = `https://${WEBHOOK_HOST}:4443/webhooks/leads`;
    const toursUrl = "https://webhooks.example.invalid/tours";
    const leadsHook = (await as(cell.apiKey, "POST", "/webhook-endpoints", {
      url: hookUrl,
      events: ["lead.created"],
    })) as { status: number; body: Endpoint };
    const toursHook = await cell.mcp<Endpoint>("webhook_create", {
      url: toursUrl,
      events: ["lead.created", "tour.booked"],
    });
    const created = {
      leads: [
        leadsHook.status,
        withoutSecret(leadsHook.body).secret,
        leadsHook.body.orgId === world.orgId,
        leadsHook.body.url === hookUrl,
        leadsHook.body.events,
        leadsHook.body.active,
      ],
      tours: [
        withoutSecret(toursHook).secret,
        toursHook.orgId === world.orgId,
        toursHook.url,
        toursHook.events,
        toursHook.active,
      ],
      distinctSecrets: leadsHook.body.secret !== toursHook.secret,
    };

    const listHttp = await cell.api<{ items: Endpoint[] }>("GET", "/webhook-endpoints");
    const listMcp = await cell.mcp<{ items: Endpoint[] }>("webhook_list", {});
    assert.deepEqual(listHttp, listMcp);
    const listed = {
      ids: listHttp.items.map(({ id }) =>
        id === leadsHook.body.id ? "leads" : id === toursHook.id ? "tours" : "other",
      ),
      secretFields: listHttp.items.filter((item) => "secret" in item).length,
    };

    const paused = await as(cell.apiKey, "PATCH", `/webhook-endpoints/${toursHook.id}`, {
      active: false,
    });
    const widened = await cell.mcp<Endpoint>("webhook_update", {
      id: leadsHook.body.id,
      events: ["lead.created", "lead.updated"],
    });
    const updated = {
      paused: [
        paused.status,
        (paused.body as Endpoint).active,
        "secret" in (paused.body as Endpoint),
      ],
      widened: [widened.events, widened.active, "secret" in widened],
      reread: (await cell.mcp<{ items: Endpoint[] }>("webhook_list", {})).items.map((item) => [
        item.id === leadsHook.body.id ? "leads" : "tours",
        item.events,
        item.active,
      ]),
    };

    const refusals = {
      httpUrlHttp: httpError(
        await as(cell.apiKey, "POST", "/webhook-endpoints", {
          url: "http://hooks.maplecourt.example/x",
          events: ["lead.created"],
        }),
      ),
      httpUrlMcp: await cell.mcpRejection(
        "webhook_create",
        { url: "http://hooks.maplecourt.example/x", events: ["lead.created"] },
        cell.apiKey,
        { message: true },
      ),
      localHttp: httpError(
        await as(cell.apiKey, "POST", "/webhook-endpoints", {
          url: "https://localhost/x",
          events: ["lead.created"],
        }),
      ),
      localMcp: await cell.mcpRejection(
        "webhook_create",
        { url: "https://localhost/x", events: ["lead.created"] },
        cell.apiKey,
        { message: true },
      ),
      credentialsHttp: httpError(
        await as(cell.apiKey, "PATCH", `/webhook-endpoints/${toursHook.id}`, {
          url: "https://user:pass@hooks.maplecourt.example/x",
        }),
      ),
      credentialsMcp: await cell.mcpRejection(
        "webhook_update",
        { id: toursHook.id, url: "https://user:pass@hooks.maplecourt.example/x" },
        cell.apiKey,
        { message: true },
      ),
      noEventsHttp: httpError(
        await as(cell.apiKey, "POST", "/webhook-endpoints", { url: toursUrl, events: [] }),
      ),
      noEventsMcp: await cell.mcpRejection("webhook_create", { url: toursUrl, events: [] }),
      unknownEventHttp: httpError(
        await as(cell.apiKey, "POST", "/webhook-endpoints", {
          url: toursUrl,
          events: ["lead.deleted"],
        }),
      ),
      unknownEventMcp: await cell.mcpRejection("webhook_create", {
        url: toursUrl,
        events: ["lead.deleted"],
      }),
      emptyUpdateHttp: httpError(
        await as(cell.apiKey, "PATCH", `/webhook-endpoints/${toursHook.id}`, {}),
      ),
      emptyUpdateMcp: await cell.mcpRejection("webhook_update", { id: toursHook.id }),
      unknownUpdateHttp: httpError(
        await as(cell.apiKey, "PATCH", `/webhook-endpoints/${UNKNOWN}`, { active: true }),
      ),
      unknownUpdateMcp: await cell.mcpRejection(
        "webhook_update",
        { id: UNKNOWN, active: true },
        cell.apiKey,
        { message: true },
      ),
    };

    const lead = await cell.api<{ id: string }>("POST", "/leads", {
      propertyId: home,
      name: "Dana Whitfield",
      phone: "+15555550111",
    });
    const readDeliveries = () => cell.api<{ items: Delivery[] }>("GET", "/webhook-deliveries");
    let deliveries = await readDeliveries();
    const deadline = Date.now() + 20_000;
    while (
      (deliveries.items.length === 0 ||
        deliveries.items.some(({ status }) => status === "pending")) &&
      Date.now() < deadline
    ) {
      await setTimeout(100);
      deliveries = await readDeliveries();
    }
    const byEndpointMcp = await cell.mcp<{ items: Delivery[] }>("webhook_deliveries", {
      endpointId: leadsHook.body.id,
    });
    const deliveredHttp = await cell.api<{ items: Delivery[] }>(
      "GET",
      "/webhook-deliveries?status=delivered",
    );
    const failedMcp = await cell.mcp<{ items: Delivery[] }>("webhook_deliveries", {
      status: "failed",
    });
    const pausedMcp = await cell.mcp<{ items: Delivery[] }>("webhook_deliveries", {
      endpointId: toursHook.id,
    });
    assert.deepEqual(byEndpointMcp, deliveries);
    assert.deepEqual(deliveredHttp, deliveries);
    const deliveryView = deliveries.items.map((d) => [
      d.endpointId === leadsHook.body.id,
      d.orgId === world.orgId,
      d.eventType,
      d.status,
      d.attempts,
      d.lastError,
      d.lastStatusCode,
      d.deliveredAt !== null,
      d.payload.leadId === lead.id,
      d.payload.propertyId === home,
      d.payload.status,
    ]);
    const stateResponse = await fetch(`${cell.harness.fakesUrl}/__verify/state`, {
      headers: { "x-verify-token": cell.harness.controlToken },
    });
    const { journal } = (await stateResponse.json()) as {
      journal: { service: string; method: string; path: string; outcome: string }[];
    };
    const received = journal
      .filter(({ service }) => service === "webhook")
      .map(({ method, path, outcome }) => [method, path, outcome]);
    const filters = { failed: failedMcp.items.length, paused: pausedMcp.items.length };

    const reader = await key("Integrations auditor", "read");
    const writer = await key("Integrations desk", "read,write");
    const scopedKey = await key("Maple Court desk", "read,write,admin", home);
    const readerView = {
      list: (await as(reader, "GET", "/webhook-endpoints")).status,
      deliveries: (await cell.mcp<{ items: Delivery[] }>("webhook_deliveries", {}, reader)).items
        .length,
    };
    const changes = async (k: string) => ({
      createHttp: httpError(
        await as(k, "POST", "/webhook-endpoints", { url: toursUrl, events: ["lead.created"] }),
      ),
      createMcp: await cell.mcpRejection(
        "webhook_create",
        { url: toursUrl, events: ["lead.created"] },
        k,
        { message: true },
      ),
      updateHttp: httpError(
        await as(k, "PATCH", `/webhook-endpoints/${toursHook.id}`, { active: true }),
      ),
      updateMcp: await cell.mcpRejection("webhook_update", { id: toursHook.id, active: true }, k, {
        message: true,
      }),
      deleteHttp: httpError(await as(k, "DELETE", `/webhook-endpoints/${toursHook.id}`)),
      deleteMcp: await cell.mcpRejection("webhook_delete", { id: toursHook.id }, k, {
        message: true,
      }),
    });
    const readOnly = await changes(reader);
    const writerDelete = {
      http: httpError(await as(writer, "DELETE", `/webhook-endpoints/${toursHook.id}`)),
      mcp: await cell.mcpRejection("webhook_delete", { id: toursHook.id }, writer, {
        message: true,
      }),
    };
    const scoped = {
      listHttp: httpError(await as(scopedKey, "GET", "/webhook-endpoints")),
      listMcp: await cell.mcpRejection("webhook_list", {}, scopedKey, { message: true }),
      deliveriesHttp: httpError(await as(scopedKey, "GET", "/webhook-deliveries")),
      deliveriesMcp: await cell.mcpRejection("webhook_deliveries", {}, scopedKey, {
        message: true,
      }),
      ...(await changes(scopedKey)),
    };
    const foreign = {
      list: [
        (await as(other.apiKey, "GET", "/webhook-endpoints")).body,
        await cell.mcp("webhook_list", {}, other.apiKey),
      ],
      deliveries: [
        (await as(other.apiKey, "GET", "/webhook-deliveries")).body,
        await cell.mcp("webhook_deliveries", {}, other.apiKey),
      ],
      updateHttp: httpError(
        await as(other.apiKey, "PATCH", `/webhook-endpoints/${toursHook.id}`, { active: true }),
      ),
      updateMcp: await cell.mcpRejection(
        "webhook_update",
        { id: toursHook.id, active: true },
        other.apiKey,
        { message: true },
      ),
      deleteHttp: httpError(await as(other.apiKey, "DELETE", `/webhook-endpoints/${toursHook.id}`)),
      deleteMcp: await cell.mcpRejection("webhook_delete", { id: toursHook.id }, other.apiKey, {
        message: true,
      }),
    };
    const afterRefusals = endpointsIn(world.orgId);

    const keyed = (body: unknown, idem: string) =>
      as(cell.apiKey, "POST", "/webhook-endpoints", body, { "idempotency-key": idem });
    const officeHook = {
      url: "https://webhooks.example.invalid/office",
      events: ["office_message.created"],
    };
    const firstKeyed = await keyed(officeHook, "hook-office");
    const againKeyed = await keyed(officeHook, "hook-office");
    const againMcp = await cell.mcp<Endpoint>("webhook_create", {
      ...officeHook,
      idempotencyKey: "hook-office",
    });
    const reusedHttp = httpError(
      await keyed({ ...officeHook, events: ["lead.created"] }, "hook-office"),
    );
    const reusedMcp = await cell.mcpRejection(
      "webhook_create",
      { ...officeHook, events: ["lead.created"], idempotencyKey: "hook-office" },
      cell.apiKey,
      { message: true },
    );
    const idempotency = {
      retried: [
        firstKeyed.status,
        againKeyed.status,
        JSON.stringify(againKeyed.body) === JSON.stringify(firstKeyed.body),
        JSON.stringify(againMcp) === JSON.stringify(firstKeyed.body),
      ],
      rows: endpointsIn(world.orgId).filter(([url]) => url === officeHook.url).length,
      reusedHttp,
      reusedMcp,
    };

    const storedSecret = () =>
      cell
        .query<{ response: string }>(
          "select response from idempotency_keys where org_id = ? and key = 'hook-office'",
          world.orgId,
        )
        .map(({ response }) => {
          const stored = JSON.parse(response) as { secret?: unknown } | null;
          return typeof stored?.secret === "string" && SECRET.test(stored.secret)
            ? "secret in clear"
            : "no secret";
        });
    const officeId = (firstKeyed.body as Endpoint).id;
    const storedBeforeDelete = storedSecret();
    const officeRemoved = (await as(cell.apiKey, "DELETE", `/webhook-endpoints/${officeId}`))
      .status;
    const afterDelete = await keyed(officeHook, "hook-office");
    const storedReply = {
      storedBeforeDelete,
      officeRemoved,
      replayAfterDelete: [
        afterDelete.status,
        JSON.stringify(afterDelete.body) === JSON.stringify(firstKeyed.body),
      ],
      storedAfterDelete: storedSecret(),
      officeRows: endpointsIn(world.orgId).filter(([url]) => url === officeHook.url).length,
    };
    assert.deepEqual(storedReply, {
      storedBeforeDelete: ["secret in clear"],
      officeRemoved: 204,
      replayAfterDelete: [422, false],
      storedAfterDelete: ["no secret"],
      officeRows: 0,
    });

    const removedHttp = await as(cell.apiKey, "DELETE", `/webhook-endpoints/${leadsHook.body.id}`);
    const removedMcp = await cell.mcp("webhook_delete", { id: toursHook.id });
    const gone = {
      deliveries: (await readDeliveries()).items.length,
      againHttp: httpError(
        await as(cell.apiKey, "DELETE", `/webhook-endpoints/${leadsHook.body.id}`),
      ),
      againMcp: await cell.mcpRejection("webhook_delete", { id: toursHook.id }, cell.apiKey, {
        message: true,
      }),
      endpoints: endpointsIn(world.orgId),
      foreignEndpoints: endpointsIn(other.orgId),
    };

    const refused = (status: number, code: string, message: string) => ({
      http: { status, code, message, fields: null },
      mcp: { rpc: -32000, code, status, fields: null, message: `MCP error -32000: ${message}` },
    });
    const invalid = (fields: string[], message?: string) => ({
      http: {
        status: 422,
        code: "validation_error",
        message: message ?? "invalid request body",
        fields,
      },
      mcp: {
        rpc: -32602,
        code: "validation_error",
        status: null,
        fields,
        ...(message ? { message: `MCP error -32602: ${message}` } : {}),
      },
    });
    const pair = (name: string, expected: { http: unknown; mcp: unknown }) => ({
      [`${name}Http`]: expected.http,
      [`${name}Mcp`]: expected.mcp,
    });
    const endpointNotFound = refused(404, "not_found", "webhook endpoint not found");
    const notAuthorized = refused(403, "forbidden", "API key is not authorized for this property");
    const empty = { items: [], nextCursor: null };
    assert.deepEqual(created, {
      leads: [201, "whsec", true, true, ["lead.created"], true],
      tours: ["whsec", true, toursUrl, ["lead.created", "tour.booked"], true],
      distinctSecrets: true,
    });
    assert.deepEqual(listed, { ids: ["tours", "leads"], secretFields: 0 });
    assert.deepEqual(updated, {
      paused: [200, false, false],
      widened: [["lead.created", "lead.updated"], true, false],
      reread: [
        ["tours", ["lead.created", "tour.booked"], false],
        ["leads", ["lead.created", "lead.updated"], true],
      ],
    });
    assert.deepEqual(refusals, {
      ...pair("httpUrl", invalid(["url"], "url must use https")),
      ...pair("local", invalid(["url"], "url host must be a public hostname or address")),
      ...pair("credentials", invalid(["url"], "url must not include credentials")),
      ...pair("noEvents", invalid(["events"])),
      ...pair("unknownEvent", invalid(["events.0"])),
      ...pair("emptyUpdate", invalid([""])),
      ...pair("unknownUpdate", endpointNotFound),
    });
    assert.deepEqual(deliveryView, [
      [true, true, "lead.created", "delivered", 1, null, 200, true, true, true, "new"],
    ]);
    assert.deepEqual(received, [["POST", "/webhooks/leads", "served"]]);
    assert.deepEqual(filters, { failed: 0, paused: 0 });
    assert.deepEqual(readerView, { list: 200, deliveries: 1 });
    const denied = (operation: string, scope: string, has: string) =>
      refused(403, "scope_denied", `${operation} requires the ${scope} scope; this key has ${has}`);
    assert.deepEqual(readOnly, {
      ...pair("create", denied("webhook.create", "write", "read")),
      ...pair("update", denied("webhook.update", "write", "read")),
      ...pair("delete", denied("webhook.delete", "admin", "read")),
    });
    assert.deepEqual(writerDelete, denied("webhook.delete", "admin", "read, write"));
    assert.deepEqual(scoped, {
      ...pair("list", notAuthorized),
      ...pair("deliveries", notAuthorized),
      ...pair("create", notAuthorized),
      ...pair("update", notAuthorized),
      ...pair("delete", notAuthorized),
    });
    assert.deepEqual(foreign, {
      list: [empty, empty],
      deliveries: [empty, empty],
      ...pair("update", endpointNotFound),
      ...pair("delete", endpointNotFound),
    });
    assert.deepEqual(afterRefusals, [
      [hookUrl, 1],
      [toursUrl, 0],
    ]);
    const keyReused = refused(
      422,
      "idempotency_key_reused",
      "this idempotency key was used for a different request",
    );
    assert.deepEqual(idempotency, {
      retried: [201, 201, true, true],
      rows: 1,
      reusedHttp: keyReused.http,
      reusedMcp: keyReused.mcp,
    });
    assert.deepEqual(
      { removedHttp, removedMcp, gone },
      {
        removedHttp: { status: 204, body: null },
        removedMcp: null,
        gone: {
          deliveries: 0,
          againHttp: endpointNotFound.http,
          againMcp: endpointNotFound.mcp,
          endpoints: [],
          foreignEndpoints: [],
        },
      },
    );
    observe("webhooks", {
      created,
      listed,
      updated,
      refusals,
      deliveryView,
      received,
      filters,
      readerView,
      readOnly,
      writerDelete,
      scoped,
      foreign,
      afterRefusals,
      idempotency,
      storedReply,
      deleted: { removedHttp, removedMcp, gone },
    });
  },
};
