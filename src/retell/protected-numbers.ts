export const E164 = /^\+[1-9]\d{6,14}$/;

export function parseProtectedRetellNumbers(value: string): string[] {
  const numbers = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (numbers.some((number) => !E164.test(number))) {
    throw new Error("RETELL_PROTECTED_NUMBERS must be comma-separated E.164 numbers");
  }
  return numbers;
}

export function isProtectedRetellNumber(
  number: string,
  protectedNumbers: readonly string[],
): boolean {
  return protectedNumbers.some((protectedNumber) => protectedNumber === number);
}
