/**
 * `node:sqlite` is still a release-candidate module, so its surface can move between Node minors
 * without a deprecation cycle. Everything in `src/db/sqlite.ts` rests on the handful of calls
 * asserted here; when Node removes or renames one of them, this fails at the version bump instead
 * of at the first statement on a deployed machine.
 */
import { DatabaseSync, StatementSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

describe("node:sqlite surface", () => {
  it("still exposes the handle and statement methods the driver calls", () => {
    for (const method of ["exec", "prepare", "function", "close", "open"] as const) {
      expect(typeof DatabaseSync.prototype[method], method).toBe("function");
    }
    for (const method of ["all", "get", "run", "setReturnArrays", "setReadBigInts"] as const) {
      expect(typeof StatementSync.prototype[method], method).toBe("function");
    }
  });

  it("returns position-mapped rows when return-arrays is set", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("create table t (a text, b integer)");
      db.exec("insert into t values ('x', 1)");
      const plain = db.prepare("select a, b from t").all();
      expect(plain).toEqual([{ a: "x", b: 1 }]);
      const statement = db.prepare("select a, b from t");
      statement.setReturnArrays(true);
      expect(statement.all()).toEqual([["x", 1]]);
      expect(statement.get()).toEqual(["x", 1]);
    } finally {
      db.close();
    }
  });

  it("registers a deterministic scalar function callable from SQL", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.function("casefold", { deterministic: true }, (value) => String(value).toLowerCase());
      expect(db.prepare("select casefold('ÄBC') as v").get()).toEqual({ v: "äbc" });
    } finally {
      db.close();
    }
  });
});
