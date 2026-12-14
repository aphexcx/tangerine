import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { ClaudeCaller, callerSystemPrompt } from "../../sim/caller.js";
import { SCENARIOS } from "../../sim/corpus.js";
import type { Persona } from "../../sim/scenario.js";

const persona: Persona = {
  name: "Dana Whitfield",
  unit: "4B",
  phone: "+18435550105",
  callback: "caller_id",
  problem: "The closet door is off its track.",
  location: "Bedroom closet",
  since: "Yesterday",
  severity: "Annoying",
  access: "Any time",
  pets: "A cat",
  style: "Brief",
  goal: "Get the door fixed",
  facts: ["The door is a sliding mirror door.", "The bottom guide snapped."],
};

describe("simulated caller", () => {
  it("sends the caller model only what was said, with no tools", async () => {
    const requests: Record<string, unknown>[] = [];
    const anthropic = {
      messages: {
        stream(params: Record<string, unknown>) {
          requests.push(params);
          return {
            finalMessage: async () => ({ content: [{ type: "text", text: "Bye [HANGUP]" }] }),
          };
        },
      },
    } as unknown as Anthropic;
    const reply = await new ClaudeCaller(anthropic, "claude-haiku-5-5", "system").next([
      { speaker: "agent", text: "How can I help?", interrupted: false },
      { speaker: "caller", text: "My door is broken." },
      { speaker: "agent", text: "Let me file that", interrupted: true },
    ]);
    expect(reply).toEqual({ text: "Bye", hangup: true });
    expect(requests).toHaveLength(1);
    expect(Object.keys(requests[0] ?? {}).sort()).toEqual([
      "max_tokens",
      "messages",
      "model",
      "output_config",
      "system",
    ]);
    expect(requests[0]?.messages).toEqual([
      { role: "user", content: "Agent: How can I help?" },
      { role: "assistant", content: "My door is broken." },
      { role: "user", content: "Agent: Let me file that... (you talked over the agent here)" },
    ]);
  });

  it("tells the caller model to reveal each fact only when it is asked for", () => {
    const prompt = callerSystemPrompt(persona, "Maple Court");
    expect(prompt).toContain(
      "Reveal a fact only when the agent asks for it or when a real caller would naturally mention it; do not recite everything at once.",
    );
    for (const fact of persona.facts ?? []) expect(prompt).toContain(`- ${fact}`);
  });

  it("confirms the caller ID for caller_id and gives the other number otherwise", () => {
    expect(callerSystemPrompt(persona, "Maple Court")).toContain(
      "the number you are calling from is fine. If asked to confirm it, it is eight four three five five five zero one zero five.",
    );
    const other = callerSystemPrompt(
      { ...persona, callback: { number: "+18435550199" } },
      "Maple Court",
    );
    expect(other).toContain(
      "you want to be called on eight four three five five five zero one nine nine, not the number you are calling from.",
    );
    expect(other).not.toContain("eight four three five five five zero one zero five");
  });

  it("gives every corpus persona an E.164 caller ID and callback number", () => {
    const e164 = /^\+[1-9]\d{7,14}$/;
    for (const { id, persona: p } of SCENARIOS) {
      expect([id, p.phone]).toEqual([id, expect.stringMatching(e164)]);
      if (p.callback !== "caller_id")
        expect([id, p.callback.number]).toEqual([id, expect.stringMatching(e164)]);
    }
  });
});
