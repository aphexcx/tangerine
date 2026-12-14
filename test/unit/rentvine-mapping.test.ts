import { describe, expect, it } from "vitest";
import {
  htmlToText,
  overlapStart,
  workOrderRecord,
} from "../../src/integrations/pms/connectors/rentvine/mapping.js";
import type { WireWorkOrder } from "../../src/integrations/pms/connectors/rentvine/wire.js";

const order = (patch: Partial<WireWorkOrder> = {}): WireWorkOrder => ({
  workOrderID: "2314",
  workOrderNumber: "102161",
  propertyID: "84",
  unitID: "96",
  vendorContactID: null,
  primaryWorkOrderStatusID: "2",
  priorityID: "2",
  isInternal: false,
  isSharedWithTenant: true,
  description: "<p>Leaky faucet</p>",
  ...patch,
});

describe("htmlToText", () => {
  it("strips tags, keeps paragraph breaks and decodes entities once", () => {
    expect(
      htmlToText(
        "<p>Sink &amp; tub <b>clogged</b></p><p>Since&nbsp;Monday<br>Unit&#39;s 2C &#x2014; &amp;lt;</p>",
      ),
    ).toBe("Sink & tub clogged\nSince Monday\nUnit's 2C \u2014 &lt;");
  });

  it("drops script and style content and blank lines", () => {
    expect(
      htmlToText("<style>p{}</style><p> </p><div>  Gas   smell </div><script>x()</script>"),
    ).toBe("Gas smell");
  });

  it("leaves unknown entities as they are", () => {
    expect(htmlToText("a &bogus; b &#0; c")).toBe("a &bogus; b &#0; c");
  });

  it("decodes named em dash entities", () => {
    expect(htmlToText("a&mdash;b")).toBe("a\u2014b");
  });
});

describe("workOrderRecord", () => {
  it("titles an order with the first sentence of its first paragraph", () => {
    const record = workOrderRecord(
      order({ description: "<p>Water leak under sink. It started at 6 pm.</p><p>Bucket out.</p>" }),
    );
    expect(record?.title).toBe("Water leak under sink");
    expect(record?.description).toBe("Water leak under sink. It started at 6 pm.\nBucket out.");
  });

  it("does not end a sentence at an abbreviation followed by a digit", () => {
    expect(workOrderRecord(order({ description: "<p>Apt. 4 has no heat</p>" }))?.title).toBe(
      "Apt. 4 has no heat",
    );
  });

  it("caps the title at 120 characters", () => {
    const title = workOrderRecord(order({ description: `<p>${"word ".repeat(60)}</p>` }))?.title;
    expect(title).toHaveLength(120);
    expect(title?.endsWith("…")).toBe(true);
  });

  it("falls back to the order number when the description is empty", () => {
    expect(workOrderRecord(order({ description: null }))?.title).toBe("Work order 102161");
  });

  it.each([
    ["4", "emergency"],
    ["3", "urgent"],
    ["2", "routine"],
    ["1", "routine"],
    [null, "routine"],
  ] as const)("maps priority %s to %s", (priorityID, priority) => {
    expect(workOrderRecord(order({ priorityID }))?.priority).toBe(priority);
  });

  it("is assigned when a vendor is set and open otherwise", () => {
    expect(workOrderRecord(order())?.status).toBe("open");
    expect(workOrderRecord(order({ vendorContactID: "125" }))?.status).toBe("assigned");
  });

  it.each([
    ["that is closed", { primaryWorkOrderStatusID: "3" }],
    ["that is cancelled", { primaryWorkOrderStatusID: "5" }],
    ["internal", { isInternal: true }],
    ["of unknown visibility", { isInternal: undefined }],
    ["not shared with the tenant", { isSharedWithTenant: false }],
    ["without a property", { propertyID: null }],
    ["without a unit", { unitID: null }],
  ] as const)("skips an order %s", (_label, patch) => {
    expect(workOrderRecord(order(patch as Partial<WireWorkOrder>))).toBeNull();
  });
});

describe("overlapStart", () => {
  it("starts 24 hours before the cursor, in Rentvine's format", () => {
    expect(overlapStart("2026-04-23 15:30:58")).toBe("2026-04-22 15:30:58");
  });

  it("crosses month, year and leap-day boundaries", () => {
    expect(overlapStart("2026-03-01 00:00:00")).toBe("2026-02-28 00:00:00");
    expect(overlapStart("2028-03-01 08:00:00")).toBe("2028-02-29 08:00:00");
    expect(overlapStart("2027-01-01 00:00:05")).toBe("2026-12-31 00:00:05");
  });

  it("rejects anything that is not a Rentvine time", () => {
    expect(overlapStart("2026-04-23T15:30:58Z")).toBeNull();
    expect(overlapStart("yesterday")).toBeNull();
    expect(overlapStart("2026-13-45 99:99:99")).toBeNull();
  });
});
