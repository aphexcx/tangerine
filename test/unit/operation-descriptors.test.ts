import { describe, expect, it } from "vitest";
import { coerceFlags, parseCliArgs, UsageError } from "../../src/cli/operations.js";
import { OPERATIONS, operationByCli, operationById } from "../../src/operations/registry.js";
import { cliWords, defineOperation } from "../../src/operations/types.js";

function requireOperation(id: string) {
  const op = operationById(id);
  if (!op) throw new Error(`${id} is not registered`);
  return op;
}

describe("operation descriptors", () => {
  it("names every path placeholder after a key of the params shape, and no other", () => {
    for (const op of OPERATIONS) {
      if (!op.http) continue;
      const placeholders = [...op.http.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
      const params = Object.keys(op.http.params?.shape ?? {});
      expect(placeholders.sort(), `${op.id} ${op.http.path}`).toEqual(params.sort());
    }
  });

  it("derives CLI words from the id when cli is omitted, and gives cli null no command", () => {
    const handler = async () => ({});
    const derived = defineOperation({
      id: "widget.get",
      propertyScope: "refused",
      summary: "s",
      risk: "read",
      handler,
    });
    expect(cliWords(derived)).toEqual(["widget", "show"]);
    const hidden = defineOperation({
      id: "widget.list",
      propertyScope: "refused",
      summary: "s",
      risk: "read",
      cli: null,
      handler,
    });
    expect(cliWords(hidden)).toBeNull();
    for (const op of OPERATIONS) {
      const words = cliWords(op);
      if (words) expect(operationByCli(words)?.id, op.id).toBe(op.id);
    }
  });

  it("gives no unpaginated operation a cursor or a limit to page with", () => {
    const unpaginated = OPERATIONS.filter((op) => op.unpaginated);
    expect(unpaginated.length).toBeGreaterThan(0);
    for (const op of unpaginated) {
      const fields = Object.keys((op.input as unknown as { shape?: object }).shape ?? {});
      expect(fields, op.id).not.toContain("cursor");
      expect(fields, op.id).not.toContain("limit");
    }
  });

  it("runs every operation that awaits a vendor or the model outside a write transaction", () => {
    for (const id of ["pms.connect", "pms.rotate", "pms.sync", "triage.create"]) {
      expect(requireOperation(id).transactional, id).toBe(false);
    }
  });
});

describe("coerceFlags", () => {
  const op = requireOperation("property.list");

  it("refuses a flag the input schema does not declare instead of dropping it", () => {
    expect(() => coerceFlags(op, parseCliArgs(["--limt", "5"]))).toThrow(UsageError);
    expect(() => coerceFlags(op, parseCliArgs(["--limt", "5"]))).toThrow("unknown flag --limt");
    expect(() => coerceFlags(op, parseCliArgs(["--verbos"]))).toThrow("unknown flag --verbos");
  });

  it("still coerces a declared flag", () => {
    expect(coerceFlags(op, parseCliArgs(["--limit", "5"]))).toEqual({ limit: 5 });
  });
});
