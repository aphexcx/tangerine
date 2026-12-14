const LONG_PIECE_CHARS = 120;

const TERMINATORS = new Set([".", "!", "?"]);
const SOFT_BREAKS = new Set([",", ";"]);

const ABBREVIATIONS = /(?:^|[^A-Za-z])(?:Mr|Mrs|Dr|St|Apt|No)$/;

const isWhitespace = (ch: string): boolean => /\s/.test(ch);

export class SentenceSplitter {
  private buffer = "";
  private scanned = 0;

  push(delta: string): string[] {
    if (delta.length === 0) return [];
    this.buffer += delta;
    const pieces: string[] = [];
    let i = this.scanned;
    while (i < this.buffer.length) {
      const cut = this.boundaryEnd(i);
      if (cut === "wait") break;
      if (cut !== null) {
        const piece = this.buffer.slice(0, cut);
        if (piece.trim().length > 0) {
          pieces.push(piece);
          this.buffer = this.buffer.slice(cut);
          i = 0;
          continue;
        }
      }
      i += 1;
    }
    this.scanned = i;
    return pieces;
  }

  flush(): string | null {
    const rest = this.buffer;
    this.buffer = "";
    this.scanned = 0;
    return rest.length > 0 ? rest : null;
  }

  private boundaryEnd(i: number): number | null | "wait" {
    const ch = this.buffer[i];
    if (ch === undefined) return null;
    if (ch === "\n") return i + 1;
    const isTerminator = TERMINATORS.has(ch);
    const pieceLength = i + 2;
    const isSoftBreak = SOFT_BREAKS.has(ch) && pieceLength > LONG_PIECE_CHARS;
    if (!isTerminator && !isSoftBreak) return null;
    const next = this.buffer[i + 1];
    if (next === undefined) return "wait";
    if (!isWhitespace(next)) return null;
    if (ch === "." && ABBREVIATIONS.test(this.buffer.slice(0, i))) return null;
    return i + 2;
  }
}
