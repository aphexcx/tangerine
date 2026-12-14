import { createHash } from "node:crypto";
import pino from "pino";
import { describe, expect, it } from "vitest";
import {
  callOpeningMessage,
  conversationOpeningMessage,
  textSystemPrompt,
  voiceSystemPrompt,
} from "../../src/agent/prompts.js";
import { buildTools, type ToolContext } from "../../src/agent/tools.js";
import type { CallContext } from "../../src/agent/types.js";
import { documentKindAllowed, profileFor } from "../../src/channels/types.js";
import type { Property } from "../../src/db/schema.js";

const now = new Date("2026-11-02T15:00:00Z");
const property: Property = {
  id: "property",
  orgId: "org",
  name: "Maple Court",
  address: "100 Maple Street",
  phoneNumber: null,
  timezone: "America/New_York",
  emergencyContactPhone: null,
  fireSafetyNoticeEnabled: true,
  fireSafetyNoticeText: null,
  notes: "Office note for this property",
  createdAt: now,
  updatedAt: now,
};

function context(channel: CallContext["channel"], verified = false): CallContext {
  return {
    callId: "call",
    orgId: "org",
    property,
    resident: null,
    unit: null,
    openWorkOrders: [],
    recognition: { tier: "anonymous", reason: "disabled" },
    channel,
    profile: profileFor(channel),
    callerVerified: verified,
    priorTurns: [],
    fromNumber: null,
    startedAt: now,
  };
}

describe("legacy maintenance characterization", () => {
  it.each([
    ["voice", "e01155290b1cd830fdbdff258e7db8d841219b6bd01f0004d2cf362067235c5f"],
    ["sms", "dc1179d917b6f0e5360d9cefd8ffee2c3dde5e44ffba59ae7f3e05ad74001b13"],
    ["web_chat", "e117711ff0a72752e0402f3bd7ed1dd4bbbe1c32daf72d97017429272284f9ef"],
  ] as const)("keeps the baseline %s system prompt byte for byte", (channel, expected) => {
    const prompt =
      channel === "voice" ? voiceSystemPrompt(property) : textSystemPrompt(context(channel));
    expect(createHash("sha256").update(prompt).digest("hex")).toBe(expected);
  });

  it("keeps voice maintenance, emergency, identity and rent instructions", () => {
    const prompt = voiceSystemPrompt(property);
    expect(prompt).toContain("maintenance line for Maple Court at 100 Maple Street");
    expect(prompt).toContain("address any emergency immediately, before asking for identity");
    expect(prompt).toContain("Make at most two lookup attempts in the entire call");
    expect(prompt).toContain("Continue without verification");
    expect(prompt).toContain("Never discuss rent, payments, lease terms");
    expect(prompt).toContain("Office note for this property");
    expect(prompt).toContain(
      "never write that something is absent, such as no sparking, unless the caller answered a question about it",
    );
  });

  it.each(["sms", "web_chat"] as const)("keeps %s text maintenance instructions", (channel) => {
    const prompt = textSystemPrompt(context(channel));
    expect(prompt).toContain("Address emergencies immediately, before asking for identity");
    expect(prompt).toContain("Make at most two lookup attempts in the conversation");
    expect(prompt).toContain("continue without verification");
    expect(prompt).toContain("Never discuss rent, payments, lease terms");
    expect(prompt).not.toContain("Office note for this property");
    expect(prompt).toContain(channel === "sms" ? "No markdown" : "Light markdown is allowed");
  });

  it("keeps the channel-specific legacy document and property-note rules", () => {
    expect(textSystemPrompt(context("sms", true))).toContain("Office note for this property");
    expect(textSystemPrompt(context("web_chat", true))).not.toContain(
      "Office note for this property",
    );
    for (const channel of ["voice", "sms", "web_chat"] as const) {
      expect(documentKindAllowed(profileFor(channel), false, "faq")).toBe(true);
      expect(documentKindAllowed(profileFor(channel), false, "lease")).toBe(channel === "voice");
      expect(documentKindAllowed(profileFor(channel), true, "lease")).toBe(true);
    }
  });

  it("does not treat recognition as verification in opening context", () => {
    const ctx = context("voice");
    ctx.recognition = { tier: "recognized", firstName: "Jane" } as CallContext["recognition"];
    expect(callOpeningMessage(ctx)).toContain("That is caller ID, not verification");
    expect(callOpeningMessage({ ...ctx, provider: "retell" })).not.toContain("Jane");
    expect(
      conversationOpeningMessage({ ...ctx, channel: "sms", profile: profileFor("sms") }),
    ).toContain("That is caller ID, not verification");
  });

  it.each(["voice", "sms", "web_chat"] as const)(
    "exposes the legacy tool set for %s",
    (channel) => {
      const tools = buildTools({
        ctx: context(channel),
        log: pino({ level: "silent" }),
      } as ToolContext);
      expect(tools.definitions.map((tool) => tool.name)).toEqual([
        "search_documents",
        "lookup_resident",
        "reject_caller_recognition",
        "get_open_work_orders",
        "add_work_order_note",
        "create_work_order",
        "escalate_emergency",
        "end_call",
      ]);
    },
  );
});
