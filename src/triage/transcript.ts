import type { CallChannel, CallTurn, TurnRole } from "../db/schema.js";

const DTMF_ONLY = /^\s*\[DTMF [0-9*#]+\]\s*$/i;

export const isDtmfOnly = (content: string): boolean => DTMF_ONLY.test(content);

export const dtmfTurnContent = (digit: string): string => `[DTMF ${digit}]`;

export function transcriptFromTurns(turns: CallTurn[], channel: CallChannel = "voice"): string {
  const userLabel = channel === "voice" ? "Caller" : "User";
  const render: Record<TurnRole, (t: CallTurn) => string> = {
    caller: (t) => `${userLabel}: ${t.content}`,
    agent: (t) => `Agent: ${t.content}`,
    tool: (t) => `Agent used ${t.toolName ?? "tool"}: ${t.content}`,
    system: (t) => `System: ${t.content}`,
  };
  return [...turns]
    .sort((a, b) => a.seq - b.seq)
    .map((t) => render[t.role](t))
    .join("\n");
}

export function hasCallerSpeech(turns: CallTurn[]): boolean {
  return turns.some(
    (t) => t.role === "caller" && t.content.trim().length > 0 && !isDtmfOnly(t.content),
  );
}
