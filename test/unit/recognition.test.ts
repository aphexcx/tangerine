import { describe, expect, it } from "vitest";
import { callOpeningMessage } from "../../src/agent/prompts.js";
import type { CallContext } from "../../src/agent/types.js";
import { profileFor } from "../../src/channels/types.js";
import type { Db } from "../../src/db/client.js";
import type { Property } from "../../src/db/schema.js";
import {
  type CallerRecognition,
  greetingFirstName,
  RECOGNITION_DEADLINE_MS,
  recognizeCaller,
} from "../../src/integrations/pms/recognition.js";
import { createMetrics } from "../../src/metrics.js";
import { retellGreeting } from "../../src/retell/session.js";
import { installOtelMetrics } from "../fakes/otel-metrics.js";

type Row = Record<string, unknown>;
const INPUT = { orgId: "org_1", propertyId: "prop_1", fromNumber: "+18435550101" };
const candidate = (over: Row = {}): Row => ({
  mode: "greet_first_name",
  resident_id: "res_1",
  unit_id: "unit_1",
  first_name: "Priya",
  property_id: "prop_1",
  type: "mobile",
  suppressed: false,
  mirrored: false,
  fresh: false,
  ...over,
});

function fakeDb(answer: Row[] | Error | "hang"): Db & { statements: string[] } {
  const statements: string[] = [];
  const rows = async (): Promise<Row[]> => {
    if (answer === "hang") return new Promise<Row[]>(() => undefined);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const handle = {
    async values(query: unknown) {
      statements.push(JSON.stringify(query).slice(0, 200));
      const answered = await rows();
      if (statements.length === 1) return [[answered[0]?.mode ?? "off"]];
      return answered.map((row) => [
        row.resident_id ?? "",
        row.unit_id ?? "",
        row.first_name ?? null,
        row.property_id ?? "",
        row.type ?? "other",
        row.suppressed ? 1 : 0,
        row.mirrored ? 1 : 0,
        row.fresh ? 1 : 0,
      ]);
    },
  };
  return { ...handle, statements } as unknown as Db & { statements: string[] };
}

const recognize = (answer: Row[] | Error | "hang", fromNumber = INPUT.fromNumber) =>
  recognizeCaller(fakeDb(answer), { ...INPUT, fromNumber });
const miss = (reason: string): CallerRecognition =>
  ({ tier: "anonymous", reason }) as CallerRecognition;

describe("greetingFirstName", () => {
  it("speaks only a single plain first name from the first-name column", () => {
    expect(greetingFirstName("Priya")).toBe("Priya");
    expect(greetingFirstName("  O'Neil ")).toBe("O'Neil");
    expect(greetingFirstName("Jean-Luc")).toBe("Jean-Luc");
    expect(greetingFirstName("D’Andre")).toBe("D’Andre");
    for (const unsafe of [
      null,
      "",
      "Mary Ann",
      "J.R.",
      "Priya2",
      "-Priya",
      "Ünal",
      "A".repeat(31),
    ]) {
      expect(greetingFirstName(unsafe)).toBeNull();
    }
    expect(greetingFirstName("A".repeat(30))).toBe("A".repeat(30));
  });
});

describe("recognizeCaller rules", () => {
  it("recognizes one resident with a unit at the dialed property", async () => {
    expect(await recognize([candidate()])).toEqual({
      tier: "recognized",
      residentId: "res_1",
      unitId: "unit_1",
      firstName: "Priya",
    });
  });

  it("names the first rule a call fails, in order", async () => {
    expect(await recognize([candidate({ mode: "off" })])).toEqual(miss("disabled"));
    expect(await recognize([], "+18435550101")).toEqual(miss("disabled"));
    expect(await recognize([candidate()], "withheld")).toEqual(miss("invalid_number"));
    expect(await recognize([candidate({ resident_id: null, unit_id: null })])).toEqual(
      miss("no_match"),
    );
    expect(
      await recognize([candidate({ type: "work" }), candidate({ resident_id: "res_2" })]),
    ).toEqual(miss("shared"));
    expect(await recognize([candidate({ property_id: "prop_2" })])).toEqual(miss("other_property"));
    expect(await recognize([candidate({ type: "work" })])).toEqual(miss("work_phone"));
    expect(await recognize([candidate({ suppressed: true })])).toEqual(miss("suppressed"));
    expect(await recognize([candidate({ mirrored: true, fresh: false })])).toEqual(miss("stale"));
    expect(await recognize([candidate({ mirrored: true, fresh: true })])).toMatchObject({
      tier: "recognized",
    });
    expect(await recognize([candidate({ first_name: null })])).toEqual(miss("no_first_name"));
    expect(await recognize([candidate({ first_name: "Mary Ann" })])).toEqual(miss("no_first_name"));
  });

  it("reads the organization's mode before the candidate rows", async () => {
    const db = fakeDb([candidate()]);
    await recognizeCaller(db, INPUT);
    expect(db.statements).toHaveLength(2);
    expect(db.statements[0]).toContain("organizations");
  });

  it("is anonymous on any error or a lookup past the deadline", async () => {
    expect(await recognize(new Error("query failed"))).toEqual(miss("error"));
    expect(await recognize(new Error("connection refused"))).toEqual(miss("error"));
    const startedAt = performance.now();
    expect(await recognize("hang")).toEqual(miss("timeout"));
    const elapsed = performance.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(RECOGNITION_DEADLINE_MS - 5);
    expect(elapsed).toBeLessThan(RECOGNITION_DEADLINE_MS + 200);
  });

  it("times every lookup, including one cut off by the deadline", async () => {
    const otel = installOtelMetrics();
    const metrics = createMetrics(otel.meter);
    await recognizeCaller(fakeDb([candidate()]), INPUT, metrics);
    await recognizeCaller(fakeDb("hang"), INPUT, metrics);
    expect(await otel.histogramCount("tangerine.caller.lookup.duration")).toBe(2);
  });
});

describe("recognized greeting and opening message", () => {
  const property = { name: "Maple Court", timezone: "America/New_York" } as Property;
  const recognized: CallerRecognition = {
    tier: "recognized",
    residentId: "res_1",
    unitId: "unit_1",
    firstName: "Priya",
  };
  const ctx = (over: Partial<CallContext>): CallContext => ({
    callId: "call_1",
    orgId: "org_1",
    property,
    resident: null,
    unit: null,
    openWorkOrders: [],
    recognition: { tier: "anonymous", reason: "no_match" },
    channel: "voice",
    profile: profileFor("voice"),
    callerVerified: false,
    priorTurns: [],
    fromNumber: "+18435550101",
    startedAt: new Date("2026-11-04T15:00:00Z"),
    ...over,
  });

  it("asks about the problem first for recognized and anonymous Retell callers", () => {
    expect(retellGreeting(recognized)).toBe(
      "Thanks for calling the maintenance line. What can I help you with?",
    );
    expect(retellGreeting({ tier: "anonymous", reason: "shared" })).toBe(
      "Thanks for calling the maintenance line. What can I help you with?",
    );
  });

  it("tells the model the greeting was caller ID, not verification", () => {
    const opening = callOpeningMessage(ctx({ recognition: recognized }));
    expect(opening).toContain("Caller number: +18435550101.");
    expect(opening).toContain(
      "The greeting asked whether the caller is Priya, because their number matched a resident.",
    );
    expect(opening).toContain(
      "That is caller ID, not verification. Never say a last name, a unit or a request until lookup_resident confirms them. If they say no, call reject_caller_recognition, ask for their name and unit, and never mention the name again.",
    );
    expect(opening).not.toContain("Caller not identified");
  });

  it("keeps the anonymous, rejected and verified openings free of the first name", () => {
    expect(callOpeningMessage(ctx({}))).toContain(
      "Caller not identified. Address the problem and any emergency first",
    );
    const rejected = callOpeningMessage(
      ctx({ recognition: { tier: "anonymous", reason: "rejected" } }),
    );
    expect(rejected).toContain("Never mention that name again");
    expect(rejected).not.toContain("Priya");
    const verified = callOpeningMessage(
      ctx({ recognition: recognized, callerVerified: true, toolPolicy: "single_call_work_order" }),
    );
    expect(verified).toContain("confirmed by lookup_resident");
    expect(verified).not.toContain("Priya");
  });
});
