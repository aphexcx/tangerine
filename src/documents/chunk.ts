export function chunkText(text: string, maxChars = 1200): string[] {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];
  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const headingMax = Math.min(HEADING_MAX_CHARS, Math.floor(maxChars / 2));

  const chunks: string[] = [];
  let current = "";
  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };
  const emit = (piece: string) => {
    if (current.length + piece.length + 2 > maxChars) flush();
    current = current ? `${current}\n\n${piece}` : piece;
  };

  let heading = "";
  for (const paragraph of paragraphs) {
    if (isHeading(paragraph, headingMax)) {
      if (heading && heading.length + paragraph.length + 2 > headingMax) {
        emit(heading);
        heading = "";
      }
      heading = heading ? `${heading}\n\n${paragraph}` : paragraph;
      continue;
    }
    const prefix = heading ? `${heading}\n\n` : "";
    heading = "";
    const budget = maxChars - prefix.length;
    const pieces = paragraph.length > budget ? splitLong(paragraph, budget) : [paragraph];
    pieces.forEach((piece, i) => {
      emit(i === 0 ? `${prefix}${piece}` : piece);
    });
  }
  if (heading) emit(heading);
  flush();
  return chunks;
}

const HEADING_MAX_CHARS = 120;

function isHeading(paragraph: string, headingMax: number): boolean {
  if (paragraph.length > headingMax || paragraph.includes("\n")) return false;
  return paragraph.startsWith("#") || !/[.!?]["')\]]*$/.test(paragraph);
}

function splitLong(paragraph: string, maxChars: number): string[] {
  const sentences = paragraph.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) ?? [paragraph];
  const out: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      if (current) out.push(current.trim());
      current = "";
      for (let i = 0; i < sentence.length; i += maxChars)
        out.push(sentence.slice(i, i + maxChars).trim());
      continue;
    }
    if (current.length + sentence.length > maxChars) {
      out.push(current.trim());
      current = "";
    }
    current += sentence;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}
