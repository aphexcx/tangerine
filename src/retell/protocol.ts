import { z } from "zod";
import { writtenSpeech } from "../agent/speech.js";

export const MAX_RETELL_FRAME_BYTES = 1_048_576;
export const utteranceSchema = z.object({
  role: z.enum(["agent", "user"]),
  content: z.string().max(20_000),
});
export const transcriptSchema = z.array(utteranceSchema).max(2000);
export type Utterance = z.infer<typeof utteranceSchema>;

function firstWordStart(words: unknown): number | undefined {
  if (!Array.isArray(words)) return undefined;
  for (const word of words) {
    const start = (word as { start?: unknown } | null)?.start;
    if (typeof start === "number" && Number.isFinite(start)) return start;
  }
  return undefined;
}

export function chronological(
  transcript: readonly (Utterance & { words?: unknown })[],
): Utterance[] {
  let latestStartListedBefore = Number.NEGATIVE_INFINITY;
  return transcript
    .map(({ role, content, words }, index) => {
      const start = firstWordStart(words) ?? latestStartListedBefore;
      latestStartListedBefore = Math.max(latestStartListedBefore, start);
      return { utterance: { role, content }, start, index };
    })
    .sort((a, b) => a.start - b.start || a.index - b.index)
    .map(({ utterance }) => utterance);
}

const spokenTranscriptSchema = z
  .array(utteranceSchema.extend({ words: z.unknown().optional() }))
  .max(2000)
  .transform(chronological);

const requestSchema = z.discriminatedUnion("interaction_type", [
  z.object({ interaction_type: z.literal("ping_pong"), timestamp: z.number().int().nonnegative() }),
  z.object({ interaction_type: z.literal("call_details"), call: z.unknown() }),
  z.object({
    interaction_type: z.literal("update_only"),
    transcript: spokenTranscriptSchema,
    turntaking: z.enum(["agent_turn", "user_turn"]).optional(),
  }),
  z.object({
    interaction_type: z.enum(["response_required", "reminder_required"]),
    response_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    transcript: spokenTranscriptSchema,
  }),
]);

export type RetellRequest = z.infer<typeof requestSchema>;
export type ResponseRequest = Extract<RetellRequest, { response_id: number }>;
export type RetellResponse = {
  response_type: "response";
  response_id: number;
  content: string;
  content_complete: boolean;
  end_call?: boolean;
  transfer_number?: string;
  show_transferee_as_caller?: boolean;
  no_interruption_allowed?: boolean;
};
export type RetellOutbound =
  | RetellResponse
  | { response_type: "config"; config: { auto_reconnect: boolean; call_details: boolean } }
  | { response_type: "update_agent"; agent_config: { interruption_sensitivity: number } }
  | { response_type: "ping_pong"; timestamp: number };

export function parseRetellRequest(raw: string): RetellRequest | null {
  if (Buffer.byteLength(raw) > MAX_RETELL_FRAME_BYTES) return null;
  try {
    const result = requestSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export function writtenTranscript<T extends Utterance>(
  transcript: readonly T[],
  sentences: Iterable<string>,
): T[] {
  const list = [...sentences];
  return transcript.map((turn) => {
    if (turn.role !== "agent") return turn;
    const content = writtenSpeech(turn.content, list);
    return content === turn.content ? turn : { ...turn, content };
  });
}

export function spokenTurns(
  transcript: Utterance[],
): { role: "caller" | "agent"; content: string }[] {
  return transcript.map((t) => ({
    role: t.role === "user" ? "caller" : "agent",
    content: t.content,
  }));
}
