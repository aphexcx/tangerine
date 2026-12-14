const COUNTS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
};
const COUNT = "(\\d{1,2}|one|two|three|four|five|six)";
const BED = "(?:bed(?:room)?s?|br|bd)";
const BEDROOMS = new RegExp(`\\b${COUNT}[\\s-]*${BED}\\b`, "g");
const SEVERAL = new RegExp(
  `\\b${COUNT}(?:[\\s-]*${BED})?(?:\\s*(?:or|to|/)\\s*(?:an?\\s+)?|-)${COUNT}\\b`,
);
const BOUNDED = new RegExp(
  `\\b(?:most|least|up to|than|min(?:imum)?|max(?:imum)?|under|over|below|above)\\s+(?:an?\\s+)?${COUNT}\\b(?!,?\\d)|\\d\\s*\\+|\\bor (?:more|less|fewer|bigger|larger|smaller)\\b`,
);
const FRACTION = /\d\s*[./]\s*\d|\b(?:half|quarter)\b/;
const STUDIO = /\bstudios?\b/;
const NOT_WANTED =
  /\b(?:not|no|don['’]?t|other than|instead of|rather than|except|besides)\b|n['’]t\b/;
const CURRENT_HOME =
  /\b(?:live in|lives in|living in|current|currently|my place|my apartment|my home|right now|moving out of|move out of)\b/;
const OTHER_MONEY =
  /\b(?:deposits?|fees?|application|pets?|parking|utilit(?:y|ies)|storage|dogs?|cats?)\b/;
const UNIT =
  "(?:sq\\b|square|sqft|feet|foot|ft\\b|people|persons?|pets?|dogs?|cats?|cars?|months?|years?|weeks?|days?|minutes?|miles?|units?|apartments?)";
const AMOUNT = new RegExp(`(?<![\\d,])\\d[\\d,]*(?!\\d)(?!\\s*${UNIT})`, "g");
const BUDGET = new RegExp(
  `\\b(?:under|below|up to|less than|no more than|at most|max(?:imum)?(?: of)?|budget(?: is| of)?)(?:\\s+(?:about|around|roughly))?\\s+\\$?(\\d{1,2},\\d{3}|\\d{3,5})(?!,?\\d)(?![\\s,]*(?:[-–\\d]|or\\b|to\\b|through\\b|${UNIT}))`,
);

export type StatedListingSearch = {
  bedrooms: number | null;
  max_rent: number | null;
  move_in_date: null;
};

function statedBedrooms(text: string): number | null {
  const words = text.replaceAll("no more than", "at most");
  if (
    NOT_WANTED.test(words) ||
    CURRENT_HOME.test(words) ||
    SEVERAL.test(words) ||
    BOUNDED.test(words)
  )
    return null;
  const counts = new Set(
    [...text.matchAll(BEDROOMS)].map((match) => COUNTS[match[1] ?? ""] ?? Number(match[1])),
  );
  if (STUDIO.test(text)) counts.add(0);
  return counts.size === 1 ? ([...counts][0] ?? null) : null;
}

function statedBudget(text: string): number | null {
  if (OTHER_MONEY.test(text)) return null;
  const amounts = (text.match(AMOUNT) ?? []).filter(
    (amount) => amount.replaceAll(",", "").length >= 3,
  );
  if (amounts.length !== 1) return null;
  const budget = text.match(BUDGET)?.[1];
  return budget ? Number(budget.replace(",", "")) : null;
}

export function statedListingSearch(callerText: string): StatedListingSearch | null {
  const text = callerText.toLowerCase();
  if (FRACTION.test(text)) return null;
  const bedrooms = statedBedrooms(text);
  const maxRent = statedBudget(text);
  if (bedrooms === null && maxRent === null) return null;
  return { bedrooms, max_rent: maxRent, move_in_date: null };
}
