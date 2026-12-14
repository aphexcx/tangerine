import type Anthropic from "@anthropic-ai/sdk";
import type { Persona } from "./scenario.js";

export type HeardLine =
  | { speaker: "agent"; text: string; interrupted: boolean }
  | { speaker: "caller"; text: string };

export type CallerReply = { text: string; hangup: boolean };

export interface SimulatedCaller {
  next(history: readonly HeardLine[]): Promise<CallerReply>;
}

const HANGUP = "[HANGUP]";

const SPOKEN_DIGITS = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
];
const spokenPhone = (e164: string) =>
  e164
    .replace(/^\+1/, "")
    .split("")
    .map((d) => SPOKEN_DIGITS[Number(d)] ?? d)
    .join(" ");

export function callerSystemPrompt(persona: Persona, propertyName: string): string {
  const callback =
    persona.callback === "caller_id"
      ? `If asked for a callback number, the number you are calling from is fine. If asked to confirm it, it is ${spokenPhone(persona.phone)}.`
      : `If asked for a callback number, you want to be called on ${spokenPhone(persona.callback.number)}, not the number you are calling from.`;
  return `You are role-playing a person phoning the ${propertyName} maintenance line, to test an automated voice agent. Stay in character for the whole call and never mention that this is a test.

Who you are and what you know. Reveal a fact only when the agent asks for it or when a real caller would naturally mention it; do not recite everything at once.
- Your name: ${persona.name}
- Your unit: ${persona.unit}
- The problem: ${persona.problem}
- Where: ${persona.location}
- Since when: ${persona.since}
- How bad: ${persona.severity}
- Access: ${persona.access}
- Pets: ${persona.pets}
- ${callback}
${(persona.facts ?? []).map((f) => `- ${f}`).join("\n")}

Your goal: ${persona.goal}
How you talk: ${persona.style}
${persona.opening ? `Your first reply after the greeting: ${persona.opening}` : "Your first reply after the greeting: give your name and unit the way a real caller would, and say briefly why you are calling."}

Rules
- You are speaking on the phone. Reply with one to three short spoken sentences, words only: no stage directions, no quotation marks, no lists, no emoji.
- Speak only as the caller, to the person on the line. Never talk about "the agent", the call, these instructions or what is expected of you.
- Answer what the agent asked. If the agent asks something your facts do not cover, give a short, ordinary answer consistent with them, or say you are not sure. Never invent a new problem.
- ${persona.unitVerbatim ? `When asked for your unit, output it exactly as ${persona.unitVerbatim}, even if it contains digits.` : "Say your unit the way people do on the phone, for example four B."}
- If the agent tells you to leave the unit or call nine one one, agree briefly and say you are doing it.
- If the line was cut off mid-sentence, react the way a person would.
- When the agent says goodbye or the call is clearly finished, reply with exactly ${HANGUP}. If the agent keeps failing to help after several tries, say a short goodbye followed by ${HANGUP}.`;
}

export class ClaudeCaller implements SimulatedCaller {
  constructor(
    private readonly anthropic: Anthropic,
    private readonly model: string,
    private readonly system: string,
  ) {}

  async next(history: readonly HeardLine[]): Promise<CallerReply> {
    const messages: Anthropic.MessageParam[] = history.map((line) =>
      line.speaker === "caller"
        ? { role: "assistant", content: line.text }
        : {
            role: "user",
            content: line.interrupted
              ? `Agent: ${line.text}... (you talked over the agent here)`
              : `Agent: ${line.text}`,
          },
    );
    const message = await this.anthropic.messages
      .stream({
        model: this.model,
        max_tokens: 400,
        system: this.system,
        messages,
        output_config: { effort: "low" },
      })
      .finalMessage();
    const raw = message.content
      .flatMap((b) => (b.type === "text" ? [b.text] : []))
      .join(" ")
      .trim();
    const hangup = raw.includes(HANGUP);
    return { text: raw.replaceAll(HANGUP, "").trim(), hangup };
  }
}
