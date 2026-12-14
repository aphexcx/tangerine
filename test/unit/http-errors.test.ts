import { Hono } from "hono";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { errorHandler, invalidInput, safeError } from "../../src/http/errors.js";

class QueryError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "DrizzleQueryError";
    this.code = code;
  }
}

describe("path validation errors", () => {
  it("names distinct failed declared parameters in sorted order, without supplied data", () => {
    const issues = [
      { path: ["b"], input: "supplied-value" },
      { path: ["a", "supplied-nested-key"] },
      { path: ["b"] },
      { path: ["supplied-key"] },
      { path: [0] },
    ];
    const error = invalidInput("param", issues, ["b", "unused", "a", "b"]);
    expect(error.status).toBe(422);
    expect(error.body()).toEqual({
      error: {
        code: "validation_error",
        message: "invalid path parameters: a, b",
        details: issues,
      },
    });
  });

  it("uses a generic message when no failed parameter is declared", () => {
    const issues = [{ path: [] }, { path: ["supplied-key"] }];
    expect(invalidInput("param", issues, ["id"]).message).toBe("invalid path parameter");
  });
});

describe("safeError", () => {
  it("keeps the statement text and drops the bound parameters of a query failure", () => {
    const err = new QueryError(
      'Failed query: insert into "residents" (phone) values ($1)\nparams: +18435550188, dana@example.com',
      "23505",
    );
    const safe = safeError(err);
    expect(safe.name).toBe("DrizzleQueryError");
    expect(safe.code).toBe("23505");
    expect(safe.message).toBe('Failed query: insert into "residents" (phone) values ($1)');
    expect(JSON.stringify(safe)).not.toContain("dana@example.com");
    expect(JSON.stringify(safe)).not.toContain("+18435550188");
  });

  it("reduces an ordinary error to a fixed string", () => {
    const safe = safeError(new Error("resident Dana Reyes at 555-0101"));
    expect(safe.message).toBe("internal error");
    expect(JSON.stringify(safe)).not.toContain("Dana");
  });

  it("survives a thrown value that is not an Error", () => {
    expect(safeError("boom")).toEqual({ name: "Error", message: "internal error" });
  });

  it("passes its own output through unchanged", () => {
    const err = new QueryError("Failed query: select 1\nparams: x", "23505");
    expect(safeError(safeError(err))).toEqual(safeError(err));
  });
});

describe("errorHandler", () => {
  it("logs no record values when a route throws a query failure", async () => {
    const lines: string[] = [];
    const log = pino(
      { level: "debug", timestamp: () => ',"time":1794935550188', base: { pid: 5550188 } },
      { write: (line: string) => lines.push(line) },
    );
    const app = new Hono();
    app.onError(errorHandler(log));
    app.get("/v1/residents", () => {
      throw new QueryError(
        'Failed query: insert into "residents" (phone) values ($1)\nparams: +18435550188, dana@example.com',
        "23505",
      );
    });
    const res = await app.request("/v1/residents");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: { code: "internal_error", message: "internal error" },
    });
    expect(lines.join("\n")).not.toContain("dana@example.com");
    expect(lines.join("\n")).not.toContain("+18435550188");
    expect(lines.map((line): unknown => JSON.parse(line))).toEqual([
      expect.objectContaining({
        err: expect.objectContaining({
          name: "DrizzleQueryError",
          code: "23505",
          message: 'Failed query: insert into "residents" (phone) values ($1)',
        }),
      }),
    ]);
  });
});
