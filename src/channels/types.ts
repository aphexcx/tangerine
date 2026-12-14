import type { DocumentKind } from "../db/schema.js";

export type ChannelKind = "voice" | "sms" | "web_chat";

export type ChannelProfile = {
  kind: ChannelKind;
  output: {
    speechNormalization: boolean;
    filler: boolean;
    markdown: boolean;
    targetChars: number;
    hardMaxChars: number;
    split: "sentence" | "word";
  };
  session: {
    idleTimeoutMs: number;
    maxDurationMs: number;
    rebuildPerMessage: boolean;
  };
  emergency: {
    transferAvailable: boolean;
  };
  context: {
    propertyNotes: "always" | "after_verification" | "never";
    publicDocumentKinds: "all" | DocumentKind[];
    verifiedDocumentKinds: "all" | DocumentKind[];
  };
  transcript: {
    userLabel: "Caller" | "User";
  };
};

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const VOICE: ChannelProfile = {
  kind: "voice",
  output: {
    speechNormalization: true,
    filler: true,
    markdown: false,
    targetChars: 0,
    hardMaxChars: 0,
    split: "sentence",
  },
  session: { idleTimeoutMs: 0, maxDurationMs: 0, rebuildPerMessage: false },
  emergency: { transferAvailable: true },
  context: {
    propertyNotes: "always",
    publicDocumentKinds: "all",
    verifiedDocumentKinds: "all",
  },
  transcript: { userLabel: "Caller" },
};

const SMS: ChannelProfile = {
  kind: "sms",
  output: {
    speechNormalization: false,
    filler: false,
    markdown: false,
    targetChars: 300,
    hardMaxChars: 480,
    split: "sentence",
  },
  session: { idleTimeoutMs: 12 * HOUR, maxDurationMs: 7 * DAY, rebuildPerMessage: true },
  emergency: { transferAvailable: false },
  context: {
    propertyNotes: "after_verification",
    publicDocumentKinds: ["policy", "faq", "emergency_procedure"],
    verifiedDocumentKinds: "all",
  },
  transcript: { userLabel: "User" },
};

const WEB_CHAT: ChannelProfile = {
  kind: "web_chat",
  output: {
    speechNormalization: false,
    filler: false,
    markdown: true,
    targetChars: 800,
    hardMaxChars: 2000,
    split: "sentence",
  },
  session: { idleTimeoutMs: 30 * 60_000, maxDurationMs: 8 * HOUR, rebuildPerMessage: true },
  emergency: { transferAvailable: false },
  context: {
    propertyNotes: "never",
    publicDocumentKinds: ["policy", "faq", "emergency_procedure"],
    verifiedDocumentKinds: "all",
  },
  transcript: { userLabel: "User" },
};

export const PROFILES: Record<ChannelKind, ChannelProfile> = {
  voice: VOICE,
  sms: SMS,
  web_chat: WEB_CHAT,
};

export function profileFor(kind: ChannelKind): ChannelProfile {
  return PROFILES[kind];
}

export const isTextChannel = (kind: ChannelKind): kind is "sms" | "web_chat" => kind !== "voice";

export function documentKindAllowed(
  profile: ChannelProfile,
  callerVerified: boolean,
  kind: DocumentKind,
): boolean {
  const allowed = callerVerified
    ? profile.context.verifiedDocumentKinds
    : profile.context.publicDocumentKinds;
  return allowed === "all" || allowed.includes(kind);
}

export function propertyNotesAllowed(profile: ChannelProfile, callerVerified: boolean): boolean {
  return (
    profile.context.propertyNotes === "always" ||
    (profile.context.propertyNotes === "after_verification" && callerVerified)
  );
}
