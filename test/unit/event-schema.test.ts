import type { z } from "@hono/zod-openapi";
import { expect, expectTypeOf, it } from "vitest";
import { EVENT_TYPES, type EventType as StoredEventType } from "../../src/db/schema.js";
import { EventType } from "../../src/http/schemas.js";

it("accepts exactly the event types the store defines, the approval types included", () => {
  expect(EventType.options).toEqual([...EVENT_TYPES]);
  expect(EventType.options).toEqual(
    expect.arrayContaining(["approval.requested", "approval.decided"]),
  );
  expectTypeOf<z.infer<typeof EventType>>().toEqualTypeOf<StoredEventType>();
});
