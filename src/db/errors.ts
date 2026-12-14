/**
 * SQLite reports a duplicate row as an extended result code on the driver error. Drizzle wraps
 * the driver error, so the check walks the cause chain.
 */
const UNIQUE_VIOLATION = new Set([1555, 2067]);

type Coded = { errcode?: unknown; code?: unknown };

function resultCodes(err: unknown): number[] {
  const codes: number[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    const coded = current as unknown as Coded;
    if (typeof coded.errcode === "number") codes.push(coded.errcode);
    current = current.cause;
  }
  return codes;
}

export const isUniqueViolation = (err: unknown): boolean =>
  resultCodes(err).some((code) => UNIQUE_VIOLATION.has(code));

export function isMissingTable(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    if (/no such table/i.test(current.message)) return true;
    current = current.cause;
  }
  return false;
}
