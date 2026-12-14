import { SERVER_ACKNOWLEDGEMENTS, withoutServerAcknowledgements } from "../agent/speech.js";
import type { Utterance } from "./protocol.js";

export type StrayTurn = {
  kind: "cut_off" | "filler_cut_off" | "unclear" | "unclear_again";
  text: string;
};

const BACKCHANNEL_WORDS = new Set(
  "ok okay k kay mm mmm hm hmm mhm mmhm mmhmm uh huh um yeah yea yes yep yup right sure alright all got it gotcha oh ah sorry".split(
    " ",
  ),
);
const CLOSING_WORDS = new Set(
  "thats that is all it everything nothing else no nope thank thanks you so much very bye goodbye have a good day great perfect appreciate".split(
    " ",
  ),
);
const ACKNOWLEDGEMENT_WORDS = Object.values(SERVER_ACKNOWLEDGEMENTS).map((phrase) => words(phrase));
const FRAGMENT_WORDS = 3;
const LIFE_SAFETY =
  /\b(?:gas|smoke|fire|carbon monoxide|alarm|nine one one|911|danger|emergency)\b/i;

function words(content: string): string[] {
  return content
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

export function callerSound(content: string): "noise" | "backchannel" | null {
  const text = content.trim();
  if (!/[\p{L}\p{N}]/u.test(text) || /^[([][^)\]]*[)\]][\s.]*$/u.test(text)) return "noise";
  const spoken = words(text);
  return spoken.length <= 3 && spoken.every((word) => BACKCHANNEL_WORDS.has(word))
    ? "backchannel"
    : null;
}

export function callerClosing(content: string): boolean {
  const spoken = words(content);
  return (
    spoken.length > 0 &&
    spoken.every((word) => CLOSING_WORDS.has(word) || BACKCHANNEL_WORDS.has(word)) &&
    spoken.some((word) => CLOSING_WORDS.has(word))
  );
}

function onlyServerHoldPhrasesMaybeCutOff(agent: string): boolean {
  const rest = words(withoutServerAcknowledgements(agent));
  return ACKNOWLEDGEMENT_WORDS.some(
    (phrase) => rest.length <= phrase.length && rest.every((word, index) => phrase[index] === word),
  );
}

function unfinishedShortFragment(content: string): boolean {
  const text = content.trim();
  return (
    words(text).length <= FRAGMENT_WORDS &&
    !/[.?!…]["'”’)\]]*$/u.test(text) &&
    !LIFE_SAFETY.test(text) &&
    !/\d/.test(text)
  );
}

function noiseOnly(turns: readonly Utterance[]): boolean {
  return turns.length > 0 && turns.every((turn) => callerSound(turn.content) === "noise");
}

export function strayCallerTurn(transcript: readonly Utterance[]): StrayTurn | null {
  const agentAt = transcript.findLastIndex((turn) => turn.role === "agent");
  const caller = transcript.slice(agentAt + 1);
  const agent = transcript[agentAt]?.content.trim() ?? "";
  if (!agent || !caller.length || LIFE_SAFETY.test(agent)) return null;
  if (onlyServerHoldPhrasesMaybeCutOff(agent)) {
    if (
      !caller.every(
        (turn) => callerSound(turn.content) !== null || unfinishedShortFragment(turn.content),
      ) ||
      !transcript.slice(0, agentAt).some((turn) => turn.role === "user")
    )
      return null;
    const heard = caller.findLast((turn) => callerSound(turn.content) !== "noise");
    return {
      kind: "filler_cut_off",
      text: `[While you were saying a short hold phrase, only ${heard ? JSON.stringify(heard.content.trim()) : "background noise"} came through from the caller. It is not a new request and nothing went wrong. Do not say a hold phrase again. Give the reply you were about to give to the caller's last real turn, taking those words into account only if they change it. Do not apologize, mention confusion, or say you missed anything.]`,
    };
  }
  if (caller.some((turn) => callerSound(turn.content) === null)) return null;
  if (!/[.?!…]["'”’)\]]*$/u.test(agent)) {
    const heard = caller.findLast((turn) => callerSound(turn.content) === "backchannel");
    return {
      kind: "cut_off",
      text: `[Only ${heard ? JSON.stringify(heard.content.trim()) : "background noise"} came through while you were speaking, and it cut you off. It is not an answer. Say again, in full, only the sentence it cut off, not what you said before it, and leave out any apology in it. Do not apologize, mention confusion, or say you missed anything.]`,
    };
  }
  if (!noiseOnly(caller)) return null;
  const earlierAgentAt = transcript.findLastIndex(
    (turn, index) => index < agentAt && turn.role === "agent",
  );
  return noiseOnly(transcript.slice(earlierAgentAt + 1, agentAt))
    ? {
        kind: "unclear_again",
        text: '[The caller\'s words still could not be made out. Do not ask them to repeat again. Reply with only your last question, asked again in simpler words, with no "sorry" or other apology.]',
      }
    : {
        kind: "unclear",
        text: '[The caller\'s words could not be made out. Reply with one short question asking them to say that again, such as "Could you say that again?" Start with the question itself, with no "sorry" or other apology.]',
      };
}
