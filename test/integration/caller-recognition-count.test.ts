import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import type { CallerRecognition } from "../../src/integrations/pms/recognition.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const scripted = vi.hoisted(() => ({ next: null as CallerRecognition | null }));

vi.mock("../../src/integrations/pms/recognition.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/integrations/pms/recognition.js")>();
  return {
    ...actual,
    recognizeCaller: (...args: Parameters<typeof actual.recognizeCaller>) =>
      scripted.next ? Promise.resolve(scripted.next) : actual.recognizeCaller(...args),
  };
});

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());
beforeEach(async () => {
  scripted.next = null;
  await truncateAll(db);
});

describe("caller recognition counter", () => {
  it("counts the decision a new call stored once, and a reason outside the catalog as other", async () => {
    const { orgId, propertyId } = await seedOrg(db);
    const add = vi.fn();
    const store = new CallStore(db, {
      callsStarted: { add: () => undefined },
      handoffs: { add: () => undefined },
      callerRecognition: { add },
      callerLookupSeconds: { record: () => undefined },
      leaseFenceRejected: { add: () => undefined },
    } as unknown as NonNullable<ConstructorParameters<typeof CallStore>[1]>);
    scripted.next = { tier: "anonymous", reason: "brand_new_miss" } as unknown as CallerRecognition;
    const input = {
      orgId,
      propertyId,
      twilioCallSid: "CA-recognition-count",
      fromNumber: "+15550000001",
      toNumber: "+15550001000",
    };

    const raceInput = { ...input, twilioCallSid: "CA-recognition-race" };

    const first = await store.createInbound(input);
    const retry = await store.createInbound(input);
    const raced = await Promise.all([
      store.createInbound(raceInput),
      store.createInbound(raceInput),
    ]);

    expect([first.inserted, retry.inserted]).toEqual([true, false]);
    expect(raced.map((call) => call.inserted).sort()).toEqual([false, true]);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls.map(([, attributes]) => attributes.reason)).toEqual(["other", "other"]);
    expect(add.mock.calls.map(([, attributes]) => attributes.tier)).toEqual([
      "anonymous",
      "anonymous",
    ]);
  });
});
