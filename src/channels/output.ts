import type { ChannelProfile } from "./types.js";

function words(text: string, max: number): string[] {
  const parts: string[] = [];
  let current = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (current.length === 0) current = word;
    else if (current.length + 1 + word.length <= max) current += ` ${word}`;
    else {
      parts.push(current);
      current = word;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

export function splitReply(text: string, profile: ChannelProfile): string[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  const hard = profile.output.hardMaxChars || 2000;
  const target = profile.output.targetChars || hard;
  if (trimmed.length <= target) return [trimmed];

  const sentences = trimmed.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [trimmed];
  const chunks: string[] = [];
  let current = "";
  const push = () => {
    if (current.trim().length > 0) chunks.push(current.trim());
    current = "";
  };
  for (const sentence of sentences) {
    const piece = sentence.trim();
    if (piece.length > hard) {
      push();
      const pieces = words(piece, hard);
      for (let i = 0; i < pieces.length; i++) {
        const part = pieces[i] ?? "";
        if (i === pieces.length - 1) current = part;
        else chunks.push(part);
      }
      continue;
    }
    if (current.length === 0) current = piece;
    else if (current.length + 1 + piece.length <= target) current += ` ${piece}`;
    else {
      push();
      current = piece;
    }
  }
  if (current.trim().length > 0) chunks.push(current.trim());
  return chunks.length > 0 ? chunks : [trimmed];
}
