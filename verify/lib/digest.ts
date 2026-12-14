import { createHash } from "node:crypto";
import { CLOCK_START } from "./cell.js";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g;
const KEY = /^tg_live_[A-Za-z0-9_-]+$/;
const RUN_CLOCK_START = Date.parse(`${CLOCK_START.replace(" ", "T")}Z`);
const RUN_CLOCK_WINDOW_MS = 10 * 60 * 1000;

function isRunClockTime(text: string): boolean {
  const at = Date.parse(text);
  return at >= RUN_CLOCK_START && at < RUN_CLOCK_START + RUN_CLOCK_WINDOW_MS;
}

export function canonical(value: unknown): string {
  const ordinals = new Map<string, string>();
  const ordinal = (prefix: string) => (match: string) => {
    const key = match.toLowerCase();
    let out = ordinals.get(key);
    if (!out) {
      out = `<${prefix}${ordinals.size + 1}>`;
      ordinals.set(key, out);
    }
    return out;
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === "string")
      return KEY.test(v)
        ? "<key>"
        : v
            .replace(UUID, ordinal("id"))
            .replace(ISO_TIME, (match) => (isRunClockTime(match) ? "<now>" : match));
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .map((k) => [k, walk((v as Record<string, unknown>)[k])]),
      );
    return v;
  };
  return JSON.stringify(walk(value), null, 2);
}

export function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
