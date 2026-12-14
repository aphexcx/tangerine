import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { buildTools } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import { loadConfig } from "../../src/config.js";
import { documentChunks, documents, properties, workOrders } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { searchDocuments } from "../../src/documents/search.js";
import { createApp } from "../../src/http/app.js";
import { configuredSession, resolveLineSnapshot } from "../../src/lines/config.js";
import { createMetrics } from "../../src/metrics.js";
import { bindingLine } from "../../src/retell/bindings.js";
import type { RetellApi } from "../../src/retell/client.js";
import { RetellCalls } from "../../src/retell/service.js";
import { retellGreeting } from "../../src/retell/session.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
beforeEach(() => truncateAll(db));
afterAll(() => sqlite.close());

it("admits a line with private documents, reports them, and excludes them from its snapshot", async () => {
  const { orgId, propertyId } = await seedOrg(db);
  const [doc] = await db
    .insert(documents)
    .values({
      orgId,
      propertyId,
      title: "Private",
      content: "parking secret",
      isPublic: false,
    })
    .returning();
  if (!doc) throw new Error("Missing document");
  await db.insert(documentChunks).values({
    documentId: doc.id,
    orgId,
    propertyId,
    ord: 0,
    content: "parking secret",
  });
  const revision = resolveLineSnapshot(undefined, propertyId).revision;
  const line = {
    ...revision,
    workflows: revision.workflows.map((workflow) =>
      workflow.kind === "builtin" && workflow.builtinId === "document_answers"
        ? { ...workflow, collectionIds: [doc.id] }
        : workflow,
    ),
  };
  const binding = { agentId: "agent_test", phoneNumber: "+15550001000", propertyId, line };
  const remote = {
    call_id: "call_private",
    call_type: "phone_call" as const,
    direction: "inbound" as const,
    agent_id: binding.agentId,
    from_number: "+15551234567",
    to_number: binding.phoneNumber,
    call_status: "ongoing" as const,
  };
  const token = "internal-token-0123456789";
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
      RETELL_BINDINGS: JSON.stringify([binding]),
    }),
    log: pino({ level: "silent" }),
    metrics: createMetrics(),
    telemetry: null,
    pmsRegistry: new Map(),
  } as unknown as Deps;
  const result = await new RetellCalls(deps, { getCall: async () => remote } as RetellApi).resolve(
    remote.call_id,
  );
  const snapshot = JSON.parse(result.call.sessionConfigSnapshot ?? "null");
  const documentsWorkflow = snapshot.revision.workflows.find(
    (workflow: { id: string }) => workflow.id === "document_answers",
  );
  expect(documentsWorkflow.collectionIds).toEqual([]);
  expect(snapshot.revision.workflows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        builtinId: "emergencies",
        enabled: true,
        identification: "not_needed",
      }),
    ]),
  );
  expect(
    await searchDocuments(
      db,
      { orgId, propertyId, publicDocumentIds: documentsWorkflow.collectionIds },
      "parking",
    ),
  ).toEqual([]);
  expect(
    await searchDocuments(db, { orgId, propertyId, publicDocumentIds: [doc.id] }, "parking"),
  ).toEqual([]);
  const [property] = await db.select().from(properties).where(eq(properties.id, propertyId));
  if (!property) throw new Error("Missing property");
  const ctx: CallContext = {
    callId: result.call.id,
    orgId,
    property,
    identityEpoch: await deps.callStore.ensureIdentityEpoch(result.call.id),
    workflowSelectionEnabled: true,
    channel: "voice",
    profile: profileFor("voice"),
    resident: null,
    unit: null,
    openWorkOrders: [],
    recognition: { tier: "anonymous", reason: "disabled" },
    callerVerified: false,
    priorTurns: [],
    fromNumber: remote.from_number,
    startedAt: new Date(),
  };
  const tools = buildTools({ db, callStore: deps.callStore, ctx, log: deps.log });
  expect((await tools.run("select_workflow", { workflow_id: "document_answers" })).isError).toBe(
    false,
  );
  expect((await tools.run("search_documents", { query: "parking" })).output).toBe(
    "No matching documents.",
  );
  const escalation = await tools.run("escalate_emergency", {
    summary: "Emergency reported",
    category: "safety",
    emergency_type: "gas",
    callback_number: null,
    caller_name: null,
    caller_unit: null,
  });
  expect(escalation.isError).toBe(false);
  expect(escalation.endCall?.reason).toBe("emergency");
  expect((await deps.callStore.findById(result.call.id))?.handoffReason).toBe("emergency");
  expect(
    await db.select().from(workOrders).where(eq(workOrders.callId, result.call.id)),
  ).toHaveLength(1);
  const response = await createApp(deps).request("/internal/status", {
    headers: { authorization: `Bearer ${token}` },
  });
  const body = (await response.json()) as { telephony: { lineBindings: unknown[] } };
  expect(body.telephony.lineBindings).toEqual([
    expect.objectContaining({
      state: "loaded",
      unavailableCollectionIds: [doc.id],
    }),
  ]);
  expect(
    line.workflows.find((workflow) => workflow.id === "document_answers")?.collectionIds,
  ).toEqual([doc.id]);
});

it.each(["maintenance", "invalid", "validation_unavailable", "loaded"] as const)(
  "admits %s bindings with their correct status and session behavior",
  async (state) => {
    const { orgId, propertyId } = await seedOrg(db);
    const revision = resolveLineSnapshot(undefined, propertyId).revision;
    const base = { agentId: "agent_test", phoneNumber: "+15550001000", propertyId };
    const binding =
      state === "maintenance"
        ? base
        : {
            ...base,
            line:
              state === "invalid"
                ? { ...revision, name: "private line content", schemaVersion: 2 }
                : state === "validation_unavailable"
                  ? { ...revision, name: "private line content" }
                  : revision,
          };
    const remote = {
      call_id: `call_${state}`,
      call_type: "phone_call" as const,
      direction: "inbound" as const,
      agent_id: base.agentId,
      from_number: "+15551234567",
      to_number: base.phoneNumber,
      call_status: "ongoing" as const,
    };
    const token = "internal-token-0123456789";
    const entries: Record<string, unknown>[] = [];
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
        RETELL_BINDINGS: JSON.stringify([binding]),
      }),
      log: pino({}, { write: (line) => entries.push(JSON.parse(line)) }),
      metrics: createMetrics(),
      telemetry: null,
      pmsRegistry: new Map(),
    } as unknown as Deps;
    const originalSelect = db.select.bind(db);
    const select =
      state === "validation_unavailable"
        ? vi.spyOn(db, "select").mockImplementation((...args) => {
            if (args[0]?.id === documents.id) throw new Error("collection lookup down");
            return originalSelect(...args);
          })
        : null;
    let result: Awaited<ReturnType<RetellCalls["resolve"]>>;
    try {
      expect((await bindingLine(db, binding)).state).toBe(state);
      const service = new RetellCalls(deps, { getCall: async () => remote } as RetellApi);
      result = await service.resolve(remote.call_id);
      await service.resolve(remote.call_id);
      if (state === "invalid" || state === "validation_unavailable") {
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({ level: 50, phoneNumber: base.phoneNumber, state });
        expect(JSON.stringify(entries)).not.toContain("private line content");
      } else {
        expect(entries).toEqual([]);
      }
      const response = await createApp(deps).request("/internal/status", {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { telephony: { lineBindings: unknown[] } };
      expect(body.telephony.lineBindings).toEqual([
        {
          phoneNumber: base.phoneNumber,
          state,
          line:
            state === "loaded" ? { lineId: revision.lineId, revision: revision.revision } : null,
        },
      ]);
    } finally {
      select?.mockRestore();
    }
    const configured = state === "loaded";
    expect(JSON.parse(result.call.sessionConfigSnapshot ?? "null")).toEqual({
      kind: configured ? "configured" : "legacy",
      revision,
    });
    expect(configuredSession(result.call.sessionConfigSnapshot, propertyId)).toBe(configured);
    if (!configured) {
      expect(retellGreeting(result.call.recognition)).toBe(
        "Thanks for calling the maintenance line. What can I help you with?",
      );
      const [property] = await db.select().from(properties).where(eq(properties.id, propertyId));
      if (!property) throw new Error("Missing property");
      const ctx: CallContext = {
        callId: result.call.id,
        orgId,
        property,
        identityEpoch: await deps.callStore.ensureIdentityEpoch(result.call.id),
        workflowSelectionEnabled: false,
        channel: "voice",
        profile: profileFor("voice"),
        resident: null,
        unit: null,
        openWorkOrders: [],
        recognition: result.call.recognition,
        callerVerified: false,
        priorTurns: [],
        fromNumber: remote.from_number,
        startedAt: new Date(),
      };
      const tools = buildTools({ db, callStore: deps.callStore, ctx, log: deps.log });
      const escalation = await tools.run("escalate_emergency", {
        summary: "Emergency reported",
        category: "safety",
        emergency_type: "gas",
        callback_number: null,
        caller_name: null,
        caller_unit: null,
      });
      expect(escalation.isError).toBe(false);
      expect(escalation.endCall?.reason).toBe("emergency");
      expect((await deps.callStore.findById(result.call.id))?.handoffReason).toBe("emergency");
      expect(
        await db.select().from(workOrders).where(eq(workOrders.callId, result.call.id)),
      ).toHaveLength(1);
    }
  },
);

it("classifies malformed line references as invalid", async () => {
  const { propertyId } = await seedOrg(db);
  const revision = resolveLineSnapshot(undefined, propertyId).revision;
  const base = { agentId: "agent_test", phoneNumber: "+15550001000", propertyId };
  for (const line of [
    null,
    { ...revision, propertyId: "wrong" },
    { ...revision, schemaVersion: 2 },
    { ...revision, forged: true },
  ]) {
    expect((await bindingLine(db, { ...base, line })).state).toBe("invalid");
  }
});
