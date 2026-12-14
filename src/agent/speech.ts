const ONES = [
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
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SCALES: [number, string][] = [
  [1e6, " million"],
  [1e3, " thousand"],
  [1, ""],
];
const ORDINALS: Record<string, string> = {
  one: "first",
  two: "second",
  three: "third",
  five: "fifth",
  eight: "eighth",
  nine: "ninth",
  twelve: "twelfth",
};
const LETTER = /\p{L}/u;
const HOLD = /(?:(?:\+?\(?|\$)?\d[\d .,:()+$-]*(?:(?<=\d)[nrst])?|\+?\(|\+|\$)$/i;

function cardinal(n: number): string {
  if (n === 0) return "zero";
  const parts: string[] = [];
  for (const [size, name] of SCALES) {
    const chunk = Math.floor(n / size) % 1000;
    if (chunk === 0) continue;
    const words: string[] = [];
    if (chunk >= 100) words.push(`${ONES[Math.floor(chunk / 100)]} hundred`);
    const rest = chunk % 100;
    if (rest >= 20) {
      words.push(TENS[Math.floor(rest / 10)] ?? "");
      if (rest % 10) words.push(ONES[rest % 10] ?? "");
    } else if (rest > 0) {
      words.push(ONES[rest] ?? "");
    }
    parts.push(words.join(" ") + name);
  }
  return parts.join(" ");
}

function digits(run: string): string {
  return [...run].map((d) => ONES[Number(d)]).join(" ");
}

function number(run: string): string {
  return run.length > 9 ? digits(run) : cardinal(Number(run));
}

function ordinal(n: number): string {
  const words = cardinal(n).split(" ");
  const last = words.pop() ?? "";
  words.push(ORDINALS[last] ?? (last.endsWith("y") ? `${last.slice(0, -1)}ieth` : `${last}th`));
  return words.join(" ");
}

const RULES: [RegExp, (m: RegExpExecArray) => string | undefined][] = [
  [
    /\+?(?:\(\d+\)|\d+)(?:[ .-]?(?:\(\d+\)|\d+))*/y,
    (m) => {
      let token = m[0];
      const count = token.replace(/\D/g, "").length;
      if (count < 7) return undefined;
      if (count === 11 && /^\D*1/.test(token)) token = token.replace("1", "");
      let groups = token.match(/\d+/g) ?? [];
      const [first = ""] = groups;
      if (groups.length === 1 && (first.length === 10 || first.length === 11)) {
        groups = [first.slice(0, -10), first.slice(-10, -7), first.slice(-7, -4), first.slice(-4)];
      }
      return groups.filter(Boolean).map(digits).join(", ");
    },
  ],
  [/([2-9])([ -]?)1\2(?:1)(?![\d-]|[.,]\d|st|nd|rd|th)/iy, (m) => digits(`${m[1]}11`)],
  [
    /(\d{1,2}):(\d\d)(?!\d)/y,
    (m) => {
      const hour = Number(m[1]);
      const minute = Number(m[2]);
      if (hour > 24 || minute > 59) return undefined;
      if (minute === 0) return cardinal(hour);
      return `${cardinal(hour)} ${minute < 10 ? "oh " : ""}${cardinal(minute)}`;
    },
  ],
  [
    /\$(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d\d?))?(?!\d)/y,
    (m) => {
      const whole = (m[1] ?? "").replaceAll(",", "");
      const cents = Number((m[2] ?? "").padEnd(2, "0"));
      const dollars = `${number(whole)} ${Number(whole) === 1 ? "dollar" : "dollars"}`;
      if (cents === 0) return dollars;
      const change = `${cardinal(cents)} ${cents === 1 ? "cent" : "cents"}`;
      return Number(whole) === 0 ? change : `${dollars} and ${change}`;
    },
  ],
  [/(\d{1,3})(?:st|nd|rd|th)/iy, (m) => ordinal(Number(m[1]))],
  [
    /(\d{1,3}(?:,\d{3})+|\d+)\.(\d+)/y,
    (m) => `${number((m[1] ?? "").replaceAll(",", ""))} point ${digits(m[2] ?? "")}`,
  ],
  [/(\d{1,4}) ?- ?(\d{1,4})(?!\d)/y, (m) => `${number(m[1] ?? "")} to ${number(m[2] ?? "")}`],
  [/\d{1,3}(?:,\d{3})+(?!\d)|\d+/y, (m) => number(m[0].replaceAll(",", ""))],
];

function render(text: string, before: string): string {
  let out = "";
  let i = 0;
  scan: while (i < text.length) {
    if (/[\d$+(]/.test(text.charAt(i))) {
      for (const [pattern, speak] of RULES) {
        pattern.lastIndex = i;
        const match = pattern.exec(text);
        const spoken = match ? speak(match) : undefined;
        if (!match || spoken === undefined) continue;
        const end = i + match[0].length;
        const lead = LETTER.test(i === 0 ? before : text.charAt(i - 1)) ? " " : "";
        const tail = /\d/.test(text.charAt(end - 1)) && LETTER.test(text.charAt(end)) ? " " : "";
        out += lead + spoken + tail;
        i = end;
        continue scan;
      }
    }
    out += text.charAt(i);
    i += 1;
  }
  return out;
}

export function speakable(text: string): string {
  return render(text, "");
}

export function writtenSpeech(text: string, sentences: Iterable<string>): string {
  let out = text;
  for (const sentence of sentences) {
    const said = speakable(sentence);
    if (said !== sentence) out = out.replaceAll(said, sentence);
  }
  return out;
}

export class SpeechNormalizer {
  private pending = "";
  private last = "";

  push(delta: string): string {
    const text = this.pending + delta;
    const cut = text.search(HOLD);
    const ready = cut === -1 ? text : text.slice(0, cut);
    this.pending = text.slice(ready.length);
    const out = render(ready, this.last);
    if (ready) this.last = ready.charAt(ready.length - 1);
    return out;
  }

  flush(): string {
    const out = render(this.pending, this.last);
    this.pending = "";
    this.last = "";
    return out;
  }
}

export const SERVER_ACKNOWLEDGEMENTS = {
  filler: "One moment.",
  stillWorking: "Still working on that.",
} as const;
export const HOLD_PHRASES = ["filler", "stillWorking"] as const;
export const FIRST_HOLD_PHRASE_MS = 5000;
export const SECOND_HOLD_PHRASE_MS = 5000;
const SEPARATOR = "[^\\p{L}\\p{N}]+";
const ACKNOWLEDGEMENT_PREFIXES = Object.values(SERVER_ACKNOWLEDGEMENTS).map((phrase) => {
  const words = (phrase.match(/[a-z]+/gi) ?? []).map((word) =>
    [...word].map((letter) => "[" + letter.toLowerCase() + letter.toUpperCase() + "]").join(""),
  );
  return new RegExp("^" + words.join(SEPARATOR) + SEPARATOR, "u");
});
export function withoutServerAcknowledgements(text: string): string {
  let rest = text.trimStart();
  for (;;) {
    const prefix = ACKNOWLEDGEMENT_PREFIXES.map((pattern) => rest.match(pattern)?.[0]).find(
      Boolean,
    );
    if (!prefix) return rest;
    rest = rest.slice(prefix.length);
  }
}
export const ANSWER_MIN_WORDS = 4;
const SERVER_SENTENCES: ReadonlySet<string> = new Set(
  Object.values(SERVER_ACKNOWLEDGEMENTS).flatMap((phrase) =>
    phrase.split(/[.!?]/).map(sentenceWords).filter(Boolean),
  ),
);
const HOLD_SENTENCE =
  /\b(?:let me|let['’]s see|one moment|one sec(?:ond)?|just a (?:moment|minute|sec(?:ond)?)|hold on|give me|bear with me|i(?:['’]ll| will| am|['’]m) (?:check|look|see|find|pull|search)(?:ing)?|checking|looking|still working|while i)\b/iu;
const NUMBER =
  /\d|\b(?:zero|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\b/iu;
const NONE = /\b(?:no|none|nothing|not)\b|n['’]t\b/iu;
const AVAILABLE = /\b(?:available|vacant|vacancies|open)\b/iu;
function sentenceWords(sentence: string): string {
  return (sentence.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
}
export function answersCaller(text: string): boolean {
  const sentences = text
    .split(/[.!?]/)
    .filter((sentence) => !SERVER_SENTENCES.has(sentenceWords(sentence)));
  if (sentences.some((sentence) => HOLD_SENTENCE.test(sentence))) return false;
  const rest = sentences.join(" ");
  const words = rest.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
  return (
    words >= ANSWER_MIN_WORDS && (NUMBER.test(rest) || (NONE.test(rest) && AVAILABLE.test(rest)))
  );
}
export const QUIET_CLOSING_TOOLS: ReadonlySet<string> = new Set(["escalate_emergency", "end_call"]);

export const EMERGENCY_ACKNOWLEDGEMENT = "I'm treating this as an emergency.";

export function emergencyAcknowledgement(
  emergencyType: string,
  emergencyLogged: boolean,
): string | null {
  return emergencyType === "property" && !emergencyLogged ? EMERGENCY_ACKNOWLEDGEMENT : null;
}

export const FIRE_SAFETY_NOTICE = "If you see flames or smoke, leave and call 911.";

const FIRE_WORDS =
  /\b(?:spark\w*|burn\w*|smok\w*|flames?|flaming|fire\w*|scorch\w*|singe\w*|char(?:red|ring)|melt\w*|overheat\w*|arc(?:ing|ed)|embers?|electric\w*|outlets?|sockets?|wir(?:e|es|ed|ing)|breakers?|fuses?|fuse ?box|panel)\b/iu;
const HOT = /\b(?:hot|heat(?:ing|ed|s)? up|warm to the touch)\b/iu;
const HOT_THING =
  /\b(?:appliances?|stoves?|ovens?|dryers?|microwaves?|toasters?|heaters?|plugs?|cords?|switch(?:es)?|lights?|lamps?|chargers?|batter(?:y|ies)|fans?|fridge|refrigerators?|washers?|dishwashers?)\b/iu;

export function describesFireRisk(callerText: string): boolean {
  return FIRE_WORDS.test(callerText) || (HOT.test(callerText) && HOT_THING.test(callerText));
}

const HOLD_LINE_LEADS = [
  "",
  "sure ",
  "okay ",
  "ok ",
  "alright ",
  "all right ",
  "great ",
  "thanks ",
  "thank you ",
  "got it ",
];
const HOLD_LINE_CORES = [
  "one moment",
  "just a moment",
  "give me a moment",
  "one second",
  "one sec",
  "just a second",
  "give me a second",
  "hold on",
  "bear with me",
  "let me check",
  "let me check on that",
  "let me check that",
  "let me look",
  "let me look into that",
  "let me look that up",
  "let me take a look",
  "let me see",
  "let me pull that up",
  "let me find that",
  "let me get that written down",
  "still working on that",
  "just a moment longer",
];
const HOLD_LINES = HOLD_LINE_LEADS.flatMap((lead) =>
  HOLD_LINE_CORES.flatMap((core) => ["", " please", " for you"].map((end) => lead + core + end)),
);
const HOLD_LINE_SET: ReadonlySet<string> = new Set(HOLD_LINES);
const SENTENCE_END = /[.!?…]/u;

function holdWords(text: string): string {
  return text
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trimStart();
}

export function isHoldLine(sentence: string): boolean {
  return HOLD_LINE_SET.has(holdWords(sentence).trimEnd());
}

export class HoldLineFilter {
  private pending = "";
  private passing = false;
  private trimNext = false;

  push(delta: string): string {
    let text = this.pending + delta;
    this.pending = "";
    let out = "";
    while (text) {
      if (this.trimNext) {
        text = text.trimStart();
        if (!text) break;
        this.trimNext = false;
      }
      const end = text.search(SENTENCE_END);
      const sentence = end === -1 ? text : text.slice(0, end + 1);
      if (this.passing) {
        out += sentence;
        text = text.slice(sentence.length);
        if (end !== -1) this.passing = false;
        continue;
      }
      if (end !== -1) {
        if (isHoldLine(sentence)) {
          out += sentence.match(/^\s*/u)?.[0] ?? "";
          this.trimNext = true;
        } else out += sentence;
        text = text.slice(sentence.length);
        continue;
      }
      const words = holdWords(sentence);
      if (!words) {
        out += text;
        break;
      }
      if (HOLD_LINES.some((line) => line.startsWith(words))) {
        this.pending = text;
        break;
      }
      this.passing = true;
    }
    return out;
  }

  flush(): string {
    const rest = this.pending;
    this.pending = "";
    this.passing = false;
    this.trimNext = false;
    return isHoldLine(rest) ? "" : rest;
  }
}
