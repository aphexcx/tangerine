import assert from "node:assert/strict";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type Contact = {
  id: string;
  orgId: string;
  propertyId: string | null;
  name: string;
  email: string;
  phone: string | null;
  kinds: string[];
  digest: boolean;
  confirmationState: string;
  createdAt: string;
  updatedAt: string;
};

type Settings = {
  propertyId: string;
  digestEnabled: boolean;
  digestHour: number;
  skipEmpty: boolean;
};

type Delivery = {
  id: string;
  propertyId: string;
  contactId: string;
  channel: string;
  kind: string;
  recipient: string;
  status: string;
  attempts: number;
  lastError: string | null;
};

const byName = (items: Contact[]) => [...items].sort((a, b) => a.name.localeCompare(b.name));
const WINDOW = "from=2000-01-01T00:00:00.000Z&to=2100-01-01T00:00:00.000Z";

export const apiNotifications: Scenario = {
  name: "api-notifications",
  summary:
    "An operator manages notification contacts and property notification settings through HTTP and MCP, queues a test notification, and reads the delivery back; validation and read-only refusals match on both transports, and neither another tenant nor a key for another property can see or change any of it.",
  proves: [
    "api.notification-contact.list",
    "mcp.notification-contact.list",
    "api.notification-contact.create",
    "mcp.notification-contact.create",
    "api.notification-contact.update",
    "mcp.notification-contact.update",
    "api.notification-contact.delete",
    "mcp.notification-contact.delete",
    "api.notification-settings.get",
    "mcp.notification-settings.get",
    "api.notification-settings.put",
    "mcp.notification-settings.put",
    "api.notification-delivery.list",
    "mcp.notification-delivery.list",
    "api.notification-contact.test",
    "mcp.notification-contact.test",
  ],
  line: { kind: "legacy" },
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
          error?: {
            code: string;
            message: string;
            details?: { code?: string; path: (string | number)[]; keys?: string[] }[];
          };
        } | null
      )?.error;
      return {
        status: reply.status,
        code: error?.code ?? null,
        message: error?.message ?? null,
        issues:
          error?.details?.map((d) => ({
            ...(d.code ? { code: d.code } : {}),
            path: d.path.join("."),
            ...(d.keys ? { keys: d.keys } : {}),
          })) ?? null,
      };
    };
    const contactsIn = (orgId: string) =>
      cell
        .query<{ id: string; property_id: string | null; name: string; email: string }>(
          "select id, property_id, name, email from notification_contacts where org_id = ? order by name",
          orgId,
        )
        .map((row) => [row.name, row.email, row.property_id]);
    const settingsIn = (orgId: string) =>
      cell
        .query<{
          property_id: string;
          digest_enabled: number;
          digest_hour: number;
          skip_empty: number;
        }>(
          "select property_id, digest_enabled, digest_hour, skip_empty from notification_settings where org_id = ?",
          orgId,
        )
        .map((row) => [row.property_id, row.digest_enabled, row.digest_hour, row.skip_empty]);
    const settingsPath = `/properties/${home}/notification-settings`;

    const defaults = {
      http: await cell.api<Settings>("GET", settingsPath),
      mcp: await cell.mcp<Settings>("notification_settings_get", { propertyId: home }),
    };
    const expectedDefaults = {
      propertyId: home,
      digestEnabled: true,
      digestHour: 8,
      skipEmpty: true,
    };
    assert.deepEqual(defaults, { http: expectedDefaults, mcp: expectedDefaults });
    const quiet = { digestEnabled: false, digestHour: 7, skipEmpty: false };
    const putHttp = await cell.api<Settings>("PUT", settingsPath, quiet);
    assert.deepEqual(putHttp, { propertyId: home, ...quiet });
    assert.deepEqual(await cell.mcp("notification_settings_get", { propertyId: home }), putHttp);
    const morning = { digestEnabled: true, digestHour: 9, skipEmpty: true };
    const putMcp = await cell.mcp<Settings>("notification_settings_put", {
      propertyId: home,
      ...morning,
    });
    assert.deepEqual(putMcp, { propertyId: home, ...morning });
    assert.deepEqual(await cell.api("GET", settingsPath), putMcp);
    assert.deepEqual(settingsIn(world.orgId), [[home, 1, 9, 1]]);
    const settingsRefusals = {
      hourHttp: httpError(
        await as(cell.apiKey, "PUT", settingsPath, { ...morning, digestHour: 24 }),
      ),
      hourMcp: await cell.mcpRejection(
        "notification_settings_put",
        { propertyId: home, ...morning, digestHour: 24 },
        cell.apiKey,
        { codes: true, message: true },
      ),
      strayHttp: httpError(
        await as(cell.apiKey, "PUT", settingsPath, { ...morning, timezone: "UTC" }),
      ),
      strayMcp: await cell.mcpRejection(
        "notification_settings_put",
        { propertyId: home, ...morning, timezone: "UTC" },
        cell.apiKey,
        { codes: true, message: true },
      ),
    };
    assert.deepEqual(settingsRefusals, {
      hourHttp: {
        status: 422,
        code: "validation_error",
        message: "invalid request body",
        issues: [{ code: "too_big", path: "digestHour" }],
      },
      hourMcp: {
        rpc: -32602,
        code: "validation_error",
        status: null,
        fields: ["digestHour"],
        codes: ["too_big"],
        message: "MCP error -32602: invalid params",
      },
      strayHttp: {
        status: 422,
        code: "validation_error",
        message: "invalid request body",
        issues: [{ code: "unrecognized_keys", path: "", keys: ["timezone"] }],
      },
      strayMcp: {
        rpc: -32602,
        code: "validation_error",
        status: null,
        fields: [""],
        keys: ["timezone"],
        codes: ["unrecognized_keys"],
        message: "MCP error -32602: invalid params",
      },
    });
    assert.deepEqual(settingsIn(world.orgId), [[home, 1, 9, 1]]);

    const managerInput = {
      propertyId: home,
      name: "Morgan Diaz",
      email: "morgan@maplecourt.example",
      phone: "+15550100801",
      kinds: ["emergency", "office_message"],
      digest: true,
    };
    const created = await as(cell.apiKey, "POST", "/notification-contacts", managerInput, {
      "idempotency-key": "manager-contact",
    });
    assert.equal(created.status, 201);
    const manager = created.body as Contact;
    assert.deepEqual(
      { ...manager, id: "", createdAt: "", updatedAt: "" },
      {
        ...managerInput,
        id: "",
        orgId: world.orgId,
        confirmationState: "not_needed",
        createdAt: "",
        updatedAt: "",
      },
    );
    const replayed = await cell.mcp<Contact>("notification_contact_create", {
      ...managerInput,
      idempotencyKey: "manager-contact",
    });
    assert.deepEqual(replayed, manager);
    const ownerInput = {
      propertyId: null,
      name: "Avery Owner",
      email: "avery@maplecourt.example",
      kinds: ["emergency"],
      digest: false,
    };
    const owner = await cell.mcp<Contact>("notification_contact_create", ownerInput);
    assert.deepEqual(
      [owner.propertyId, owner.phone, owner.kinds, owner.digest, owner.confirmationState],
      [null, null, ["emergency"], false, "not_needed"],
    );
    const createRefusals = {
      emailHttp: httpError(
        await as(cell.apiKey, "POST", "/notification-contacts", {
          ...managerInput,
          email: "morgan",
        }),
      ),
      emailMcp: await cell.mcpRejection(
        "notification_contact_create",
        { ...managerInput, email: "morgan" },
        cell.apiKey,
        { codes: true, message: true },
      ),
      kindHttp: httpError(
        await as(cell.apiKey, "POST", "/notification-contacts", {
          ...managerInput,
          kinds: ["rent"],
        }),
      ),
      kindMcp: await cell.mcpRejection(
        "notification_contact_create",
        { ...managerInput, kinds: ["rent"] },
        cell.apiKey,
        { codes: true, message: true },
      ),
    };
    assert.deepEqual(createRefusals, {
      emailHttp: {
        status: 422,
        code: "validation_error",
        message: "invalid request body",
        issues: [{ code: "invalid_format", path: "email" }],
      },
      emailMcp: {
        rpc: -32602,
        code: "validation_error",
        status: null,
        fields: ["email"],
        codes: ["invalid_format"],
        message: "MCP error -32602: invalid params",
      },
      kindHttp: {
        status: 422,
        code: "validation_error",
        message: "invalid request body",
        issues: [{ code: "invalid_value", path: "kinds.0" }],
      },
      kindMcp: {
        rpc: -32602,
        code: "validation_error",
        status: null,
        fields: ["kinds.0"],
        codes: ["invalid_value"],
        message: "MCP error -32602: invalid params",
      },
    });

    const listBoth = async (query: string, args: Record<string, unknown>, key = cell.apiKey) => {
      const http = (await as(key, "GET", `/notification-contacts${query}`)).body as {
        items: Contact[];
      };
      const mcp = await cell.mcp<{ items: Contact[] }>("notification_contact_list", args, key);
      assert.deepEqual(byName(mcp.items), byName(http.items));
      return byName(http.items);
    };
    assert.deepEqual(await listBoth("", {}), byName([manager, owner]));
    assert.deepEqual(
      await listBoth(`?propertyId=${home}`, { propertyId: home }),
      byName([manager, owner]),
    );

    const renamed = await cell.api<Contact>("PATCH", `/notification-contacts/${manager.id}`, {
      name: "Morgan Diaz-Reyes",
    });
    assert.deepEqual(
      { ...renamed, updatedAt: "" },
      { ...manager, name: "Morgan Diaz-Reyes", updatedAt: "" },
    );
    const rekinded = await cell.mcp<Contact>("notification_contact_update", {
      id: manager.id,
      kinds: ["emergency", "new_lead"],
    });
    assert.deepEqual(
      { ...rekinded, updatedAt: "" },
      { ...renamed, kinds: ["emergency", "new_lead"], updatedAt: "" },
    );
    const updateRefusals = {
      emptyHttp: httpError(
        await as(cell.apiKey, "PATCH", `/notification-contacts/${manager.id}`, {}),
      ),
      emptyMcp: await cell.mcpRejection(
        "notification_contact_update",
        { id: manager.id },
        cell.apiKey,
        { codes: true, message: true },
      ),
      strayHttp: httpError(
        await as(cell.apiKey, "PATCH", `/notification-contacts/${manager.id}`, {
          propertyId: null,
        }),
      ),
      strayMcp: await cell.mcpRejection(
        "notification_contact_update",
        { id: manager.id, propertyId: null },
        cell.apiKey,
        { codes: true, message: true },
      ),
    };
    assert.deepEqual(updateRefusals, {
      emptyHttp: {
        status: 422,
        code: "validation_error",
        message: "invalid request body",
        issues: [{ code: "custom", path: "" }],
      },
      emptyMcp: {
        rpc: -32602,
        code: "validation_error",
        status: null,
        fields: [""],
        codes: ["custom"],
        message: "MCP error -32602: invalid input for notification-contact.update",
      },
      strayHttp: {
        status: 422,
        code: "validation_error",
        message: "invalid request body",
        issues: [
          { code: "unrecognized_keys", path: "", keys: ["propertyId"] },
          { code: "custom", path: "" },
        ],
      },
      strayMcp: {
        rpc: -32602,
        code: "validation_error",
        status: null,
        fields: [""],
        keys: ["propertyId"],
        codes: ["unrecognized_keys"],
        message: "MCP error -32602: invalid params",
      },
    });

    const queued = await cell.mcp<{ deliveryId: string; status: string }>(
      "notification_contact_test",
      { id: manager.id, propertyId: home },
    );
    assert.equal(queued.status, "not_configured");
    const viaHttp = await as(cell.apiKey, "POST", `/notification-contacts/${owner.id}/test`, {
      propertyId: home,
    });
    const queuedHttp = viaHttp.body as { deliveryId: string; status: string };
    assert.deepEqual([viaHttp.status, queuedHttp.status], [202, "not_configured"]);
    const deliveriesPath = `/properties/${home}/notification-deliveries?${WINDOW}`;
    const byRecipient = (items: Delivery[]) =>
      [...items].sort((a, b) => a.recipient.localeCompare(b.recipient));
    const deliveries = byRecipient(
      (await cell.api<{ items: Delivery[] }>("GET", deliveriesPath)).items,
    );
    const deliveriesMcp = await cell.mcp<{ items: Delivery[] }>("notification_delivery_list", {
      propertyId: home,
      from: "2000-01-01T00:00:00.000Z",
      to: "2100-01-01T00:00:00.000Z",
    });
    assert.deepEqual(byRecipient(deliveriesMcp.items), deliveries);
    assert.deepEqual(
      deliveries.map((d) => [
        d.id,
        d.contactId,
        d.kind,
        d.channel,
        d.recipient,
        d.status,
        d.lastError,
      ]),
      [
        [
          queuedHttp.deliveryId,
          owner.id,
          "test",
          "email",
          "avery@maplecourt.example",
          "not_configured",
          "Email transport is not configured",
        ],
        [
          queued.deliveryId,
          manager.id,
          "test",
          "email",
          "morgan@maplecourt.example",
          "not_configured",
          "Email transport is not configured",
        ],
      ],
    );
    const annex = await cell.api<{ id: string }>("POST", "/properties", {
      name: "Maple Court Annex",
      address: "102 Maple Street, Springfield, IL 62701",
    });
    const wrongProperty = {
      http: httpError(
        await as(cell.apiKey, "POST", `/notification-contacts/${manager.id}/test`, {
          propertyId: annex.id,
        }),
      ),
      mcp: await cell.mcpRejection(
        "notification_contact_test",
        { id: manager.id, propertyId: annex.id },
        cell.apiKey,
        { message: true },
      ),
    };
    const contactNotFound = {
      http: {
        status: 404,
        code: "not_found",
        message: "notification contact not found",
        issues: null,
      },
      mcp: {
        rpc: -32000,
        code: "not_found",
        status: 404,
        fields: null,
        message: "MCP error -32000: notification contact not found",
      },
    };
    const propertyNotFound = {
      http: { status: 404, code: "not_found", message: "property not found", issues: null },
      mcp: {
        rpc: -32000,
        code: "not_found",
        status: 404,
        fields: null,
        message: "MCP error -32000: property not found",
      },
    };
    assert.deepEqual(wrongProperty, contactNotFound);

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
    const reader = await key("Notification auditor", "read");
    assert.deepEqual(await listBoth("", {}, reader), await listBoth("", {}));
    const readOnly = {
      putHttp: httpError(await as(reader, "PUT", settingsPath, { ...morning, digestHour: 6 })),
      putMcp: await cell.mcpRejection(
        "notification_settings_put",
        { propertyId: home, ...morning, digestHour: 6 },
        reader,
        { message: true },
      ),
      deleteHttp: httpError(await as(reader, "DELETE", `/notification-contacts/${owner.id}`)),
      deleteMcp: await cell.mcpRejection("notification_contact_delete", { id: owner.id }, reader, {
        message: true,
      }),
    };
    const writeDenied = (operation: string) => ({
      http: {
        status: 403,
        code: "scope_denied",
        message: `${operation} requires the write scope; this key has read`,
        issues: null,
      },
      mcp: {
        rpc: -32000,
        code: "scope_denied",
        status: 403,
        fields: null,
        message: `MCP error -32000: ${operation} requires the write scope; this key has read`,
      },
    });
    assert.deepEqual(readOnly, {
      putHttp: writeDenied("notification-settings.put").http,
      putMcp: writeDenied("notification-settings.put").mcp,
      deleteHttp: writeDenied("notification-contact.delete").http,
      deleteMcp: writeDenied("notification-contact.delete").mcp,
    });

    const annexKey = await key("Annex desk", "read,write", annex.id);
    const settledContacts = contactsIn(world.orgId);
    const settledSettings = settingsIn(world.orgId);
    const outsiders = async (outsider: string) => ({
      list: await listBoth("", {}, outsider),
      settingsHttp: httpError(await as(outsider, "GET", settingsPath)),
      settingsMcp: await cell.mcpRejection(
        "notification_settings_get",
        { propertyId: home },
        outsider,
        {
          message: true,
        },
      ),
      putHttp: httpError(await as(outsider, "PUT", settingsPath, quiet)),
      putMcp: await cell.mcpRejection(
        "notification_settings_put",
        { propertyId: home, ...quiet },
        outsider,
        { message: true },
      ),
      deliveriesHttp: httpError(await as(outsider, "GET", deliveriesPath)),
      deliveriesMcp: await cell.mcpRejection(
        "notification_delivery_list",
        { propertyId: home, from: "2000-01-01T00:00:00.000Z", to: "2100-01-01T00:00:00.000Z" },
        outsider,
        { message: true },
      ),
      updateHttp: httpError(
        await as(outsider, "PATCH", `/notification-contacts/${manager.id}`, { name: "Intruder" }),
      ),
      updateMcp: await cell.mcpRejection(
        "notification_contact_update",
        { id: manager.id, name: "Intruder" },
        outsider,
        { message: true },
      ),
      testHttp: httpError(
        await as(outsider, "POST", `/notification-contacts/${manager.id}/test`, {
          propertyId: home,
        }),
      ),
      testMcp: await cell.mcpRejection(
        "notification_contact_test",
        { id: manager.id, propertyId: home },
        outsider,
        { message: true },
      ),
      deleteHttp: httpError(await as(outsider, "DELETE", `/notification-contacts/${manager.id}`)),
      deleteMcp: await cell.mcpRejection(
        "notification_contact_delete",
        { id: manager.id },
        outsider,
        {
          message: true,
        },
      ),
      orgWideUpdateHttp: httpError(
        await as(outsider, "PATCH", `/notification-contacts/${owner.id}`, { name: "Intruder" }),
      ),
      orgWideUpdateMcp: await cell.mcpRejection(
        "notification_contact_update",
        { id: owner.id, name: "Intruder" },
        outsider,
        { message: true },
      ),
      orgWideDeleteHttp: httpError(
        await as(outsider, "DELETE", `/notification-contacts/${owner.id}`),
      ),
      orgWideDeleteMcp: await cell.mcpRejection(
        "notification_contact_delete",
        { id: owner.id },
        outsider,
        { message: true },
      ),
    });
    const expectedOutsider = {
      list: [],
      settingsHttp: propertyNotFound.http,
      settingsMcp: propertyNotFound.mcp,
      putHttp: propertyNotFound.http,
      putMcp: propertyNotFound.mcp,
      deliveriesHttp: propertyNotFound.http,
      deliveriesMcp: propertyNotFound.mcp,
      updateHttp: contactNotFound.http,
      updateMcp: contactNotFound.mcp,
      testHttp: propertyNotFound.http,
      testMcp: propertyNotFound.mcp,
      deleteHttp: contactNotFound.http,
      deleteMcp: contactNotFound.mcp,
      orgWideUpdateHttp: contactNotFound.http,
      orgWideUpdateMcp: contactNotFound.mcp,
      orgWideDeleteHttp: contactNotFound.http,
      orgWideDeleteMcp: contactNotFound.mcp,
    };
    const foreign = await outsiders(other.apiKey);
    const scoped = await outsiders(annexKey);
    assert.deepEqual({ foreign, scoped }, { foreign: expectedOutsider, scoped: expectedOutsider });
    const annexInput = { ...ownerInput, name: "Annex Owner", email: "annex@maplecourt.example" };
    const scopedOnly = {
      testHttp: httpError(
        await as(annexKey, "POST", `/notification-contacts/${manager.id}/test`, {
          propertyId: annex.id,
        }),
      ),
      testMcp: await cell.mcpRejection(
        "notification_contact_test",
        { id: manager.id, propertyId: annex.id },
        annexKey,
        { message: true },
      ),
      orgWideCreateHttp: httpError(
        await as(annexKey, "POST", "/notification-contacts", annexInput),
      ),
      orgWideCreateMcp: await cell.mcpRejection(
        "notification_contact_create",
        annexInput,
        annexKey,
        { message: true },
      ),
    };
    assert.deepEqual(scopedOnly, {
      testHttp: contactNotFound.http,
      testMcp: contactNotFound.mcp,
      orgWideCreateHttp: {
        status: 403,
        code: "forbidden",
        message: "An organization-wide key is required",
        issues: null,
      },
      orgWideCreateMcp: {
        rpc: -32000,
        code: "forbidden",
        status: 403,
        fields: null,
        message: "MCP error -32000: An organization-wide key is required",
      },
    });
    assert.deepEqual(contactsIn(world.orgId), settledContacts);
    assert.deepEqual(settingsIn(world.orgId), settledSettings);
    assert.deepEqual(contactsIn(other.orgId), []);

    const removedHttp = await cell.api("DELETE", `/notification-contacts/${owner.id}`);
    const removedMcp = await cell.mcp("notification_contact_delete", { id: manager.id });
    const again = await cell.mcpRejection(
      "notification_contact_delete",
      { id: manager.id },
      cell.apiKey,
      {
        message: true,
      },
    );
    assert.deepEqual(
      { removedHttp, removedMcp, again },
      {
        removedHttp: { deleted: true },
        removedMcp: { deleted: true },
        again: contactNotFound.mcp,
      },
    );
    assert.deepEqual(await listBoth("", {}), []);
    assert.deepEqual(contactsIn(world.orgId), []);

    const contactNames = new Map([
      [manager.id, "manager"],
      [owner.id, "owner"],
    ]);
    const contactView = ({
      id,
      orgId: _o,
      propertyId,
      createdAt: _c,
      updatedAt: _u,
      ...rest
    }: Contact) => ({
      id: contactNames.get(id),
      propertyId: propertyId === home ? "home" : propertyId,
      ...rest,
    });
    observe("notifications", {
      settings: { defaults: defaults.http.digestHour, putHttp: quiet, putMcp: morning },
      contacts: {
        manager: contactView(manager),
        owner: contactView(owner),
        renamed: contactView(renamed),
        rekinded: contactView(rekinded),
      },
      deliveries: deliveries.map(({ id: _i, propertyId: _p, contactId, ...rest }) => ({
        contact: contactNames.get(contactId),
        ...rest,
      })),
      rejections: {
        settingsRefusals,
        createRefusals,
        updateRefusals,
        wrongProperty,
        readOnly,
        outsider: expectedOutsider,
        scopedOnly,
        again,
      },
    });
  },
};
