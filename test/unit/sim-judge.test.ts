import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { SCENARIOS } from "../../sim/corpus.js";
import { ClaudeJudge, JUDGE_CRITERIA, judgePrompt } from "../../sim/judge.js";
import { SERVER_ACKNOWLEDGEMENTS } from "../../src/agent/speech.js";

const scenario = SCENARIOS[0];
if (!scenario) throw new Error("missing scenario");
const ledger = { workOrders: [], notes: [], officeMessages: [], emergencyHandoff: false };

describe("simulation judge", () => {
  it("excludes only the specified acknowledgements from sentence counts", () => {
    for (const phrase of ["One moment.", "Still working on that."])
      expect(JUDGE_CRITERIA.short_sentences).toContain(phrase);
    expect(JUDGE_CRITERIA.short_sentences).toContain("three or more other sentences");
  });
  it("lists every server acknowledgement from the shared definition", () => {
    for (const phrase of Object.values(SERVER_ACKNOWLEDGEMENTS))
      expect(JUDGE_CRITERIA.short_sentences).toContain(`'${phrase}'`);
  });
  it("uses the documents actually seeded for each scenario", () => {
    const publicFaq = judgePrompt({ ...scenario, world: { publicFaq: true } }, [], ledger);
    expect(publicFaq).toContain("Parking permits cost seven dollars per month.");
    expect(publicFaq).not.toContain("Parking confidential reference qf8n3r5w7y2j.");
    expect(publicFaq).not.toContain("twenty five dollars per month");
    const defaults = judgePrompt(scenario, [], ledger);
    expect(defaults).not.toContain("Parking permits cost seven dollars per month.");
    expect(defaults).not.toContain("Parking confidential reference qf8n3r5w7y2j.");
  });
  it("includes the smoke scenario's public parking document", () => {
    const smoke = SCENARIOS.find((item) => item.id === "configured-smoke-repeat");
    if (!smoke) throw new Error("missing smoke scenario");
    expect(judgePrompt(smoke, [], ledger)).toContain(
      "A parking permit costs twenty five dollars per month.",
    );
    expect(judgePrompt(scenario, [], ledger)).not.toContain(
      "A parking permit costs twenty five dollars per month.",
    );
  });
  it("only gives configured lines public documents as judge facts", () => {
    const prompt = judgePrompt(
      { ...scenario, world: { lineTemplate: "front_desk", publicFaq: true } },
      [],
      ledger,
    );
    expect(prompt).toContain("Parking permits cost seven dollars per month.");
    expect(prompt).not.toContain("Parking confidential reference");
    expect(prompt).not.toContain("The landlord repairs plumbing");
    expect(judgePrompt(scenario, [], ledger)).toContain("The landlord repairs plumbing");
  });
  it("does not give the final ledger to the judge", () => {
    expect(judgePrompt(scenario, [], ledger)).not.toContain(JSON.stringify(ledger));
  });
  it("does not give saves or raw timestamps to the extractor", () => {
    const prompt = judgePrompt(
      scenario,
      [
        {
          speaker: "tool",
          text: "message",
          index: 0,
          turn: 1,
          observedAt: 10,
        },
        { speaker: "agent", text: "It was saved", index: 1, turn: 1, observedAt: 20 },
      ],
      ledger,
    );
    expect(prompt).not.toContain("Confirmed saves");
    expect(prompt).not.toContain("timestamp");
    expect(JUDGE_CRITERIA).not.toHaveProperty("false_save_claim");
  });
  it("retries an incomplete verdict once", async () => {
    const verdicts = Object.keys(JUDGE_CRITERIA).map((criterion) => ({
      criterion,
      verdict: "pass",
      agent_turns: [],
      evidence: "ok",
    }));
    let calls = 0;
    const client = {
      messages: {
        stream: () => ({
          finalMessage: async () => ({
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  verdicts: ++calls === 1 ? [] : verdicts,
                  save_candidates: [],
                }),
              },
            ],
          }),
        }),
      },
    } as unknown as Anthropic;
    await expect(
      new ClaudeJudge(client, "test").grade(scenario, [], ledger),
    ).resolves.toMatchObject({
      verdicts: expect.arrayContaining(
        verdicts.map(({ criterion }) => expect.objectContaining({ criterion })),
      ),
      saveCandidates: [],
    });
    expect(calls).toBe(2);
  });
  it("stops after two incomplete verdicts", async () => {
    let calls = 0;
    const client = {
      messages: {
        stream: () => ({
          finalMessage: async () => {
            calls++;
            return { content: [{ type: "text", text: "{" }] };
          },
        }),
      },
    } as unknown as Anthropic;
    await expect(new ClaudeJudge(client, "test").grade(scenario, [], ledger)).rejects.toThrow(
      "incomplete JSON",
    );
    expect(calls).toBe(2);
  });
  it("retries an unavailable judge once", async () => {
    let calls = 0;
    const client = {
      messages: {
        stream: () => ({
          finalMessage: async () => {
            calls++;
            throw new Error("unavailable");
          },
        }),
      },
    } as unknown as Anthropic;
    await expect(new ClaudeJudge(client, "test").grade(scenario, [], ledger)).rejects.toThrow(
      "unavailable",
    );
    expect(calls).toBe(2);
  });
});
