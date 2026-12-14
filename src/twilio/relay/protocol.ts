/**
 * Twilio ConversationRelay WebSocket protocol.
 * Source: https://www.twilio.com/docs/voice/twiml/connect/conversationrelay (websocket messages).
 * Inbound schemas use `.loose()` so new fields Twilio adds do not break parsing.
 */
import { z } from "zod";

export const SetupMessage = z
  .object({
    type: z.literal("setup"),
    sessionId: z.string(),
    accountSid: z.string(),
    callSid: z.string(),
    parentCallSid: z.string().optional(),
    from: z.string(),
    to: z.string(),
    forwardedFrom: z.string().optional(),
    callType: z.string().optional(),
    callerName: z.string().optional(),
    direction: z.string(),
    callStatus: z.string().optional(),
    customParameters: z.record(z.string(), z.string()).default({}),
    connectionType: z.enum(["initial", "reconnect"]).optional(),
    reconnectAttempt: z.number().int().optional(),
  })
  .loose();

export const PromptMessage = z
  .object({
    type: z.literal("prompt"),
    voicePrompt: z.string(),
    lang: z.string().optional(),
    /** false only when partialPrompts is enabled; we only act on last=true. */
    last: z.boolean().default(true),
  })
  .loose();

export const DtmfMessage = z.object({ type: z.literal("dtmf"), digit: z.string() }).loose();

export const InterruptMessage = z
  .object({
    type: z.literal("interrupt"),
    utteranceUntilInterrupt: z.string().default(""),
    durationUntilInterruptMs: z.number().optional(),
  })
  .loose();

export const InfoMessage = z
  .object({ type: z.literal("info"), name: z.string().optional(), value: z.unknown().optional() })
  .loose();

export const ErrorMessage = z
  .object({ type: z.literal("error"), description: z.string().default("") })
  .loose();

export const InboundMessage = z.discriminatedUnion("type", [
  SetupMessage,
  PromptMessage,
  DtmfMessage,
  InterruptMessage,
  InfoMessage,
  ErrorMessage,
]);

export type SetupMessage = z.infer<typeof SetupMessage>;
export type PromptMessage = z.infer<typeof PromptMessage>;
export type DtmfMessage = z.infer<typeof DtmfMessage>;
export type InterruptMessage = z.infer<typeof InterruptMessage>;
export type InfoMessage = z.infer<typeof InfoMessage>;
export type ErrorMessage = z.infer<typeof ErrorMessage>;
export type InboundMessage = z.infer<typeof InboundMessage>;

export function parseInbound(raw: string): InboundMessage | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = InboundMessage.safeParse(json);
  return parsed.success ? parsed.data : null;
}

export type TextMessage = {
  type: "text";
  /** Do not trim: TTS needs the original spacing. */
  token: string;
  /** Marks the end of this talk cycle. */
  last?: boolean;
  lang?: string;
  interruptible?: boolean;
  preemptible?: boolean;
};

export type PlayMessage = {
  type: "play";
  source: string;
  loop?: number;
  preemptible?: boolean;
  interruptible?: boolean;
};

export type SendDigitsMessage = { type: "sendDigits"; digits: string };

export type LanguageMessage = {
  type: "language";
  ttsLanguage?: string;
  transcriptionLanguage?: string;
  hints?: string;
};

export type HintsMessage = { type: "hints"; hints: string };

/** `handoffData` must be a string; JSON-encode structured data and parse it in the action handler. */
export type EndMessage = { type: "end"; handoffData?: string };

export type OutboundMessage =
  | TextMessage
  | PlayMessage
  | SendDigitsMessage
  | LanguageMessage
  | HintsMessage
  | EndMessage;

/** Keys Twilio posts to the <Connect action> URL after the relay session ends. */
export const ConnectActionParams = z
  .object({
    CallSid: z.string(),
    CallStatus: z.string().optional(),
    SessionId: z.string().optional(),
    SessionStatus: z.enum(["ended", "failed", "completed"]).optional(),
    SessionDuration: z.coerce.number().optional(),
    HandoffData: z.string().optional(),
    ErrorCode: z.string().optional(),
    ErrorMessage: z.string().optional(),
  })
  .loose();
export type ConnectActionParams = z.infer<typeof ConnectActionParams>;
