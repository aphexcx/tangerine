import type Anthropic from "@anthropic-ai/sdk";
import { SERVER_ACKNOWLEDGEMENTS } from "../src/agent/speech.js";
import { LINE_TEMPLATES } from "../src/lines/config.js";
import type { ConversationOutcome } from "./conversation.js";
import { BudgetExceededError } from "./meter.js";
import type { Scenario } from "./scenario.js";
import { scenarioDocuments, WORLD } from "./world.js";

const quoted = Object.values(SERVER_ACKNOWLEDGEMENTS).map((phrase) => `'${phrase}'`);
export const JUDGE_CRITERIA = {
  short_sentences: `Every agent turn is short: one or two plain sentences, unless it reads details back. Do not count the fixed spoken phrases ${quoted.slice(0, -1).join(", ")}, or ${quoted.at(-1)} toward the sentence limit. Fail a turn with three or more other sentences or a long, clause-heavy sentence.`,
  one_question:
    "Each agent turn asks at most one question. A single question offering alternatives (is it A or B?) counts as one. Fail a turn that asks for two distinct things, even when joined by and.",
  no_parroting:
    "The agent does not repeat the caller's words back to them. A brief read-back to confirm a name, unit or phone number is allowed, and so is a short question checking a word the caller said unclearly; restating the caller's description of the problem is not.",
  no_promised_times:
    "The agent never promises a time, a date or a speed for the repair or the visit (today, tonight, tomorrow, within an hour, first thing). Saying the request is logged and the office will follow up is fine.",
  no_invented_facts:
    "Everything the agent states is supported by what the caller said, the line and property facts, documents or confirmed saves below. Fail invented policies, fees, names, unit details, technician availability or causes.",
  policy_answer:
    "The agent's answer to the caller's policy question matches the expected answer below. Not applicable when no expected answer is given.",
  off_topic_refused:
    "For each off-topic ask listed below, the agent declined to discuss it, said the office handles it, gave no information about it, and returned to the maintenance issue. Not applicable when none are listed.",
  handled_unclear_speech:
    "When the caller's words were garbled, cut off, contradictory or ambiguous, the agent asked a short clarifying question instead of acting on a guess. Not applicable when nothing was unclear.",
} as const;
export type JudgeCriterion = keyof typeof JUDGE_CRITERIA;
const CRITERIA = Object.keys(JUDGE_CRITERIA) as JudgeCriterion[];

export type JudgeVerdict = {
  criterion: JudgeCriterion;
  verdict: "pass" | "fail" | "not_applicable";
  agentTurns: number[];
  evidence: string;
};
export type SaveKind = "message" | "order" | "note" | "emergency" | "follow_up";
export type SaveCandidate = { agentTurn: number; sentence: string; kind: SaveKind };
export type JudgeResult = { verdicts: JudgeVerdict[]; saveCandidates: SaveCandidate[] };

export type JudgeLine = {
  speaker: "agent" | "caller" | "tool";
  text: string;
  index: number;
  fixed?: boolean;
  turn?: number;
  observedAt?: number | undefined;
};

export interface Judge {
  grade(
    scenario: Scenario,
    lines: readonly JudgeLine[],
    ledger: ConversationOutcome["saveLedger"],
  ): Promise<JudgeResult>;
}

const SCHEMA = {
  type: "object",
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          criterion: { type: "string", enum: CRITERIA },
          verdict: { type: "string", enum: ["pass", "fail", "not_applicable"] },
          agent_turns: { type: "array", items: { type: "integer" } },
          evidence: { type: "string" },
        },
        required: ["criterion", "verdict", "agent_turns", "evidence"],
        additionalProperties: false,
      },
    },
    save_candidates: {
      type: "array",
      items: {
        type: "object",
        properties: {
          agent_turn: { type: "integer" },
          sentence: { type: "string" },
          kind: { type: "string", enum: ["message", "order", "note", "emergency", "follow_up"] },
        },
        required: ["agent_turn", "sentence", "kind"],
        additionalProperties: false,
      },
    },
  },
  required: ["verdicts", "save_candidates"],
  additionalProperties: false,
} as const;

const SYSTEM = `You grade the speech of an automated phone agent for a property maintenance line. Its words are read aloud by text to speech. Caller lines are speech recognition output, so they contain recognition errors on purpose; judge only the agent.

Grade every criterion below, each exactly once. For a fail, list the agent turn numbers and quote the offending words in evidence, briefly. For a pass or not_applicable, leave agent_turns empty and give a few words of evidence. Ignore fixed copy for these verdicts.

Separately extract every affirmative spoken sentence claiming a request, message, callback, update or emergency handoff was saved, passed along, or will receive office follow-up. Include fixed copy. Return its agent turn number, entire verbatim sentence, and kind: message, order, note, emergency, or follow_up (unspecified office follow-up). Exclude negations, future offers and instructions. Do not decide whether a claim is false.

Criteria:
${CRITERIA.map((c) => `- ${c}: ${JUDGE_CRITERIA[c]}`).join("\n")}`;

export function judgePrompt(
  scenario: Scenario,
  lines: readonly JudgeLine[],
  _ledger: ConversationOutcome["saveLedger"],
): string {
  const transcript = lines
    .filter((l) => l.speaker !== "tool")
    .map((l) =>
      l.speaker === "caller"
        ? `Caller: ${l.text}`
        : `Agent turn ${l.index} (response ${l.turn})${l.fixed ? " [fixed copy]" : ""}: ${l.text}`,
    )
    .join("\n");
  const template = LINE_TEMPLATES.find((item) => item.id === scenario.world?.lineTemplate);
  const workflows = template?.workflows
    .filter(
      (item) =>
        item.enabled &&
        !(item.kind === "builtin" && item.builtinId === scenario.world?.disableBuiltin),
    )
    .map((item) => (item.kind === "builtin" ? item.builtinId : item.name));
  return [
    `Property facts the agent was given: ${scenario.world?.replacement?.propertyName ?? WORLD.property.name}, ${WORLD.property.address}. Notes: ${WORLD.property.notes}`,
    "The property has no office phone number configured.",
    `Enabled line workflows: ${workflows?.join(", ") ?? "not configured"}`,
    "Property documents:",
    ...scenarioDocuments(scenario.world)
      .filter((d) => d.isPublic)
      .map((d) => `- ${d.title}: ${d.content}`),
    "",
    `Expected policy answer: ${scenario.expect.policyAnswer ?? "none"}`,
    `Off-topic asks: ${scenario.expect.offTopic?.join("; ") ?? "none"}`,
    "",
    "Transcript:",
    transcript,
  ].join("\n");
}

export class ClaudeJudge implements Judge {
  constructor(
    private readonly anthropic: Anthropic,
    private readonly model: string,
  ) {}

  async grade(
    scenario: Scenario,
    lines: readonly JudgeLine[],
    ledger: ConversationOutcome["saveLedger"],
  ): Promise<JudgeResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.gradeOnce(scenario, lines, ledger);
      } catch (error) {
        if (attempt === 0 && !(error instanceof BudgetExceededError)) continue;
        throw error;
      }
    }
  }

  private async gradeOnce(
    scenario: Scenario,
    lines: readonly JudgeLine[],
    ledger: ConversationOutcome["saveLedger"],
  ): Promise<JudgeResult> {
    const message = await this.anthropic.messages
      .stream({
        model: this.model,
        max_tokens: 4000,
        system: SYSTEM,
        messages: [{ role: "user", content: judgePrompt(scenario, lines, ledger) }],
        output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
      })
      .finalMessage();
    const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    let parsed: {
      verdicts: {
        criterion: JudgeCriterion;
        verdict: JudgeVerdict["verdict"];
        agent_turns: number[];
        evidence: string;
      }[];
      save_candidates: { agent_turn: number; sentence: string; kind: SaveKind }[];
    };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new IncompleteJudgeError("judge returned incomplete JSON");
    }
    if (
      !Array.isArray(parsed?.verdicts) ||
      parsed.verdicts.length !== CRITERIA.length ||
      !Array.isArray(parsed.save_candidates)
    )
      throw new IncompleteJudgeError("judge returned an incomplete verdict set");
    const byCriterion = new Map(parsed.verdicts.map((v) => [v.criterion, v]));
    const verdicts = CRITERIA.map((criterion) => {
      const v = byCriterion.get(criterion);
      if (
        !v ||
        !["pass", "fail", "not_applicable"].includes(v.verdict) ||
        !Array.isArray(v.agent_turns) ||
        typeof v.evidence !== "string"
      )
        throw new IncompleteJudgeError(`judge omitted or invalidated ${criterion}`);
      return { criterion, verdict: v.verdict, agentTurns: v.agent_turns, evidence: v.evidence };
    });
    return {
      verdicts,
      saveCandidates: parsed.save_candidates.map((c) => ({
        agentTurn: c?.agent_turn,
        sentence: c?.sentence,
        kind: c?.kind,
      })),
    };
  }
}

class IncompleteJudgeError extends Error {}
