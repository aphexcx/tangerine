import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import { EMERGENCY_DEFINITION } from "../../src/agent/emergency.js";
import { buildTools, farewellFits, type ToolContext } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { CallStore } from "../../src/calls/store.js";
import { profileFor } from "../../src/channels/types.js";
import type { Db } from "../../src/db/client.js";
import type { Property, Resident, Unit, WorkOrder } from "../../src/db/schema.js";
import { calls, events } from "../../src/db/schema.js";

const now = new Date("2026-11-02T15:04:00Z");

const property: Property = {
  id: "prop_1",
  orgId: "org_1",
  name: "Maple Court",
  address: "100 Maple St",
  phoneNumber: "+15550001000",
  timezone: "America/New_York",
  emergencyContactPhone: "+15550009999",
  fireSafetyNoticeEnabled: true,
  fireSafetyNoticeText: null,
  notes: null,
  createdAt: now,
  updatedAt: now,
};
const unit: Unit = { id: "unit_4b", propertyId: "prop_1", label: "4B", createdAt: now };
const resident: Resident = {
  id: "res_1",
  orgId: "org_1",
  unitId: "unit_4b",
  name: "Jane Doe",
  firstName: null,
  phone: "+15550002000",
  email: null,
  createdAt: now,
  updatedAt: now,
};
function workOrder(over: Partial<WorkOrder> = {}): WorkOrder {
  return {
    id: "wo_1",
    orgId: "org_1",
    propertyId: "prop_1",
    unitId: "unit_4b",
    residentId: "res_1",
    callId: "call_1",
    triageId: null,
    status: "open",
    priority: "routine",
    category: "plumbing",
    title: "Fix leaking faucet",
    description: "Kitchen faucet drips",
    externalRef: null,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}
function callContext(over: Partial<CallContext> = {}): CallContext {
  return {
    callId: "call_1",
    identityEpoch: "epoch-test",
    legacySessionValidated: true,
    callSid: "CA1",
    orgId: "org_1",
    property,
    resident: over.callerVerified ? resident : null,
    unit: over.callerVerified ? unit : null,
    openWorkOrders: [],
    recognition: { tier: "anonymous", reason: "disabled" },
    channel: "voice",
    profile: profileFor("voice"),
    callerVerified: false,
    ...(over.callerVerified
      ? {
          verifiedAt: now,
          lookupEvidence: JSON.stringify({
            residentId: resident.id,
            unitId: unit.id,
            verifiedAt: now.getTime(),
            nonce: "11111111-1111-4111-8111-111111111111",
          }),
          historyBoundary: JSON.stringify({ version: 1, kind: "db", afterSeq: -1 }),
        }
      : {}),
    priorTurns: [],
    fromNumber: "+15550002000",
    startedAt: now,
    ...over,
  };
}

function fakeDb(opts: { selectRows?: unknown[]; failSelect?: boolean } = {}) {
  const inserted: Record<string, unknown>[] = [];
  let ctx = callContext();
  let nextId = 1;
  let lookupAttempts = 0;
  type Query = Promise<unknown> & {
    from: (table: unknown) => Query;
    where: () => Query;
    limit: () => Query;
    innerJoin: () => Query;
    leftJoin: () => Query;
    orderBy: () => Query;
    returning: () => Query;
    for: () => Query;
  };
  const query = (result: unknown): Query => {
    const q: Query = Object.assign(Promise.resolve(result), {
      from: (table: unknown) =>
        table === calls
          ? query([
              {
                id: ctx.callId,
                orgId: ctx.orgId,
                identityEpoch: ctx.identityEpoch,
                residentId: ctx.callerVerified ? ctx.resident?.id : null,
                unitId: ctx.callerVerified ? ctx.unit?.id : null,
                lookupEvidence: ctx.lookupEvidence ?? null,
                historyBoundary:
                  ctx.historyBoundary ?? JSON.stringify({ version: 1, kind: "fresh" }),
                handoffData: null,
              },
            ])
          : q,
      where: () => q,
      limit: () => q,
      innerJoin: () => q,
      leftJoin: () => q,
      orderBy: () => q,
      returning: () => q,
      for: () => q,
    });
    return q;
  };
  const handle = {
    setContext: (value: CallContext) => {
      ctx = value;
    },
    select: (columns?: { id?: unknown }) => {
      if (opts.failSelect) throw new Error("db down");
      if (columns?.id === calls.id) return query([{ id: "call_1", handoffData: null }]);
      return query(opts.selectRows ?? []);
    },
    insert: (table?: unknown) => ({
      values: (v: Record<string, unknown>) => {
        if (table === events) return query([{ ...v, id: `evt_${nextId++}` }]);
        inserted.push(v);
        const row = { ...workOrder(), ...v, id: `wo_new_${nextId++}` };
        return query([row]);
      },
    }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(handle),
    execute: async () => undefined,
    values: async (query: unknown) => {
      if (opts.failSelect) throw new Error("db down");
      const text = JSON.stringify(query);
      if (text.includes("identity_generation")) return [];
      if (text.includes("missing_at")) return [[0]];
      if (text.includes("from residents")) return [[1]];
      return [[0, 0]];
    },
    update: () => ({
      set: (value: Record<string, unknown>) =>
        "lookupAttempts" in value
          ? query(lookupAttempts < 2 ? [{ attempt: ++lookupAttempts }] : [])
          : query([{ ...workOrder(), ...value }]),
    }),
  };
  return { db: handle as unknown as Db, inserted };
}

function toolContext(over: { ctx?: CallContext; db?: Db; openWorkOrders?: WorkOrder[] } = {}) {
  const db = over.db ?? fakeDb().db;
  const ctx = over.ctx ?? callContext();
  (db as unknown as { setContext: (value: CallContext) => void }).setContext(ctx);
  const setResident = vi.fn(async () => undefined);
  const setResidentWithin = vi.fn(async () => undefined);
  const listOpenWorkOrders = vi.fn(async () => over.openWorkOrders ?? []);
  const tc: ToolContext = {
    db,
    callStore: Object.assign(new CallStore(db), {
      setResident,
      setResidentWithin,
      listOpenWorkOrders,
      authorizeIdentity: vi.fn(async () => true),
    }),
    ctx,
    log: pino({ level: "silent" }),
  };
  return { ...tc, setResident, setResidentWithin, listOpenWorkOrders };
}

describe("tool definitions", () => {
  const { definitions } = buildTools(toolContext());

  it("exposes the eight fixed tool names", () => {
    expect(definitions.map((d) => d.name)).toEqual([
      "search_documents",
      "lookup_resident",
      "reject_caller_recognition",
      "get_open_work_orders",
      "add_work_order_note",
      "create_work_order",
      "escalate_emergency",
      "end_call",
    ]);
  });

  it("refers the escalation tool to the definition in the instructions without repeating it", () => {
    expect(definitions.find((d) => d.name === "escalate_emergency")?.description).toContain(
      "emergency definition in the instructions",
    );
    expect(JSON.stringify(definitions)).not.toContain(EMERGENCY_DEFINITION.slice(0, 60));
  });

  it("asks the model to record only what the caller stated, and to ask about electrical hazards", () => {
    const order = definitions.find((d) => d.name === "create_work_order");
    const description = (
      order?.input_schema.properties as Record<string, { description?: string }> | undefined
    )?.description?.description;
    expect(description).toContain("Only what the caller stated");
    expect(description).toContain("never record that something is absent, such as no sparking");
    expect(order?.description).toContain(
      "For an electrical problem, first ask one short question, unless the caller already said: whether there is any sparking, burning smell or heat",
    );
    expect(order?.description).toContain("follow the emergency rules instead");
  });

  it("every schema is strict: additionalProperties false and required lists every property", () => {
    for (const d of definitions) {
      expect(d.strict).toBe(true);
      expect(d.input_schema.additionalProperties).toBe(false);
      const props = Object.keys((d.input_schema.properties ?? {}) as Record<string, unknown>);
      expect([...(d.input_schema.required ?? [])].sort()).toEqual([...props].sort());
    }
  });
});

describe("run: rejection paths", () => {
  it("unknown tool returns isError with the list of available tools", async () => {
    const r = await buildTools(toolContext()).run("dial_vendor", {});
    expect(r.isError).toBe(true);
    expect(r.output).toContain('Unknown tool "dial_vendor"');
    expect(r.output).toContain("create_work_order");
    expect(r.endCall).toBeUndefined();
  });

  it("invalid input is rejected before the handler runs", async () => {
    const tc = toolContext({ db: fakeDb({ failSelect: true }).db });
    const r = await buildTools(tc).run("search_documents", { query: "" });
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/Invalid input for search_documents: query/);
  });

  it("enum violations are rejected", async () => {
    const r = await buildTools(toolContext()).run("create_work_order", {
      title: "x",
      description: "y",
      category: "roof",
      priority: "routine",
      access_notes: null,
    });
    expect(r.isError).toBe(true);
    expect(r.output).toContain("category");
  });

  it("non-object input is rejected", async () => {
    const r = await buildTools(toolContext()).run("end_call", "resolved");
    expect(r.isError).toBe(true);
  });

  it("handler exceptions become isError results and never throw", async () => {
    const tc = toolContext({ db: fakeDb({ failSelect: true }).db });
    const r = await buildTools(tc).run("search_documents", { query: "water heater" });
    expect(r.isError).toBe(true);
    expect(r.output).toContain("search_documents tool failed");
  });

  it("lookup_resident rejects a missing name or unit label before querying", async () => {
    const tc = toolContext({ db: fakeDb({ failSelect: true }).db });
    const tools = buildTools(tc);
    for (const input of [
      { name: null, unit_label: null },
      { name: "jane", unit_label: null },
      { name: null, unit_label: "4B" },
      { name: " ", unit_label: "4B" },
    ]) {
      const r = await tools.run("lookup_resident", input);
      expect(r.isError).toBe(true);
      expect(r.output).toMatch(/Invalid input for lookup_resident/);
    }
    expect(tc.setResidentWithin).not.toHaveBeenCalled();
  });
});

describe("reject_caller_recognition", () => {
  it("answers a rejection it cannot apply the same way whether or not the number matched anyone", async () => {
    const unrecognized = await buildTools(toolContext({ ctx: callContext() })).run(
      "reject_caller_recognition",
      {},
    );
    const unmatched = await buildTools(
      toolContext({
        ctx: callContext({
          recognition: {
            tier: "recognized",
            residentId: resident.id,
            unitId: unit.id,
            firstName: "Jane",
          },
        }),
      }),
    ).run("reject_caller_recognition", {});
    expect(unrecognized.isError).toBe(true);
    expect(unmatched).toEqual(unrecognized);
  });
});

describe("get_open_work_orders", () => {
  it("does not treat a Retell From match as verified identity", async () => {
    const ctx = callContext({
      provider: "retell",
      providerCallId: "call_retell",
      callSid: null,
      toolPolicy: "single_call_work_order",
      resident,
      unit,
      openWorkOrders: [workOrder()],
    });
    const r = await buildTools(toolContext({ ctx })).run("get_open_work_orders", {});
    expect(r.isError).toBe(true);
    expect(ctx.callerVerified).toBe(false);
    expect(r.output).not.toMatch(/Jane|Doe|4B|faucet/);
  });

  it("refuses until lookup_resident confirmed the caller", async () => {
    const ctx = callContext({ openWorkOrders: [workOrder()], resident, unit });
    const r = await buildTools(toolContext({ ctx })).run("get_open_work_orders", {});
    expect(r.isError).toBe(true);
    expect(r.output).toContain("lookup_resident");
    expect(r.output).not.toContain("faucet");
  });

  it("reports none", async () => {
    const ctx = callContext({ callerVerified: true });
    const r = await buildTools(toolContext({ ctx })).run("get_open_work_orders", {});
    expect(r).toEqual({ output: "No open work orders.", isError: false });
  });

  it("lists id, title, status and local created date", async () => {
    const ctx = callContext({
      openWorkOrders: [workOrder({ status: "in_progress" })],
      callerVerified: true,
    });
    const r = await buildTools(toolContext({ ctx })).run("get_open_work_orders", {});
    expect(r.isError).toBe(false);
    expect(r.output).toBe(
      "Work order wo_1: Fix leaking faucet (status in progress, created Nov 2, 2026)\nTo add the caller's new information to one of these, call add_work_order_note with its id. Never say an id aloud.",
    );
    expect(ctx.openWorkOrdersReviewed).toBe(true);
  });
});

describe("lookup_resident", () => {
  const NO_MATCH = "No single resident matched";

  it("confirms the caller and links the call when the stated name matches the unit's resident", async () => {
    const ctx = callContext();
    const tc = toolContext({
      ctx,
      db: fakeDb({ selectRows: [{ resident, unit }] }).db,
      openWorkOrders: [workOrder()],
    });
    const r = await buildTools(tc).run("lookup_resident", { name: "jane", unit_label: "4b" });
    expect(r.isError).toBe(false);
    expect(r.output).toBe("Caller confirmed for unit 4B. The call is now linked.");
    expect(tc.setResidentWithin).toHaveBeenCalledWith(
      expect.anything(),
      "call_1",
      "res_1",
      "unit_4b",
    );
    expect(tc.listOpenWorkOrders).toHaveBeenCalledWith("prop_1", "unit_4b");
    expect(ctx.resident).toBe(resident);
    expect(ctx.unit).toBe(unit);
    expect(ctx.callerVerified).toBe(true);
    expect(ctx.openWorkOrders.map((w) => w.id)).toEqual(["wo_1"]);
  });

  it("accepts the last name or the full name, in any case", async () => {
    for (const name of ["Doe", "JANE DOE", "jane doe."]) {
      const tc = toolContext({ db: fakeDb({ selectRows: [{ resident, unit }] }).db });
      const r = await buildTools(tc).run("lookup_resident", { name, unit_label: "4B" });
      expect(r.output).toContain("Caller confirmed");
    }
  });

  it.each([
    ["48", "forty-eight"],
    ["3B", "three b"],
    ["101", "one oh one"],
    ["101", "one hundred and one"],
  ])("matches spoken unit %s as %s", async (label, spoken) => {
    const matchedUnit = { ...unit, label };
    const tc = toolContext({ db: fakeDb({ selectRows: [{ resident, unit: matchedUnit }] }).db });
    const r = await buildTools(tc).run("lookup_resident", { name: "Jane Doe", unit_label: spoken });
    expect(r.output).toContain("Caller confirmed");
  });

  it("confirms a unit stated as Apt #4B against the unit on file as Apt 4B", async () => {
    const onFile = { ...unit, label: "Apt 4B" };
    const tc = toolContext({ db: fakeDb({ selectRows: [{ resident, unit: onFile }] }).db });
    const r = await buildTools(tc).run("lookup_resident", {
      name: "Jane Doe",
      unit_label: "Apt #4B",
    });
    expect(r.output).toContain("Caller confirmed");
  });

  it.each(["Quill forty eight Smoke resident", "Q u i l l four eight"])(
    "matches spoken name %s without relying on caller ID",
    async (name) => {
      const named = { ...resident, name: "QUILL48 smoke resident" };
      const matchedUnit = { ...unit, label: "QUILL48-smoke" };
      const tc = toolContext({
        db: fakeDb({ selectRows: [{ resident: named, unit: matchedUnit }] }).db,
      });
      const r = await buildTools(tc).run("lookup_resident", {
        name,
        unit_label: "quill forty eight dash smoke",
      });
      expect(r.output).toContain("Caller confirmed");
    },
  );

  it("fails closed when punctuation or a spoken dash hides a unit collision", async () => {
    const first = { ...unit, label: "QUILL48-smoke" };
    const second = { ...unit, id: "unit_2", label: "QUILL48.smoke" };
    const tc = toolContext({
      db: fakeDb({
        selectRows: [
          { resident, unit: first },
          { resident: null, unit: second },
        ],
      }).db,
    });
    const result = await buildTools(tc).run("lookup_resident", {
      name: "Jane Doe",
      unit_label: "quill forty eight dash smoke",
    });
    expect(result.output).toContain("unit label could mean more than one unit");
    expect(tc.setResidentWithin).not.toHaveBeenCalled();
  });

  it("matches a small name transcription error but fails closed on similar residents", async () => {
    const first = { ...resident, name: "Marissa Doe" };
    const other = { ...resident, id: "res_2", name: "Marisol Doe" };
    const unique = toolContext({ db: fakeDb({ selectRows: [{ resident: first, unit }] }).db });
    expect(
      (await buildTools(unique).run("lookup_resident", { name: "Marisa", unit_label: "4B" }))
        .output,
    ).toContain("Caller confirmed");
    const ambiguous = toolContext({
      db: fakeDb({
        selectRows: [
          { resident: first, unit },
          { resident: other, unit },
        ],
      }).db,
    });
    expect(
      (await buildTools(ambiguous).run("lookup_resident", { name: "Marissa", unit_label: "4B" }))
        .output,
    ).toContain("Caller confirmed");
    const similar = { ...resident, id: "res_3", name: "Marissa Roe" };
    const collision = toolContext({
      db: fakeDb({
        selectRows: [
          { resident: first, unit },
          { resident: similar, unit },
        ],
      }).db,
    });
    expect(
      (await buildTools(collision).run("lookup_resident", { name: "Marisa", unit_label: "4B" }))
        .output,
    ).toContain(NO_MATCH);
    expect(collision.setResidentWithin).not.toHaveBeenCalled();
  });

  it("does not use a name to resolve a spoken unit collision", async () => {
    const first = { ...unit, label: "1-12" };
    const second = { ...unit, id: "unit_2", label: "11-2" };
    const tc = toolContext({
      db: fakeDb({
        selectRows: [
          { resident, unit: first },
          { resident: null, unit: second },
        ],
      }).db,
    });
    const r = await buildTools(tc).run("lookup_resident", {
      name: "Jane Doe",
      unit_label: "one twelve",
    });
    expect(r.output).toContain("unit label could mean more than one unit");
    expect(tc.setResidentWithin).not.toHaveBeenCalled();
  });

  it("refuses a spoken-number collision even when one label is exact", async () => {
    const first = { ...unit, label: "101" };
    const second = { ...unit, id: "unit_2", label: "one oh one" };
    const tc = toolContext({
      db: fakeDb({
        selectRows: [
          { resident, unit: first },
          { resident: null, unit: second },
        ],
      }).db,
    });
    const result = await buildTools(tc).run("lookup_resident", {
      name: "Jane Doe",
      unit_label: "101",
    });
    expect(result.output).toContain("unit label could mean more than one unit");
    expect(tc.setResidentWithin).not.toHaveBeenCalled();
  });

  it("does not confirm on a name fragment and never reads the name on file back", async () => {
    for (const name of ["a", "Jan", "Jane Smith", "Doe Jane Roe"]) {
      const ctx = callContext();
      const tc = toolContext({ ctx, db: fakeDb({ selectRows: [{ resident, unit }] }).db });
      const r = await buildTools(tc).run("lookup_resident", { name, unit_label: "4B" });
      expect(r.isError).toBe(false);
      expect(r.output).toContain(NO_MATCH);
      expect(r.output).not.toContain("Jane");
      expect(r.output).not.toContain("Doe");
      expect(tc.setResidentWithin).not.toHaveBeenCalled();
      expect(ctx.resident).toBeNull();
      expect(ctx.callerVerified).toBe(false);
    }
  });

  it("does not confirm or list anyone when several residents of the unit match", async () => {
    const ctx = callContext();
    const other = { ...resident, id: "res_2", name: "Jane Roe" };
    const tc = toolContext({
      ctx,
      db: fakeDb({
        selectRows: [
          { resident, unit },
          { resident: other, unit },
        ],
      }).db,
    });
    const r = await buildTools(tc).run("lookup_resident", { name: "Jane", unit_label: "4b" });
    expect(r.isError).toBe(false);
    expect(r.output).toContain(NO_MATCH);
    expect(r.output).not.toContain("Doe");
    expect(r.output).not.toContain("Roe");
    expect(tc.setResidentWithin).not.toHaveBeenCalled();
    expect(ctx.resident).toBeNull();
    const full = await buildTools(tc).run("lookup_resident", {
      name: "Jane Roe",
      unit_label: "4b",
    });
    expect(full.output).toContain("Caller confirmed");
    expect(ctx.resident).toBe(other);
  });

  it("reports no match for an empty unit without disclosing anything", async () => {
    const tc = toolContext({ db: fakeDb({ selectRows: [] }).db });
    const r = await buildTools(tc).run("lookup_resident", { name: "Nobody", unit_label: "9Z" });
    expect(r.isError).toBe(false);
    expect(r.output).toContain(NO_MATCH);
    expect(tc.setResidentWithin).not.toHaveBeenCalled();
  });
});

describe("create_work_order", () => {
  it("inserts with call context, appends access notes, and adds it to open work orders", async () => {
    const ctx = callContext({ resident, unit, callerVerified: true });
    const { db, inserted } = fakeDb();
    const r = await buildTools(toolContext({ ctx, db })).run("create_work_order", {
      title: "Fix leaking faucet",
      description: "Kitchen faucet drips since Monday. Callback +15550002000.",
      category: "plumbing",
      priority: "routine",
      access_notes: "Lockbox code 1234, one cat.",
    });
    expect(r.isError).toBe(false);
    expect(r.endCall).toBeUndefined();
    expect(r.output).toContain("Work order wo_new_1 created with priority routine");
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      orgId: "org_1",
      propertyId: "prop_1",
      unitId: "unit_4b",
      residentId: "res_1",
      callId: "call_1",
      status: "open",
      category: "plumbing",
      priority: "routine",
      title: "Fix leaking faucet",
      description:
        "Kitchen faucet drips since Monday. Callback +15550002000.\n\nAccess: Lockbox code 1234, one cat.",
    });
    expect(ctx.openWorkOrders.map((w) => w.id)).toEqual(["wo_new_1"]);
  });

  it("refuses with the unit's earlier requests only once the caller is confirmed", async () => {
    const outputs: string[] = [];
    for (const callerVerified of [false, true]) {
      const ctx = callContext({
        resident,
        unit,
        callerVerified,
        openWorkOrders: [workOrder({ callId: "call_earlier" })],
      });
      const r = await buildTools(toolContext({ ctx })).run("create_work_order", {
        title: "Fix the dishwasher",
        description: "The dishwasher does not drain.",
        category: "appliance",
        priority: "routine",
        access_notes: null,
      });
      outputs.push(r.output.split("\n")[0] ?? "");
    }
    expect(outputs.map((line) => line.startsWith("Not created."))).toEqual([false, true]);
  });

  it("refuses only over another call's open request on the confirmed caller's own unit", async () => {
    const ctx = callContext({
      resident,
      unit,
      callerVerified: true,
      openWorkOrders: [
        workOrder({ id: "wo_this_call", callId: "call_1" }),
        workOrder({ id: "wo_other_unit", callId: "call_earlier", unitId: "unit_9z" }),
      ],
    });
    const { db, inserted } = fakeDb();
    const r = await buildTools(toolContext({ ctx, db })).run("create_work_order", {
      title: "Fix the dishwasher",
      description: "The dishwasher does not drain.",
      category: "appliance",
      priority: "routine",
      access_notes: null,
    });
    expect(r.output.split("\n")[0]).not.toMatch(/^Not created\./);
    expect(inserted).toHaveLength(1);
  });

  it("files nothing for an informational priority, whatever the transport", async () => {
    for (const toolPolicy of [undefined, "single_call_work_order"] as const) {
      const ctx = callContext({
        resident,
        unit,
        callerVerified: true,
        ...(toolPolicy ? { toolPolicy } : {}),
      });
      const { db, inserted } = fakeDb();
      const r = await buildTools(toolContext({ ctx, db })).run("create_work_order", {
        title: "Advise on smoke detector battery",
        description: "Tenant will replace the battery herself.",
        category: "safety",
        priority: "informational",
        access_notes: null,
      });
      expect(r.isError).toBe(false);
      expect(r.output).toMatch(/^Not created\./);
      expect(inserted).toHaveLength(0);
      expect(ctx.openWorkOrders).toHaveLength(0);
    }
  });

  it("leaves unit and resident null when the caller is not identified", async () => {
    const { db, inserted } = fakeDb();
    await buildTools(toolContext({ db })).run("create_work_order", {
      title: "No heat",
      description: "Heat out since last night",
      category: "hvac",
      priority: "urgent",
      access_notes: null,
    });
    expect(inserted[0]).toMatchObject({
      unitId: null,
      residentId: null,
      description: "Heat out since last night\n\nIdentity unverified.",
    });
  });
});

describe("escalate_emergency", () => {
  it("creates an emergency work order and returns an end_call with handoff data", async () => {
    const { db, inserted } = fakeDb();
    const r = await buildTools(toolContext({ db })).run("escalate_emergency", {
      summary: "Gas smell in the kitchen of unit 4B.",
      category: null,
      emergency_type: "gas",
      callback_number: null,
    });
    expect(r.isError).toBe(false);
    expect(inserted[0]).toMatchObject({ priority: "emergency", category: "safety" });
    expect(r.endCall).toEqual({
      reason: "emergency",
      handoffData: {
        summary: "Gas smell in the kitchen of unit 4B.\n\nIdentity unverified.",
        workOrderId: "wo_new_1",
        emergencyType: "gas",
        callbackNumber: null,
      },
    });
  });

  it("uses the given category when one fits better", async () => {
    const { db, inserted } = fakeDb();
    await buildTools(toolContext({ db })).run("escalate_emergency", {
      summary: "Burst pipe flooding the bathroom.",
      category: "plumbing",
    });
    expect(inserted[0]).toMatchObject({ priority: "emergency", category: "plumbing" });
  });
});

describe("end_call", () => {
  it("resolved: returns the farewell instruction and an end_call event without touching the db", async () => {
    const { db, inserted } = fakeDb({ failSelect: true });
    const r = await buildTools(toolContext({ db })).run("end_call", {
      reason: "resolved",
      farewell: "Thanks for calling, goodbye.",
      summary: null,
    });
    expect(r.isError).toBe(false);
    expect(r.output).toBe(
      "Say exactly this farewell now and nothing else: Thanks for calling, goodbye.",
    );
    expect(r.endCall).toEqual({
      reason: "resolved",
      handoffData: { farewell: "Thanks for calling, goodbye." },
    });
    expect(r.farewell).toBe("Thanks for calling, goodbye.");
    expect(inserted).toHaveLength(0);
  });

  it("lets a farewell be spoken as is only when it cannot contradict what was saved", () => {
    const saved = "Saved in this call so far: a repair request.";
    const nothing = "Saved in this call so far: nothing.";
    expect(farewellFits("Your request is logged. Take care.", saved)).toBe(true);
    expect(farewellFits("You're welcome, Robert. Take care.", nothing)).toBe(true);
    expect(farewellFits("Your request is logged. Take care.", nothing)).toBe(false);
    expect(farewellFits("The office will follow up. Bye.", nothing)).toBe(false);
    expect(farewellFits("Take care.", "Saved items could not be confirmed.")).toBe(false);
  });

  it("callback from a confirmed caller with no work order on the call creates a 'Callback requested' work order", async () => {
    const { db, inserted } = fakeDb({ selectRows: [] });
    const ctx = callContext({ callerVerified: true, resident, unit });
    const r = await buildTools(toolContext({ db, ctx })).run("end_call", {
      reason: "callback",
      farewell: "Someone will call you back.",
      summary: "Caller wants to discuss a recurring leak.",
    });
    expect(inserted[0]).toMatchObject({
      title: "Callback requested",
      category: "other",
      priority: "routine",
      description: "Caller wants to discuss a recurring leak.",
    });
    expect(r.endCall).toEqual({
      reason: "callback",
      handoffData: {
        farewell: "Someone will call you back.",
        summary: "Caller wants to discuss a recurring leak.",
        workOrderId: "wo_new_1",
      },
    });
  });

  it("callback from an unconfirmed caller keeps the request on the call and creates no work order", async () => {
    for (const toolPolicy of [undefined, "single_call_work_order"] as const) {
      const { db, inserted } = fakeDb({ selectRows: [] });
      const ctx = callContext({ ...(toolPolicy ? { toolPolicy } : {}) });
      const r = await buildTools(toolContext({ db, ctx })).run("end_call", {
        reason: "callback",
        farewell: "The office will call you back.",
        summary: "Caller from Oak Ridge Apartments wants a disposal fixed.",
      });
      expect(inserted).toHaveLength(0);
      expect(r.output).toBe(
        "Say exactly this farewell now and nothing else: The office will call you back.",
      );
      expect(r.endCall).toEqual({
        reason: "callback",
        handoffData: {
          farewell: "The office will call you back.",
          summary: "Caller from Oak Ridge Apartments wants a disposal fixed.",
        },
      });
    }
  });

  it("callback for a question keeps the request on the call and creates no work order", async () => {
    const { db, inserted } = fakeDb({ selectRows: [] });
    const ctx = callContext({
      callerVerified: true,
      resident,
      unit,
      toolPolicy: "single_call_work_order",
    });
    const r = await buildTools(toolContext({ db, ctx })).run("end_call", {
      reason: "callback",
      farewell: "The office will let you know.",
      summary: "Which smoke detector battery to buy.",
      callback_for: "question",
    });
    expect(inserted).toHaveLength(0);
    expect(r.endCall).toEqual({
      reason: "callback",
      handoffData: {
        farewell: "The office will let you know.",
        summary: "Which smoke detector battery to buy.",
        callbackFor: "question",
      },
    });
  });

  it("question callback on a call with its own order links that order without creating one", async () => {
    const { db, inserted } = fakeDb({ selectRows: [workOrder({ id: "wo_existing" })] });
    const ctx = callContext({
      callerVerified: true,
      resident,
      unit,
      toolPolicy: "single_call_work_order",
    });
    const r = await buildTools(toolContext({ db, ctx })).run("end_call", {
      reason: "callback",
      farewell: "Bye.",
      summary: "Which battery to buy.",
      callback_for: "question",
    });
    expect(inserted).toHaveLength(0);
    expect(r.endCall?.handoffData).toMatchObject({
      workOrderId: "wo_existing",
      callbackFor: "question",
    });
  });

  it("callback with an existing work order on the call does not create another", async () => {
    const { db, inserted } = fakeDb({ selectRows: [{ id: "wo_existing" }] });
    const r = await buildTools(toolContext({ db })).run("end_call", {
      reason: "callback",
      farewell: "Bye.",
      summary: null,
    });
    expect(inserted).toHaveLength(0);
    expect(r.endCall).toEqual({ reason: "callback", handoffData: { farewell: "Bye." } });
  });
});
