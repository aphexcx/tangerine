import { describe, expect, it } from "vitest";
import { openingRouterCatalog } from "../../src/agent/opening-router.js";
import {
  LINE_TEMPLATES,
  resolveLineRevision,
  resolveLineSnapshot,
  validateLineRevision,
} from "../../src/lines/config.js";

describe("line configuration version 1", () => {
  it("uses the first Maintenance revision only when configuration is absent", () => {
    const line = resolveLineRevision(null, "property-a");
    expect(line.template).toEqual({ id: "maintenance", version: 1 });
    expect(line.workflows.map((workflow) => workflow.id)).toEqual([
      "report_repair",
      "request_status",
      "emergencies",
      "document_answers",
    ]);
    expect(resolveLineRevision(undefined, "property-a")).toEqual(line);
    expect(resolveLineSnapshot(undefined, "property-a")).toEqual({
      kind: "legacy",
      revision: line,
    });
    expect(resolveLineSnapshot(line, "property-a")).toEqual({ kind: "configured", revision: line });
    expect(() => resolveLineRevision({}, "property-a")).toThrow();
    expect(() => resolveLineRevision(line, "property-b")).toThrow("different property");
  });

  it("validates every template and keeps emergency handling enabled", () => {
    for (const template of LINE_TEMPLATES) {
      const line = validateLineRevision({
        schemaVersion: 1,
        lineId: "line",
        propertyId: "property",
        revision: 1,
        name: template.name,
        template: { id: template.id, version: template.version },
        workflows: template.workflows,
      });
      expect(
        line.workflows.some(
          (workflow) =>
            workflow.kind === "builtin" && workflow.builtinId === "emergencies" && workflow.enabled,
        ),
      ).toBe(true);
    }
  });

  it("keeps template revisions immutable while returning independent line copies", () => {
    const first = resolveLineRevision(null, "property");
    const workflow = first.workflows[0];
    if (!workflow) throw new Error("Maintenance workflow is missing");
    workflow.enabled = false;
    expect(resolveLineRevision(null, "property").workflows[0]?.enabled).toBe(true);
    expect(Object.isFrozen(LINE_TEMPLATES[0]?.workflows[0])).toBe(true);
  });

  it("rejects collection references unless the trusted caller supplies an allowlist", () => {
    const line = resolveLineRevision(null, "property");
    const workflows = line.workflows.map((workflow) =>
      workflow.id === "document_answers"
        ? { ...workflow, collectionIds: ["collection"] }
        : workflow,
    );
    expect(() => validateLineRevision({ ...line, workflows })).toThrow("unavailable");
    expect(validateLineRevision({ ...line, workflows }, new Set(["collection"])).workflows).toEqual(
      workflows,
    );
  });

  it("rejects unknown versions, unknown built-ins and weakened identity floors", () => {
    const line = resolveLineRevision(null, "property");
    expect(() => validateLineRevision({ ...line, schemaVersion: 2 })).toThrow();
    expect(() =>
      validateLineRevision({
        ...line,
        workflows: [{ ...line.workflows[0], builtinId: "unknown" }],
      }),
    ).toThrow();
    expect(() =>
      validateLineRevision({
        ...line,
        workflows: line.workflows.map((w) =>
          w.id === "request_status" ? { ...w, identification: "not_needed" } : w,
        ),
      }),
    ).toThrow("minimum");
    expect(() =>
      validateLineRevision({
        ...line,
        workflows: line.workflows.filter((w) => w.id !== "emergencies"),
      }),
    ).toThrow("emergency");
  });

  it("rejects out of bounds and duplicate data", () => {
    const line = resolveLineRevision(null, "property");
    expect(() => validateLineRevision({ ...line, name: "x".repeat(101) })).toThrow();
    expect(() =>
      validateLineRevision({ ...line, workflows: [...line.workflows, line.workflows[0]] }),
    ).toThrow("unique");
    expect(() =>
      validateLineRevision({ ...line, workflows: Array(21).fill(line.workflows[0]) }),
    ).toThrow();
    expect(() =>
      validateLineRevision({
        ...line,
        workflows: [
          ...line.workflows,
          {
            id: "custom",
            kind: "custom",
            enabled: true,
            name: "x",
            appliesWhen: "x".repeat(501),
            collectionIds: [],
            details: [],
            identification: "not_needed",
            outcome: "save_office_message",
          },
        ],
      }),
    ).toThrow();
  });
});

describe("opening router catalog", () => {
  it("offers only enabled workflows and never an emergency one", () => {
    for (const template of LINE_TEMPLATES) {
      const offered = template.workflows.filter(
        (workflow) => !(workflow.kind === "builtin" && workflow.builtinId === "emergencies"),
      );
      const [disabled] = offered;
      if (!disabled) continue;
      const revision = {
        ...resolveLineRevision(null, "property-a"),
        workflows: template.workflows.map((workflow) =>
          workflow.id === disabled.id ? { ...workflow, enabled: false } : workflow,
        ),
      };
      expect(openingRouterCatalog(revision).map((entry) => entry.id)).toEqual(
        offered
          .filter((workflow) => workflow.enabled && workflow.id !== disabled.id)
          .map((workflow) => workflow.id),
      );
    }
  });
});
