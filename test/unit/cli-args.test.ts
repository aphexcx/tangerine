import { expect, it } from "vitest";
import { lastFlag, parseCliArgs } from "../../src/cli/operations.js";

it("keeps repeated flag values in order, so the last one wins", () => {
  const parsed = parseCliArgs(["work-order", "list", "--status", "open", "--status", "closed"]);
  expect(parsed.flags.status).toEqual(["open", "closed"]);
  expect(lastFlag(parsed, "status")).toBe("closed");
});

it.each(["transport", "port", "host", "path"])(
  "reports a bare mcp --%s as missing its value rather than as an unknown flag",
  (flag) => {
    expect(() => parseCliArgs(["mcp", `--${flag}`])).toThrow(`--${flag} needs a value`);
  },
);
