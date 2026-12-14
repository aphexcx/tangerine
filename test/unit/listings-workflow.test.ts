import { describe, expect, it } from "vitest";
import { configuredSystemPrompt } from "../../src/agent/prompts.js";
import { workflowPermitsOperation } from "../../src/lines/authorization.js";
import { LINE_TEMPLATES, resolveLineRevision } from "../../src/lines/config.js";
import { ListingInput, validateListing } from "../../src/listings/schemas.js";

describe("availability workflow", () => {
  it("is independent and enabled in both leasing templates", () => {
    for (const template of ["front_desk", "prospective_tenants"]) {
      const line = LINE_TEMPLATES.find((item) => item.id === template);
      const availability = line?.workflows.find(
        (workflow) => workflow.id === "availability_answers",
      );
      expect(availability).toMatchObject({
        kind: "builtin",
        enabled: true,
        identification: "not_needed",
      });
      expect(workflowPermitsOperation(availability ?? null, "search_listings", false)).toBe(true);
      for (const workflow of line?.workflows ?? []) {
        expect(workflowPermitsOperation(workflow, "get_property_facts", false)).toBe(true);
      }
    }
  });

  it("instructs the assistant not to guess and not to quote absent or stale results", () => {
    const propertyId = "11111111-1111-4111-8111-111111111111";
    const template = LINE_TEMPLATES.find((item) => item.id === "front_desk");
    if (!template) throw new Error("missing template");
    const revision = {
      ...resolveLineRevision(undefined, propertyId),
      workflows: template.workflows,
    };
    const prompt = configuredSystemPrompt(
      JSON.stringify({ kind: "configured", revision }),
      propertyId,
    );
    expect(prompt.cached).toContain("Quote only fresh results");
    expect(prompt.cached).toContain("Never guess a listing, price or special");
    expect(prompt.cached).toContain("An assistance animal is not a pet");
    expect(prompt.cached).toContain(
      "If the caller gives only a month, a season or a vague time, ask once for a rough day before saving",
    );
    expect(prompt.cached).toContain("never ask about or act on race");
    expect(prompt.cached).toContain("If no match is returned or the data is stale");
    expect(prompt.cached).toContain(
      "select the leasing inquiry workflow immediately, before asking for their name, phone number or move-in date",
    );
    expect(prompt.cached).toContain(
      "Never direct the caller to a website, paperwork, hours, or a phone number unless it is in the trusted property facts",
    );
  });

  it("rejects inverted rent and an expired special", () => {
    const base = ListingInput.parse({
      label: "Studio",
      unitId: null,
      bedrooms: 0,
      bathrooms: 1,
      squareFeet: null,
      rentMin: 1200,
      rentMax: 1100,
      deposit: null,
      availableDate: null,
      availableCount: 1,
      leaseLengths: [12],
      special: null,
      status: "available",
      source: "manual",
    });
    expect(validateListing(base, "2030-01-02")).toBeTruthy();
    expect(
      validateListing(
        { ...base, rentMax: 1300, special: { text: "Discount", endsOn: "2030-01-01" } },
        "2030-01-02",
      ),
    ).toBeTruthy();
    expect(
      validateListing(
        { ...base, rentMax: 1300, special: { text: "Discount", endsOn: "2030-01-02" } },
        "2030-01-02",
      ),
    ).toBeNull();
  });
});
