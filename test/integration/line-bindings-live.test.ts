import pino from "pino";
import { afterAll, beforeEach, expect, it } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import { loadConfig } from "../../src/config.js";
import type { Deps } from "../../src/deps.js";
import { createApp } from "../../src/http/app.js";
import { resolveLineSnapshot } from "../../src/lines/config.js";
import { createMetrics } from "../../src/metrics.js";
import type { RetellApi } from "../../src/retell/client.js";
import { RetellCalls } from "../../src/retell/service.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
beforeEach(() => truncateAll(db));
afterAll(() => sqlite.close());

const token = "internal-token-0123456789";

async function setup(otherNumbers: string[] = []) {
  const { propertyId } = await seedOrg(db);
  const first = resolveLineSnapshot(undefined, propertyId).revision;
  const second = { ...first, revision: first.revision + 1, name: "After hours" };
  const base = { agentId: "agent_test", phoneNumber: "+15550001000", propertyId };
  const deps = {
    db,
    callStore: new CallStore(db),
    config: loadConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: "https://example.test",
      ANTHROPIC_API_KEY: "test",
      TWILIO_ACCOUNT_SID: "ACtest",
      TWILIO_AUTH_TOKEN: "test",
      INTERNAL_API_TOKEN: token,
      RETELL_BINDINGS: JSON.stringify([
        { ...base, line: first },
        ...otherNumbers.map((phoneNumber) => ({ ...base, phoneNumber, line: first })),
      ]),
    }),
    log: pino({ level: "silent" }),
    metrics: createMetrics(),
    telemetry: null,
    pmsRegistry: new Map(),
  } as unknown as Deps;
  const remote = (callId: string) => ({
    call_id: callId,
    call_type: "phone_call" as const,
    direction: "inbound" as const,
    agent_id: base.agentId,
    from_number: "+15551234567",
    to_number: base.phoneNumber,
    call_status: "ongoing" as const,
  });
  const calls = new Map<string, ReturnType<typeof remote>>();
  const service = new RetellCalls(deps, {
    getCall: async (callId: string) => calls.get(callId) ?? remote(callId),
  } as unknown as RetellApi);
  const app = createApp(deps);
  const put = (body: unknown, authorization = `Bearer ${token}`) =>
    app.request("/internal/line-bindings", {
      method: "PUT",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const status = async () =>
    (
      (await (
        await app.request("/internal/status", { headers: { authorization: `Bearer ${token}` } })
      ).json()) as { telephony: { lineBindings: unknown[]; lineBindingsApplyLive?: boolean } }
    ).telephony;
  return { deps, base, first, second, service, put, status };
}

const revisionOf = (snapshot: string | null) =>
  (JSON.parse(snapshot ?? "null") as { revision: { revision: number } }).revision.revision;

it("applies a published line to the running cell, leaving a call in progress on its line", async () => {
  const { base, first, second, service, put, status } = await setup();
  const inProgress = await service.resolve("call_before");
  expect(revisionOf(inProgress.call.sessionConfigSnapshot)).toBe(first.revision);
  expect((await status()).lineBindingsApplyLive).toBe(true);

  const response = await put({ bindings: [{ ...base, line: second }] });
  expect(response.status).toBe(200);
  const expected = [
    {
      phoneNumber: base.phoneNumber,
      state: "loaded",
      line: { lineId: second.lineId, revision: second.revision },
    },
  ];
  expect(((await response.json()) as { lineBindings: unknown }).lineBindings).toEqual(expected);
  expect((await status()).lineBindings).toEqual(expected);

  const again = await service.resolve("call_before");
  expect(revisionOf(again.call.sessionConfigSnapshot)).toBe(first.revision);
  const next = await service.resolve("call_after");
  expect(revisionOf(next.call.sessionConfigSnapshot)).toBe(second.revision);
});

it("returns a line to maintenance when the published line is withdrawn", async () => {
  const { base, put, status } = await setup();
  expect((await put({ bindings: [base] })).status).toBe(200);
  expect((await status()).lineBindings).toEqual([
    { phoneNumber: base.phoneNumber, state: "maintenance", line: null },
  ]);
});

it.each([
  ["a different agent", (base: Record<string, unknown>) => [{ ...base, agentId: "agent_other" }]],
  [
    "a different property",
    (base: Record<string, unknown>) => [{ ...base, propertyId: crypto.randomUUID() }],
  ],
  [
    "a new emergency transfer",
    (base: Record<string, unknown>) => [{ ...base, emergencyTransferNumber: "+15550009999" }],
  ],
  [
    "an added number",
    (base: Record<string, unknown>) => [base, { ...base, phoneNumber: "+15550002000" }],
  ],
  ["a removed number", () => []],
])("refuses %s, which needs the cell's configuration upgrade", async (_name, change) => {
  const { deps, base, first, put, status } = await setup();
  const response = await put({ bindings: change(base) });
  expect(response.status).toBe(409);
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
    "bindings_changed",
  );
  expect(deps.config.RETELL_BINDINGS).toEqual([{ ...base, line: first }]);
  expect((await status()).lineBindings).toEqual([
    expect.objectContaining({ line: { lineId: first.lineId, revision: first.revision } }),
  ]);
});

it("refuses a missing token and an invalid document without changing anything", async () => {
  const { deps, base, second, put } = await setup();
  const before = deps.config.RETELL_BINDINGS;
  expect((await put({ bindings: [{ ...base, line: second }] }, "Bearer wrong")).status).toBe(401);
  expect((await put({ bindings: [{ ...base, unknown: true }] })).status).toBe(400);
  expect((await put([{ ...base, line: second }])).status).toBe(400);
  expect(deps.config.RETELL_BINDINGS).toBe(before);
});

it("accepts the same bindings in a different order", async () => {
  const other = "+15550002000";
  const { base, second, put, status } = await setup([other]);
  const response = await put({
    bindings: [
      { ...base, phoneNumber: other, line: second },
      { ...base, line: second },
    ],
  });
  expect(response.status).toBe(200);
  const loaded = { lineId: second.lineId, revision: second.revision };
  expect((await status()).lineBindings).toEqual([
    { phoneNumber: other, state: "loaded", line: loaded },
    { phoneNumber: base.phoneNumber, state: "loaded", line: loaded },
  ]);
});

it.each([
  [
    "repeats a number",
    (base: Record<string, unknown>, _other: string, line: unknown) => [
      { ...base, line },
      { ...base, line },
    ],
  ],
  [
    "drops a number",
    (base: Record<string, unknown>, _other: string, line: unknown) => [{ ...base, line }],
  ],
])("refuses a body that %s, leaving the running bindings as they were", async (_name, body) => {
  const other = "+15550002000";
  const { deps, base, second, put, status } = await setup([other]);
  const before = structuredClone(deps.config.RETELL_BINDINGS);
  const statusBefore = (await status()).lineBindings;
  const response = await put({ bindings: body(base, other, second) });
  expect([400, 409]).toContain(response.status);
  expect(deps.config.RETELL_BINDINGS).toEqual(before);
  expect((await status()).lineBindings).toEqual(statusBefore);
});
