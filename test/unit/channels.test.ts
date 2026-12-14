import pino from "pino";
import { describe, expect, it } from "vitest";
import { EMERGENCY_DEFINITION, emergencyDisposition } from "../../src/agent/emergency.js";
import { conversationOpeningMessage, textSystemPrompt } from "../../src/agent/prompts.js";
import { buildTools } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import type { CallStore } from "../../src/calls/store.js";
import { restoreCallContext } from "../../src/channels/context.js";
import { ConversationHub } from "../../src/channels/hub.js";
import { splitReply } from "../../src/channels/output.js";
import {
  documentKindAllowed,
  isTextChannel,
  PROFILES,
  profileFor,
  propertyNotesAllowed,
} from "../../src/channels/types.js";
import { isTrustedProxy } from "../../src/channels/web/adapter.js";
import { RateLimiter } from "../../src/channels/web/rate-limit.js";
import type { Db } from "../../src/db/client.js";
import type { Property } from "../../src/db/schema.js";

const property: Property = {
  id: "22222222-2222-4222-8222-222222222222",
  orgId: "33333333-3333-4333-8333-333333333333",
  name: "Maple Court",
  address: "100 Maple St",
  phoneNumber: "+15550001000",
  timezone: "America/New_York",
  emergencyContactPhone: "+15550009999",
  fireSafetyNoticeEnabled: true,
  fireSafetyNoticeText: null,
  notes: "Office hours 9-5. After-hours emergencies: call the emergency line.",
  createdAt: new Date("2026-11-02T10:00:00Z"),
  updatedAt: new Date("2026-11-02T10:00:00Z"),
};

function context(over: Partial<CallContext> = {}): CallContext {
  return {
    callId: "11111111-1111-4111-8111-111111111111",
    orgId: property.orgId,
    property,
    resident: null,
    unit: null,
    openWorkOrders: [],
    recognition: { tier: "anonymous", reason: "not_recognized" },
    channel: "web_chat",
    profile: profileFor("web_chat"),
    callerVerified: false,
    priorTurns: [],
    fromNumber: null,
    startedAt: new Date("2026-11-02T15:00:00Z"),
    ...over,
  };
}

describe("channel profiles", () => {
  it("keeps voice speech normalization and disables it for text", () => {
    expect(PROFILES.voice.output.speechNormalization).toBe(true);
    expect(PROFILES.sms.output.speechNormalization).toBe(false);
    expect(PROFILES.web_chat.output.speechNormalization).toBe(false);
    expect(isTextChannel("sms")).toBe(true);
    expect(isTextChannel("web_chat")).toBe(true);
    expect(isTextChannel("voice")).toBe(false);
  });

  it("gates document kinds and property notes by verification", () => {
    expect(documentKindAllowed(PROFILES.sms, false, "policy")).toBe(true);
    expect(documentKindAllowed(PROFILES.sms, false, "lease")).toBe(false);
    expect(documentKindAllowed(PROFILES.sms, true, "lease")).toBe(true);
    expect(documentKindAllowed(PROFILES.web_chat, false, "faq")).toBe(true);
    expect(documentKindAllowed(PROFILES.web_chat, false, "lease")).toBe(false);
    expect(propertyNotesAllowed(PROFILES.voice, false)).toBe(true);
    expect(propertyNotesAllowed(PROFILES.sms, false)).toBe(false);
    expect(propertyNotesAllowed(PROFILES.sms, true)).toBe(true);
    expect(propertyNotesAllowed(PROFILES.web_chat, true)).toBe(false);
  });
});

describe("restoreCallContext", () => {
  it("never treats caller ID or a linked resident as verification", () => {
    const restored = restoreCallContext({
      resident: { id: "r1" } as CallContext["resident"],
      unit: { id: "u1" } as CallContext["unit"],
      pendingEmergencyCallback: false,
    });
    expect(restored.callerVerified).toBe(false);
  });

  it("requires subject-bound lookup evidence", () => {
    const restored = restoreCallContext({
      resident: { id: "r1" } as CallContext["resident"],
      unit: { id: "u1" } as CallContext["unit"],
      pendingEmergencyCallback: true,
      lookupEvidence: JSON.stringify({
        residentId: "r1",
        unitId: "u1",
        verifiedAt: 1,
        nonce: "11111111-1111-4111-8111-111111111111",
      }),
    });
    expect(restored).toEqual({ callerVerified: true, pendingEmergencyCallback: true });
  });

  it("refuses lookup evidence recorded for another resident or unit", () => {
    const evidence = (residentId: string, unitId: string) =>
      JSON.stringify({
        residentId,
        unitId,
        verifiedAt: 1,
        nonce: "11111111-1111-4111-8111-111111111111",
      });
    for (const lookupEvidence of [evidence("r2", "u1"), evidence("r1", "u2")]) {
      expect(
        restoreCallContext({
          resident: { id: "r1" } as CallContext["resident"],
          unit: { id: "u1" } as CallContext["unit"],
          pendingEmergencyCallback: false,
          lookupEvidence,
        }).callerVerified,
      ).toBe(false);
    }
  });

  it("ignores a failed lookup and a lookup without a resident and unit", () => {
    expect(
      restoreCallContext({
        resident: null,
        unit: null,
        pendingEmergencyCallback: false,
        lookupEvidence: JSON.stringify({
          residentId: "r1",
          unitId: "u1",
          verifiedAt: 1,
          nonce: "11111111-1111-4111-8111-111111111111",
        }),
      }).callerVerified,
    ).toBe(false);
    expect(
      restoreCallContext({
        resident: { id: "r1" } as CallContext["resident"],
        unit: { id: "u1" } as CallContext["unit"],
        pendingEmergencyCallback: false,
        lookupEvidence: "malformed",
      }).callerVerified,
    ).toBe(false);
  });
});

describe("splitReply", () => {
  it("returns one chunk for a short reply and nothing for an empty one", () => {
    expect(splitReply("Thanks, that is logged.", PROFILES.sms)).toEqual([
      "Thanks, that is logged.",
    ]);
    expect(splitReply("   ", PROFILES.sms)).toEqual([]);
  });

  it("splits on sentence boundaries near the target", () => {
    const text = `${"A".repeat(180)}. ${"B".repeat(180)}. ${"C".repeat(180)}.`;
    const chunks = splitReply(text, PROFILES.sms);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= PROFILES.sms.output.hardMaxChars)).toBe(true);
  });

  it("keeps every word of an overlong sentence whole inside one chunk", () => {
    const words = Array.from({ length: 90 }, (_, i) => `maintenance${i}`);
    const chunks = splitReply(words.join(" "), PROFILES.sms);
    expect(chunks.length).toBeGreaterThan(1);
    expect(
      chunks.flatMap((chunk) => chunk.split(/\s+/).filter((word) => !words.includes(word))),
    ).toEqual([]);
  });

  it("splits a single overlong sentence on words without cutting one", () => {
    const text = Array.from({ length: 120 }, (_, i) => `word${i}`).join(" ");
    const chunks = splitReply(text, PROFILES.sms);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join(" ")).toBe(text);
    expect(chunks.every((chunk) => chunk.length <= PROFILES.sms.output.hardMaxChars)).toBe(true);
  });
});

describe("ConversationHub", () => {
  it("purges old buffered events without disconnecting a newly bound subscriber", () => {
    const hub = new ConversationHub();
    hub.publish("call-1", { type: "delta", text: "old" });
    const seen: string[] = [];
    hub.subscribe("call-1", hub.lastEventId("call-1"), (item) => {
      if (item.event.type === "delta") seen.push(item.event.text);
    });
    hub.drop("call-1");
    hub.publish("call-1", { type: "delta", text: "new" });
    expect(seen).toEqual(["new"]);
    const replay: string[] = [];
    hub.subscribe("call-1", 0, (item) => {
      if (item.event.type === "delta") replay.push(item.event.text);
    });
    expect(replay).toEqual(["new"]);
  });

  it("keeps the cursor monotonic when reset precedes subscription", () => {
    const hub = new ConversationHub();
    const last = hub.publish("call-1", { type: "typing" });
    hub.drop("call-1");
    const next = hub.publish("call-1", { type: "delta", text: "new" });
    const seen: number[] = [];
    hub.subscribe("call-1", last, (item) => seen.push(item.id));
    expect(seen).toEqual([next]);
    expect(next).toBeGreaterThan(last);
  });

  it("replays only events after the last id and stops after unsubscribe", () => {
    const hub = new ConversationHub();
    hub.publish("call-1", { type: "typing" });
    const second = hub.publish("call-1", { type: "delta", text: "Hi" });
    const seen: number[] = [];
    const unsubscribe = hub.subscribe("call-1", 1, (item) => seen.push(item.id));
    expect(seen).toEqual([second]);
    hub.publish("call-1", { type: "message", turnId: "t1", text: "Hi" });
    expect(seen).toHaveLength(2);
    unsubscribe();
    expect(hub.lastEventId("call-1")).toBe(0);
    hub.publish("call-1", { type: "closed" });
    expect(seen).toHaveLength(2);
  });

  it("keeps the newest 100 events", () => {
    const hub = new ConversationHub();
    for (let i = 0; i < 105; i += 1) hub.publish("call-1", { type: "typing" });
    const seen: number[] = [];
    hub.subscribe("call-1", 0, (item) => seen.push(item.id));
    expect(seen).toHaveLength(100);
    expect(seen[0]).toBe(6);
    expect(hub.lastEventId("call-1")).toBe(105);
  });
});

describe("trusted proxy matching", () => {
  it("normalizes IPv4-mapped IPv6 peers and rejects a mapped CIDR outside its range", () => {
    expect(isTrustedProxy("::ffff:10.200.0.1", ["10.200.0.0/16"])).toBe(true);
    expect(isTrustedProxy("::ffff:10.201.0.1", ["10.200.0.0/16"])).toBe(false);
    expect(isTrustedProxy("::ffff:10.0.0.5", ["10.0.0.0/24"])).toBe(true);
    expect(isTrustedProxy("10.0.0.5", ["10.0.0.0/24"])).toBe(true);
    expect(isTrustedProxy("2001:db8::1", ["2001:db8::/32"])).toBe(true);
    expect(isTrustedProxy("2001:db9::1", ["2001:db8::/32"])).toBe(false);
  });
});

describe("RateLimiter", () => {
  it("allows up to the limit in a window and resets after it", () => {
    const limiter = new RateLimiter();
    expect(limiter.take("k", 2, 1000)).toBe(true);
    expect(limiter.take("k", 2, 1000)).toBe(true);
    expect(limiter.take("k", 2, 1000)).toBe(false);
    limiter.reset();
    expect(limiter.take("k", 2, 1000)).toBe(true);
  });
});

describe("text prompts", () => {
  it("carries the emergency definition exactly once on SMS and web chat", () => {
    for (const prompt of [
      textSystemPrompt(context({ channel: "sms", profile: PROFILES.sms })),
      textSystemPrompt(context()),
    ])
      expect(prompt.split(EMERGENCY_DEFINITION)).toHaveLength(2);
  });

  it("writes plain SMS copy and withholds property notes until verification", () => {
    const sms = textSystemPrompt(context({ channel: "sms", profile: PROFILES.sms }));
    expect(sms).toContain("No markdown");
    expect(sms).toContain("None for this channel until the person is verified.");
    expect(sms).not.toContain("Office hours 9-5");
    const verified = textSystemPrompt(
      context({ channel: "sms", profile: PROFILES.sms, callerVerified: true }),
    );
    expect(verified).toContain("Office hours 9-5");
  });

  it("keeps the text system prompt identical whoever is writing and whenever they write", () => {
    const sms = { channel: "sms" as const, profile: PROFILES.sms };
    const resident = {
      id: "22222222-2222-4222-8222-222222222222",
      name: "Dana Example",
    } as unknown as CallContext["resident"];
    const unit = {
      id: "33333333-3333-4333-8333-333333333333",
      label: "4B",
    } as unknown as CallContext["unit"];
    expect(
      textSystemPrompt(
        context({
          ...sms,
          resident,
          unit,
          fromNumber: "+15551234567",
          startedAt: new Date("2026-11-03T09:30:00Z"),
        }),
      ),
    ).toBe(textSystemPrompt(context(sms)));
  });

  it("never includes property notes in web chat and names the sender number for SMS", () => {
    const web = textSystemPrompt(context());
    expect(web).toContain("None for this channel until the person is verified.");
    expect(web).not.toContain("Office hours 9-5");
    expect(conversationOpeningMessage(context())).toContain("There is no phone number");
    expect(
      conversationOpeningMessage(
        context({ channel: "sms", profile: PROFILES.sms, fromNumber: "+15551234567" }),
      ),
    ).toContain("Sender number: +15551234567");
  });
});

describe("text tool descriptions", () => {
  it("never use voice-only wording", () => {
    const { definitions } = buildTools({
      db: {} as Db,
      callStore: {} as CallStore,
      ctx: context({ channel: "sms", profile: PROFILES.sms }),
      log: pino({ level: "silent" }),
    });
    for (const definition of definitions) {
      expect(definition.description ?? "").not.toMatch(
        /nine one one|phone system|\bcaller\b|transfer/i,
      );
    }
  });
});

describe("text emergency disposition", () => {
  it("tells a life-safety reporter to call 911 and never promises a transfer", () => {
    const disposition = emergencyDisposition(
      { emergencyType: "gas", callbackNumber: null },
      null,
      "web_chat",
    );
    expect(disposition.text).toContain("Call 911 now");
    expect(disposition.text).not.toMatch(/connecting|transferring|hold/i);
    expect(disposition.transferNumber).toBeNull();
  });

  it("asks for a callback number for a property emergency", () => {
    const disposition = emergencyDisposition(
      { emergencyType: "property", callbackNumber: null },
      null,
      "sms",
    );
    expect(disposition.needsCallback).toBe(true);
    expect(disposition.text).toContain("What number should the office call you back on?");
  });
});
