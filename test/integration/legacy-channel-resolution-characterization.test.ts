import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CallStore } from "../../src/calls/store.js";
import { createWidgetKey, findWidgetKey } from "../../src/channels/web/store.js";
import { smsNumbers } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import type { RetellApi, RetellCall } from "../../src/retell/client.js";
import { RetellCalls } from "../../src/retell/service.js";
import { findSmsNumber } from "../../src/sms/store.js";
import { seedOrg, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
beforeEach(() => truncateAll(db));
afterAll(() => sqlite.close());

describe("legacy channel property resolution", () => {
  it("uses distinct Twilio voice, SMS and widget mappings", async () => {
    const voice = await seedOrg(db, { phoneNumber: "voice-destination" });
    const sms = await seedOrg(db, { phoneNumber: null });
    const web = await seedOrg(db, { phoneNumber: null });
    await db.insert(smsNumbers).values({
      orgId: sms.orgId,
      propertyId: sms.propertyId,
      e164: "sms-destination",
      provider: "telnyx",
      messagingProfileId: "profile",
    });
    const widget = await createWidgetKey(db, {
      orgId: web.orgId,
      propertyId: web.propertyId,
      allowedOrigins: ["https://example.test"],
      branding: {},
    });
    const store = new CallStore(db);
    expect((await store.findPropertyByPhone("voice-destination"))?.id).toBe(voice.propertyId);
    expect(await store.findPropertyByPhone("sms-destination")).toBeNull();
    expect((await findSmsNumber(db, "sms-destination"))?.propertyId).toBe(sms.propertyId);
    expect(await findSmsNumber(db, "voice-destination")).toBeNull();
    expect((await findWidgetKey(db, widget.key))?.propertyId).toBe(web.propertyId);
    expect(await findWidgetKey(db, "unknown-key")).toBeNull();
  });

  it("requires the Retell agent and destination pair and uses its bound property", async () => {
    const first = await seedOrg(db, { phoneNumber: null });
    const second = await seedOrg(db, { phoneNumber: null });
    const remote = {
      call_id: "call-a",
      call_type: "phone_call",
      direction: "inbound",
      agent_id: "agent-a",
      to_number: "destination-a",
      from_number: "caller",
      call_status: "ongoing",
    } as RetellCall;
    const getCall = vi.fn(async () => remote);
    const createRetellInbound = vi.fn(async (input) => input);
    const service = new RetellCalls(
      {
        db,
        config: {
          RETELL_BINDINGS: [
            { agentId: "agent-a", phoneNumber: "destination-a", propertyId: first.propertyId },
            { agentId: "agent-b", phoneNumber: "destination-b", propertyId: second.propertyId },
          ],
        },
        callStore: { createRetellInbound, findByProviderId: vi.fn(async () => null) },
      } as unknown as Deps,
      { getCall } as unknown as RetellApi,
    );
    const result = await service.resolve("call-a");
    expect(result.binding.propertyId).toBe(first.propertyId);
    expect(createRetellInbound).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: first.orgId, propertyId: first.propertyId }),
    );
    remote.to_number = "destination-b";
    await expect(service.resolve("call-a")).rejects.toMatchObject({ status: 403 });
    expect(createRetellInbound).toHaveBeenCalledOnce();
  });
});
