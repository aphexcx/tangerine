import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeEach, expect, it } from "vitest";
import { buildTools } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import { calls, properties } from "../../src/db/schema.js";
import { LINE_TEMPLATES, resolveLineSnapshot } from "../../src/lines/config.js";
import { transitionWorkflow } from "../../src/lines/workflow-state.js";
import { legacyInquiryWorkflows } from "../fixtures/legacy-inquiry.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const store = new CallStore(db);
afterAll(() => sqlite.close());
beforeEach(() => truncateAll(db));

it.each(["required", "try_then_continue", "not_needed"] as const)(
  "applies the custom workflow identification gate for %s",
  async (identification) => {
    const { orgId, propertyId } = await seedOrg(db);
    const call = await store.createTextCall({
      orgId,
      propertyId,
      provider: "web",
      providerCallId: "custom-identification",
      channel: "web_chat",
      fromNumber: null,
      toNumber: null,
      recognition: { tier: "anonymous", reason: "disabled" },
    });
    const [property] = await db.select().from(properties).where(eq(properties.id, propertyId));
    const template = LINE_TEMPLATES.find((item) => item.id === "prospective_tenants");
    if (!property || !template || !call.identityEpoch) throw new Error("missing fixture");
    const snapshot = resolveLineSnapshot(
      {
        schemaVersion: 1,
        lineId: "line",
        propertyId,
        revision: 1,
        name: "Line",
        workflows: legacyInquiryWorkflows(structuredClone(template.workflows)),
      },
      propertyId,
    );
    const workflow = snapshot.revision.workflows.find((item) => item.id === "inquiry");
    if (!workflow) throw new Error("missing workflow");
    workflow.identification = identification;
    await db
      .update(calls)
      .set({ sessionConfigSnapshot: JSON.stringify(snapshot) })
      .where(eq(calls.id, call.id));
    const selected = await transitionWorkflow(db, {
      callId: call.id,
      orgId,
      propertyId,
      expectedEpoch: call.identityEpoch,
      workflowId: workflow.id,
      allowedCollectionIds: new Set(),
    });
    const ctx: CallContext = {
      callId: call.id,
      orgId,
      property,
      identityEpoch: selected.epoch,
      workflowSelectionEnabled: true,
      channel: "web_chat",
      profile: profileFor("web_chat"),
      resident: null,
      unit: null,
      openWorkOrders: [],
      recognition: { tier: "anonymous", reason: "disabled" },
      callerVerified: false,
      priorTurns: [],
      fromNumber: null,
      startedAt: call.startedAt,
    };
    const tools = buildTools({ db, callStore: store, ctx, log: pino({ level: "silent" }) });
    await store.appendTurn(
      call.id,
      { role: "caller", content: "Nobody, unit 1" },
      undefined,
      selected.epoch,
    );
    for (let i = 0; i < 3; i++) {
      const result = await tools.run("lookup_resident", { name: "Nobody", unit_label: "1" });
      expect(result.isError).toBe(identification === "not_needed");
    }
    expect((await store.findById(call.id))?.lookupAttempts).toBe(
      identification === "not_needed" ? 0 : 2,
    );
    for (const [name, input] of [
      ["get_open_work_orders", {}],
      ["add_work_order_note", { work_order_id: "x", note: "x" }],
      [
        "create_work_order",
        { title: "Repair", description: "Leaking", category: "plumbing", priority: "routine" },
      ],
    ] as const) {
      const result = await tools.run(name, input);
      expect(result.isError).toBe(true);
      expect(result.output).toContain("Workflow operation unavailable");
    }
  },
);
