import { describe, expect, it } from "vitest";
import type { WorkOrder } from "../../src/db/schema.js";
import { WorkOrderSchema } from "../../src/http/schemas.js";
import { workOrderToJson } from "../../src/storage/serialize.js";

describe("work order event payload", () => {
  it("carries exactly the fields of the HTTP WorkOrder schema", () => {
    const at = new Date("2026-11-03T16:02:00.000Z");
    const payload = workOrderToJson({ createdAt: at, updatedAt: at } as WorkOrder);
    expect(Object.keys(payload).sort()).toEqual(Object.keys(WorkOrderSchema.shape).sort());
  });
});
