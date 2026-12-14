import type { PhoneType } from "../../db/schema.js";

const E164 = /^\+[1-9]\d{6,14}$/;

export function normalizePhone(raw: string): string | null {
  const withoutExtension = raw.split(/\s*(?:x|ext\.?|extension|#)\s*\d+\s*$/i)[0] ?? "";
  const trimmed = withoutExtension.trim();
  if (trimmed.startsWith("+") && !trimmed.startsWith("+1")) {
    const compact = `+${trimmed.slice(1).replace(/[\s().-]/g, "")}`;
    return E164.test(compact) ? compact : null;
  }
  if (/[^\d\s().+-]/.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, "");
  const national = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(national)) return null;
  return `+1${national}`;
}

export const PHONE_TYPES = [
  "mobile",
  "home",
  "work",
  "other",
] as const satisfies readonly PhoneType[];
