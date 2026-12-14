import { describe, expectTypeOf, it } from "vitest";
import type { HandoffReason } from "../../src/agent/types.js";
import type { calls } from "../../src/db/schema.js";
import type { HANDOFF_REASONS } from "../../src/telemetry/catalog.js";

describe("handoff reasons", () => {
  it("are one list for the stored column, the store's writer and telemetry", () => {
    expectTypeOf<
      (typeof calls.$inferSelect)["handoffReason"]
    >().toEqualTypeOf<HandoffReason | null>();
    expectTypeOf<HandoffReason>().toEqualTypeOf<(typeof HANDOFF_REASONS)[number]>();
  });
});
