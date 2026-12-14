import type { Rng } from "./rng.js";

export const NOISE_KINDS = [
  "misspelling",
  "homophone",
  "garble",
  "drop_word",
  "merge_words",
  "number_variant",
  "filler",
  "self_correction",
  "cutoff",
  "run_on",
] as const;

export type NoiseKind = (typeof NOISE_KINDS)[number];

export type NoiseRates = Partial<Record<NoiseKind, number>>;

export type NoiseContext = {
  garbles?: ReadonlyArray<readonly [string, string]>;
  unit?: { label: string; wrong: string };
  runOnClause?: string;
};

export type NoiseResult = { text: string; applied: NoiseKind[] };

export const NOISE_PROFILES: Record<"clean" | "light" | "heavy", NoiseRates> = {
  clean: {},
  light: {
    garble: 0.3,
    homophone: 0.2,
    number_variant: 0.5,
    misspelling: 0.15,
    self_correction: 0.1,
    filler: 0.4,
    drop_word: 0.1,
    merge_words: 0.1,
    run_on: 0.1,
    cutoff: 0.05,
  },
  heavy: {
    garble: 0.6,
    homophone: 0.4,
    number_variant: 0.9,
    misspelling: 0.3,
    self_correction: 0.2,
    filler: 0.8,
    drop_word: 0.2,
    merge_words: 0.2,
    run_on: 0.2,
    cutoff: 0.15,
  },
};

type Transform = (text: string, rng: Rng, context: NoiseContext) => string;

type Token = { pre: string; core: string; post: string };

type Span = { start: number; end: number; rewrite: () => string | undefined };

const BUILT_IN_GARBLES: ReadonlyArray<readonly [string, string]> = [
  ["slow drip", "slide direct"],
  ["smoke detector", "smoke the tractor"],
  ["carbon monoxide", "carbon mono oxide"],
  ["garbage disposal", "garbage dispose all"],
  ["water heater", "water hitter"],
  ["air conditioner", "air condition her"],
  ["hot water", "hot order"],
  ["dishwasher", "dish watcher"],
  ["ceiling", "sealing"],
  ["faucet", "forcet"],
  ["toilet", "toy let"],
  ["leaking", "leaving"],
  ["dripping", "tripping"],
  ["thermostat", "thermal stat"],
  ["radiator", "radiate her"],
  ["overflowing", "over flowing"],
  ["breaker", "baker"],
  ["sewage", "sew age"],
  ["plumber", "plumb her"],
  ["outlet", "out let"],
  ["sparking", "parking"],
];

const HOMOPHONE_GROUPS: ReadonlyArray<readonly string[]> = [
  ["for", "four"],
  ["to", "two", "too"],
  ["there", "their"],
  ["leak", "leek"],
  ["week", "weak"],
  ["heat", "heed"],
  ["sink", "zinc"],
  ["vent", "bent"],
  ["pipe", "pike"],
  ["drain", "train"],
  ["mold", "bold"],
  ["gas", "guess"],
  ["smell", "smile"],
  ["fire", "far"],
  ["flu", "flue"],
  ["hole", "whole"],
  ["no", "know"],
  ["here", "hear"],
  ["right", "write"],
  ["floor", "flaw"],
  ["new", "knew"],
  ["bathroom", "bath room"],
];

const HOMOPHONES = new Map<string, readonly string[]>(
  HOMOPHONE_GROUPS.flatMap((group) =>
    group.map((word) => [word, group.filter((other) => other !== word)] as const),
  ),
);

const FUNCTION_WORDS = new Set([
  "a",
  "an",
  "the",
  "is",
  "it",
  "to",
  "of",
  "and",
  "so",
  "just",
  "my",
  "in",
  "on",
  "at",
  "that",
  "this",
  "there",
  "with",
  "like",
  "um",
  "uh",
]);

const FILLERS = ["um", "uh", "like", "you know", "I mean", "so"] as const;

const RUN_ON_JOINERS = [" and ", " so ", ", and "] as const;

const VOWELS = "aeiou";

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

const NUMBER_HOMOPHONES: Partial<Record<number, readonly string[]>> = {
  2: ["to", "too"],
  4: ["for"],
  8: ["ate"],
};

const LETTER_NAMES: Partial<Record<string, readonly string[]>> = {
  a: ["eh", "ay"],
  b: ["bee", "be"],
  c: ["see", "sea"],
  d: ["dee"],
  e: ["ee"],
  f: ["eff"],
  g: ["gee"],
  h: ["aitch"],
};

const NUMBER_WORDS = `(?:(?:${TENS.filter(Boolean).join("|")})(?:[ -](?:${ONES.slice(1, 10).join("|")}))?|${ONES.join("|")})`;
const LETTER_NAME_ALT = Object.values(LETTER_NAMES).flat().join("|");
const DIGIT_WORD = `(?:oh|${ONES.slice(0, 10).join("|")})`;

const PHONE_DIGITS = /(?<![\w-])(?:\+?1[-. ]?)?\(?\d{3}\)?[-. ]?\d{3}[-. ]?\d{4}(?![\w-])/g;
const PHONE_SPOKEN = new RegExp(
  `(?<![\\w'-])${DIGIT_WORD}(?:[ ,-]+${DIGIT_WORD}){6,}(?![\\w'])`,
  "gi",
);
const UNIT_DIGITS = /(?<![\w-])(\d{1,4})(?:-?([A-Za-z])| ([A-HJ-Z]))(?![\w'])/g;
const UNIT_SPELLED = new RegExp(
  `(?<![\\w'-])(?:(${NUMBER_WORDS})[ -]+(${LETTER_NAME_ALT}|a(?!\\s+[a-z])|[b-h])|for[ -]+(${LETTER_NAME_ALT}))(?![\\w'])`,
  "gi",
);
const PLAIN_DIGITS = /(?<![\w:$.,/-])\d{1,4}(?![\w:%/-]|[.,]\d)/g;
const PLAIN_WORDS = new RegExp(`(?<![\\w'-])(?!one\\b)${NUMBER_WORDS}(?![\\w'-])`, "gi");
const UNIT_LABEL = /^(\d{1,4})[ -]?([A-Za-z])?$/;

const NOISE_ORDER: readonly NoiseKind[] = [
  "garble",
  "homophone",
  "number_variant",
  "misspelling",
  "self_correction",
  "filler",
  "drop_word",
  "merge_words",
  "run_on",
  "cutoff",
];

const TRANSFORMS: Record<Exclude<NoiseKind, "garble">, Transform> = {
  homophone(text, rng) {
    const tokens = text.split(" ");
    const eligible = tokens.flatMap((raw, i) =>
      HOMOPHONES.has(parseToken(raw).core.toLowerCase()) ? [i] : [],
    );
    const chosen = new Set(pickIndices(eligible, 1 + rng.int(2), rng));
    return tokens
      .map((raw, i) => {
        if (!chosen.has(i)) return raw;
        const token = parseToken(raw);
        const options = HOMOPHONES.get(token.core.toLowerCase()) ?? [];
        if (options.length === 0) return raw;
        return `${token.pre}${matchCase(token.core, rng.pick(options))}${token.post}`;
      })
      .join(" ");
  },

  number_variant(text, rng) {
    const spans = numberSpans(text, rng);
    if (spans.length === 0) return text;
    const span = rng.pick(spans);
    const replacement = span.rewrite();
    if (replacement === undefined) return text;
    return `${text.slice(0, span.start)}${replacement}${text.slice(span.end)}`;
  },

  misspelling(text, rng) {
    const tokens = text.split(" ");
    const eligible = tokens.flatMap((raw, i) =>
      /^[A-Za-z]{4,}$/.test(parseToken(raw).core) ? [i] : [],
    );
    const chosen = new Set(pickIndices(eligible, 1 + rng.int(2), rng));
    return tokens
      .map((raw, i) => {
        if (!chosen.has(i)) return raw;
        const token = parseToken(raw);
        return `${token.pre}${misspell(token.core, rng)}${token.post}`;
      })
      .join(" ");
  },

  self_correction(text, rng, context) {
    if (context.unit) {
      const pattern = unitSurfacePattern(context.unit.label);
      if (pattern.test(text)) {
        const correction = `${spokenUnit(context.unit.wrong)}, sorry, ${spokenUnit(context.unit.label)}`;
        return text.replace(pattern, () => correction);
      }
    }
    const tokens = text.split(" ");
    const content = tokens.flatMap((raw, i) => (isContentWord(parseToken(raw).core) ? [i] : []));
    if (content.length > 0 && rng.chance(0.5)) {
      const index = rng.pick(content);
      const source = parseToken(tokens[rng.pick(content)] ?? "").core;
      const fragment = `${source.slice(0, Math.max(2, Math.ceil(source.length / 2))).toLowerCase()}-`;
      const previous = parseToken(tokens[index - 1] ?? "");
      const restart =
        previous.core !== "" && previous.post === "" ? [fragment, previous.core] : [fragment];
      return [...tokens.slice(0, index), ...restart, ...tokens.slice(index)].join(" ");
    }
    const index = rng.int(tokens.length);
    const token = parseToken(tokens[index] ?? "");
    if (token.core === "") return text;
    const repeated = `${token.pre}${token.core} ${lowerFirst(token.core)}${token.post}`;
    return [...tokens.slice(0, index), repeated, ...tokens.slice(index + 1)].join(" ");
  },

  filler(text, rng) {
    const tokens = text.split(" ");
    const count = 1 + rng.int(3);
    for (let i = 0; i < count; i++) tokens.splice(rng.int(tokens.length), 0, rng.pick(FILLERS));
    return tokens.join(" ");
  },

  drop_word(text, rng) {
    const tokens = text.split(" ");
    if (tokens.length < 2) return text;
    const functionWords = tokens.flatMap((raw, i) =>
      FUNCTION_WORDS.has(parseToken(raw).core.toLowerCase()) ? [i] : [],
    );
    const dropped = functionWords.length > 0 ? rng.pick(functionWords) : rng.int(tokens.length);
    return tokens.filter((_, i) => i !== dropped).join(" ");
  },

  merge_words(text, rng) {
    const tokens = text.split(" ");
    const pairs = tokens.slice(0, -1).flatMap((raw, i) => {
      const left = parseToken(raw);
      const right = parseToken(tokens[i + 1] ?? "");
      const mergeable =
        left.post === "" &&
        right.pre === "" &&
        /^[A-Za-z']+$/.test(left.core) &&
        /^[A-Za-z']+$/.test(right.core);
      return mergeable ? [i] : [];
    });
    if (pairs.length === 0) return text;
    const i = rng.pick(pairs);
    return [...tokens.slice(0, i), tokens.slice(i, i + 2).join(""), ...tokens.slice(i + 2)].join(
      " ",
    );
  },

  run_on(text, rng, context) {
    const joined = text.replace(
      /[.!?]+\s+(\S+)/g,
      (_match, next: string) => `${rng.pick(RUN_ON_JOINERS)}${lowerFirst(next)}`,
    );
    const clause = context.runOnClause?.trim().replace(/[.!?]+$/, "");
    if (!clause) return joined;
    const ending = /[.!?]+$/.exec(joined)?.[0] ?? "";
    return `${joined.slice(0, joined.length - ending.length)} and also ${clause}${ending}`;
  },

  cutoff(text, rng) {
    const tokens = text.split(" ");
    if (tokens.length < 5) return text;
    const fraction = 0.5 + rng.next() * 0.35;
    const keep = Math.min(tokens.length - 1, Math.max(3, Math.round(tokens.length * fraction)));
    const kept = tokens.slice(0, keep);
    const last = kept.pop() ?? "";
    return [...kept, last.replace(/[^\w']+$/, "")].join(" ");
  },
};

export function applyNoise(
  text: string,
  rates: NoiseRates,
  rng: Rng,
  context: NoiseContext = {},
): NoiseResult {
  let current = normalize(text);
  const applied: NoiseKind[] = [];
  if (current === "") return { text: current, applied };
  for (const kind of NOISE_ORDER) {
    const rate = rates[kind] ?? 0;
    if (rate <= 0) continue;
    const attempted = rng.chance(rate);
    if (!attempted && kind !== "garble") continue;
    const next = normalize(
      kind === "garble"
        ? garble(current, rng, context, attempted)
        : TRANSFORMS[kind](current, rng, context),
    );
    if (next === "" || next === current) continue;
    current = next;
    applied.push(kind);
  }
  return { text: current, applied };
}

function garble(text: string, rng: Rng, context: NoiseContext, attempted: boolean): string {
  let result = text;
  for (const [from, to] of context.garbles ?? []) result = replacePhrase(result, from, to);
  if (!attempted) return result;
  const candidates = BUILT_IN_GARBLES.filter(([from]) => phrasePattern(from, "i").test(result));
  if (candidates.length === 0) return result;
  const [from, to] = rng.pick(candidates);
  return replacePhrase(result, from, to);
}

function numberSpans(text: string, rng: Rng): Span[] {
  const spans: Span[] = [];
  const collect = (pattern: RegExp, rewrite: (match: RegExpExecArray) => string | undefined) => {
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      if (spans.some((span) => start < span.end && span.start < end)) continue;
      spans.push({ start, end, rewrite: () => rewrite(match) });
    }
  };
  collect(PHONE_DIGITS, (match) =>
    dropDigit(match[0].replace(/\D/g, ""), rng)
      .split("")
      .map((digit) => ONES[Number(digit)])
      .join(" "),
  );
  collect(PHONE_SPOKEN, (match) => {
    const digits = match[0]
      .toLowerCase()
      .split(/[ ,-]+/)
      .map((word) => (word === "oh" ? 0 : ONES.indexOf(word)))
      .join("");
    return formatPhone(dropDigit(digits, rng));
  });
  collect(UNIT_DIGITS, (match) =>
    unitVariant(Number(match[1]), match[2] ?? match[3] ?? "", match[0], rng),
  );
  collect(UNIT_SPELLED, (match) => {
    const number = match[1] === undefined ? 4 : parseNumberWords(match[1]);
    const letter = letterFrom(match[2] ?? match[3] ?? "");
    if (number === undefined || letter === undefined) return undefined;
    return unitVariant(number, letter, match[0], rng);
  });
  collect(PLAIN_DIGITS, (match) => numberWords(Number(match[0])));
  collect(PLAIN_WORDS, (match) => {
    const number = parseNumberWords(match[0]);
    return number === undefined ? undefined : String(number);
  });
  return spans;
}

function unitVariant(
  number: number,
  letter: string,
  surface: string,
  rng: Rng,
): string | undefined {
  const lower = letter.toLowerCase();
  const spokenNumbers = [numberWords(number), ...(NUMBER_HOMOPHONES[number] ?? [])];
  const spokenLetters = [lower, ...(LETTER_NAMES[lower] ?? [])];
  const forms = [
    `${number}${letter.toUpperCase()}`,
    `${number} ${letter.toUpperCase()}`,
    ...spokenNumbers.flatMap((n) => spokenLetters.map((l) => `${n} ${l}`)),
  ].filter((form) => form.toLowerCase() !== surface.toLowerCase());
  return forms.length === 0 ? undefined : rng.pick(forms);
}

function unitSurfacePattern(label: string): RegExp {
  const match = UNIT_LABEL.exec(label.trim());
  if (!match) return phrasePattern(label.trim(), "i");
  const number = Number(match[1]);
  const letter = match[2]?.toLowerCase();
  if (letter === undefined) {
    return new RegExp(`(?<![\\w'-])(?:${match[1]}|${numberWords(number)})(?![\\w'-])`, "i");
  }
  const numbers = [match[1], numberWords(number), ...(NUMBER_HOMOPHONES[number] ?? [])].join("|");
  const letters = [letter, ...(LETTER_NAMES[letter] ?? [])].join("|");
  return new RegExp(`(?<![\\w'-])(?:${numbers})[ -]?(?:${letters})(?![\\w'])`, "i");
}

function spokenUnit(label: string): string {
  const match = UNIT_LABEL.exec(label.trim());
  if (!match) return label.trim();
  const number = numberWords(Number(match[1]));
  return match[2] === undefined ? number : `${number} ${match[2].toLowerCase()}`;
}

function numberWords(n: number): string {
  if (n < 100) return twoDigitWords(n);
  if (n < 1000) return `${ONES[Math.floor(n / 100)]} ${trailingPairWords(n % 100)}`;
  if (n % 1000 === 0) return `${ONES[n / 1000]} thousand`;
  return `${twoDigitWords(Math.floor(n / 100))} ${trailingPairWords(n % 100)}`;
}

function twoDigitWords(n: number): string {
  if (n < 20) return ONES[n] ?? String(n);
  const ones = n % 10;
  const tens = TENS[Math.floor(n / 10)] ?? String(n);
  return ones === 0 ? tens : `${tens} ${ONES[ones]}`;
}

function trailingPairWords(n: number): string {
  if (n === 0) return "hundred";
  if (n < 10) return `oh ${ONES[n]}`;
  return twoDigitWords(n);
}

function parseNumberWords(phrase: string): number | undefined {
  let total = 0;
  for (const part of phrase.toLowerCase().split(/[ -]+/)) {
    const ones = ONES.indexOf(part);
    const tens = TENS.indexOf(part);
    if (ones >= 0) total += ones;
    else if (tens >= 2) total += tens * 10;
    else return undefined;
  }
  return total;
}

function letterFrom(word: string): string | undefined {
  const lower = word.toLowerCase();
  if (/^[a-z]$/.test(lower)) return lower;
  return Object.entries(LETTER_NAMES).find(([, names]) => names?.includes(lower))?.[0];
}

function dropDigit(digits: string, rng: Rng): string {
  if (!rng.chance(0.25)) return digits;
  const i = rng.int(digits.length);
  return digits.slice(0, i) + digits.slice(i + 1);
}

function formatPhone(digits: string): string {
  if (digits.length !== 10) return digits;
  return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
}

function misspell(word: string, rng: Rng): string {
  const i = rng.int(word.length);
  const edit = rng.int(4);
  if (edit === 0) {
    const j = Math.min(i, word.length - 2);
    const swapped = word.slice(0, j) + word.charAt(j + 1) + word.charAt(j) + word.slice(j + 2);
    if (swapped !== word) return swapped;
  }
  if (edit === 2) return word.slice(0, i + 1) + word.slice(i);
  if (edit === 3) {
    const vowels = [...word].flatMap((char, k) => (VOWELS.includes(char.toLowerCase()) ? [k] : []));
    if (vowels.length > 0) {
      const k = rng.pick(vowels);
      const original = word.charAt(k);
      const replacement = rng.pick([...VOWELS].filter((v) => v !== original.toLowerCase()));
      const cased = original === original.toUpperCase() ? replacement.toUpperCase() : replacement;
      return word.slice(0, k) + cased + word.slice(k + 1);
    }
  }
  return word.slice(0, i) + word.slice(i + 1);
}

function replacePhrase(text: string, from: string, to: string): string {
  return text.replace(phrasePattern(from, "gi"), (match) => matchCase(match, to));
}

function phrasePattern(phrase: string, flags: string): RegExp {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9'])${escaped}(?![A-Za-z0-9'])`, flags);
}

function parseToken(raw: string): Token {
  const match = /^([^A-Za-z0-9']*)(.*?)([^A-Za-z0-9']*)$/.exec(raw);
  return { pre: match?.[1] ?? "", core: match?.[2] ?? raw, post: match?.[3] ?? "" };
}

function isContentWord(core: string): boolean {
  return /^[A-Za-z]{4,}$/.test(core) && !FUNCTION_WORDS.has(core.toLowerCase());
}

function matchCase(source: string, replacement: string): string {
  if (source.length > 1 && /[A-Z]/.test(source) && source === source.toUpperCase()) {
    return replacement.toUpperCase();
  }
  if (!/^[A-Z]/.test(source)) return replacement;
  return replacement.charAt(0).toUpperCase() + replacement.slice(1);
}

function lowerFirst(word: string): string {
  if (/^I(?:$|[^A-Za-z])/.test(word)) return word;
  return word.charAt(0).toLowerCase() + word.slice(1);
}

function pickIndices(pool: readonly number[], count: number, rng: Rng): number[] {
  const remaining = [...pool];
  const picked: number[] = [];
  while (picked.length < count && remaining.length > 0) {
    picked.push(...remaining.splice(rng.int(remaining.length), 1));
  }
  return picked;
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
