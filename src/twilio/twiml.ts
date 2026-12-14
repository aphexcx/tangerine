import twilio from "twilio";
import { speakable } from "../agent/speech.js";

export const RELAY_PATH = "/twilio/relay";

const APOLOGY_TEXT =
  "We are having trouble with the maintenance line right now. Someone from the office will call you back. Goodbye.";

/** https -> wss, http -> ws. Twilio requires wss on public numbers; ws is for local tunnels. */
export function relayWebSocketUrl(publicBaseUrl: string): string {
  const base = publicBaseUrl.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
  return `${base}${RELAY_PATH}`;
}

export function relayTwiml(opts: {
  publicBaseUrl: string;
  callId: string;
  token: string;
  welcomeGreeting: string;
  welcomeGreetingInterruptible?: "any" | "none";
  actionPath: string;
}): string {
  const vr = new twilio.twiml.VoiceResponse();
  const connect = vr.connect({ action: `${opts.publicBaseUrl}${opts.actionPath}`, method: "POST" });
  const relay = connect.conversationRelay({
    url: relayWebSocketUrl(opts.publicBaseUrl),
    welcomeGreeting: speakable(opts.welcomeGreeting),
    welcomeGreetingInterruptible: opts.welcomeGreetingInterruptible ?? "any",
    ttsProvider: "ElevenLabs",
    transcriptionProvider: "Deepgram",
    speechModel: "nova-3-general",
    interruptible: "any",
    interruptSensitivity: "medium",
    ignorebackchannel: "true",
    dtmfDetection: true,
  });
  // Not in the SDK's attribute typings yet; Twilio re-sends setup with connectionType "reconnect".
  relay.conversationRelay.att("applicationReconnect", "true");
  relay.parameter({ name: "callId", value: opts.callId });
  relay.parameter({ name: "token", value: opts.token });
  return vr.toString();
}

export function unknownNumberTwiml(): string {
  return hangupTwiml("This number is not configured for a maintenance line. Goodbye.");
}

export function hangupTwiml(sayText: string): string {
  const vr = new twilio.twiml.VoiceResponse();
  vr.say(speakable(sayText));
  vr.hangup();
  return vr.toString();
}

export function dialTwiml(sayText: string, number: string): string {
  const vr = new twilio.twiml.VoiceResponse();
  vr.say(speakable(sayText));
  vr.dial(number);
  return vr.toString();
}

export function apologyTwiml(): string {
  return hangupTwiml(APOLOGY_TEXT);
}
