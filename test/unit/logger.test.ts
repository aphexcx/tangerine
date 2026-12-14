import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/logger.js";

const VALUES = ["Dana Reyes", "+13125550101", "dana@example.com"];

function capture(): { lines: string[]; log: ReturnType<typeof createLogger> } {
  const lines: string[] = [];
  return {
    lines,
    log: createLogger("debug", false, { write: (line: string) => lines.push(line) }),
  };
}

describe("logger error serializer", () => {
  it("keeps a query error's statement and SQLSTATE, never its bound values", () => {
    const { lines, log } = capture();
    const err = Object.assign(
      new Error(
        `Failed query: insert into "residents" ("name", "phone", "email") values ($1, $2, $3)\nparams: ${VALUES.join(",")}`,
      ),
      { cause: Object.assign(new Error("duplicate key"), { code: "23505" }) },
    );

    log.error({ err }, "unhandled error");

    const written = lines.join("\n");
    for (const value of VALUES) expect(written).not.toContain(value);
    expect(written).toContain("Failed query: insert into");
    expect(written).toContain("23505");
  });

  it("reduces any other error to its code, never its message", () => {
    const { lines, log } = capture();
    const err = Object.assign(new Error(`connect failed for ${VALUES[0]}`), {
      code: "ECONNREFUSED",
    });

    log.error({ err }, "boom");

    const written = lines.join("\n");
    expect(written).not.toContain(VALUES[0]);
    expect(written).toContain("ECONNREFUSED");
  });
});
