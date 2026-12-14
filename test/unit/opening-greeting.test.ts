import { describe, expect, it, vi } from "vitest";
import type { Db } from "../../src/db/client.js";
import type { CallerRecognition } from "../../src/integrations/pms/recognition.js";
import {
  configuredSession,
  InvalidSessionSnapshotError,
  LINE_TEMPLATES,
  resolveLineSnapshot,
} from "../../src/lines/config.js";
import { openingGreeting, retellGreeting } from "../../src/retell/session.js";

const PROPERTY = "property-1";
const MAINTENANCE = "Thanks for calling the maintenance line. What can I help you with?";
const PLAIN = "Thanks for calling. How can I help?";
const recognition: CallerRecognition = { tier: "anonymous", reason: "not_recognized" };

function line(templateId: string | null, propertyId = PROPERTY): string {
  const template = LINE_TEMPLATES.find((item) => item.id === (templateId ?? "front_desk"));
  if (!template) throw new Error("Missing template");
  return JSON.stringify({
    kind: "configured",
    revision: {
      schemaVersion: 1,
      lineId: "line-1",
      propertyId,
      revision: 1,
      name: template.name,
      ...(templateId ? { template: { id: template.id, version: template.version } } : {}),
      workflows: template.workflows,
    },
  });
}

function propertyDb(read: () => unknown) {
  const findFirst = vi.fn(read);
  return { db: { query: { properties: { findFirst } } } as unknown as Db, findFirst };
}

function call(sessionConfigSnapshot: string | null) {
  return { orgId: "org-1", propertyId: PROPERTY, sessionConfigSnapshot, recognition };
}

function mainGreeting(snapshot: string | null): string {
  return configuredSession(snapshot, PROPERTY)
    ? "Thanks for calling. How can I help?"
    : retellGreeting(recognition);
}

describe("the Retell opening greeting", () => {
  it.each([
    ["a line with no snapshot", null, MAINTENANCE],
    ["a legacy snapshot", JSON.stringify(resolveLineSnapshot(undefined, PROPERTY)), MAINTENANCE],
    ["a Maintenance line", line("maintenance"), PLAIN],
    ["a Leasing line", line("prospective_tenants"), PLAIN],
    ["a Blank line", line("blank"), PLAIN],
    ["a configured line with no template", line(null), PLAIN],
  ])(
    "says what it said before for %s, without reading the property",
    async (_label, snapshot, expected) => {
      const { db, findFirst } = propertyDb(() => {
        throw new Error("no property read expected");
      });
      const greeting = await openingGreeting(db, call(snapshot));
      expect(greeting).toBe(expected);
      expect(greeting).toBe(mainGreeting(snapshot));
      expect(findFirst).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["an empty object", "{}"],
    ["text that is not JSON", "not json"],
    [
      "an unknown schema version",
      line("front_desk").replace('"schemaVersion":1', '"schemaVersion":2'),
    ],
    ["another property's Front desk line", line("front_desk", "property-2")],
    ["another property's Maintenance line", line("maintenance", "property-2")],
  ])("rejects %s exactly as the configured check does", async (_label, snapshot) => {
    const { db, findFirst } = propertyDb(() => ({ name: "Maple Court" }));
    expect(() => mainGreeting(snapshot)).toThrow(InvalidSessionSnapshotError);
    await expect(openingGreeting(db, call(snapshot))).rejects.toThrow(InvalidSessionSnapshotError);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("greets a Front desk line with the property's name after one property read", async () => {
    const { db, findFirst } = propertyDb(async () => ({ name: "  Maple Court " }));
    expect(await openingGreeting(db, call(line("front_desk")))).toBe(
      "Thanks for calling Maple Court. How can I help?",
    );
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the property is missing", async () => undefined],
    ["the name is empty", async () => ({ name: "" })],
    ["the name is only spaces", async () => ({ name: "   " })],
    ["the property read rejects", () => Promise.reject(new Error("database is locked"))],
    [
      "the property read throws",
      () => {
        throw new Error("database is closed");
      },
    ],
  ])("falls back to the plain greeting on a Front desk line when %s", async (_label, read) => {
    const { db, findFirst } = propertyDb(read);
    expect(await openingGreeting(db, call(line("front_desk")))).toBe(PLAIN);
    expect(findFirst).toHaveBeenCalledTimes(1);
  });
});
