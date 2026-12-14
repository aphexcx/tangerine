import { describe, expect, it } from "vitest";
import {
  managedConsoleDeletes,
  managedPmsNontransactionalWrites,
  managedPmsWrites,
  withManagedWriteDeadline,
} from "../../src/http/managed-write.js";
import { OPERATIONS } from "../../src/operations/registry.js";
import { assertAllowed } from "../../src/operations/run.js";
import type { Actor } from "../../src/operations/types.js";

describe("managed PMS write policy", () => {
  it("limits the scope exception to the three reviewed operations", () => {
    const eligible = OPERATIONS.filter((operation) => managedPmsWrites.has(operation.id)).map(
      (operation) => operation.id,
    );
    expect(new Set(eligible)).toEqual(new Set(["pms.connect", "pms.rotate", "pms.disconnect"]));
    expect(managedPmsWrites).toEqual(new Set(eligible));
  });

  it("limits the nontransactional exception to credential verification", () => {
    expect(managedPmsNontransactionalWrites).toEqual(new Set(["pms.connect", "pms.rotate"]));
    for (const id of managedPmsNontransactionalWrites) expect(managedPmsWrites.has(id)).toBe(true);
  });

  it("limits the console delete exception to residents, documents and leads", () => {
    expect(managedConsoleDeletes).toEqual(
      new Set(["resident.delete", "document.delete", "lead.delete"]),
    );
    for (const id of managedConsoleDeletes) {
      const operation = OPERATIONS.find((op) => op.id === id);
      expect(operation?.scope, id).toBe("admin");
      expect(operation?.transactional, id).toBe(true);
    }
  });

  it("puts every routed admin operation in a managed list on purpose", () => {
    const operationsTheManagedConsoleMayNotRun = new Set([
      "property.delete",
      "tour.feed-create",
      "tour.feed-rotate",
      "tour.feed-revoke",
      "webhook.delete",
      "lines.save-draft",
      "lines.publish",
    ]);
    for (const operation of OPERATIONS.filter((op) => op.http && op.scope === "admin")) {
      const allowed = managedPmsWrites.has(operation.id) || managedConsoleDeletes.has(operation.id);
      const refused = operationsTheManagedConsoleMayNotRun.has(operation.id);
      expect(
        allowed !== refused,
        `${operation.id} is an admin operation with an HTTP route. Decide whether the managed console may run it with a write key and a signed assertion: add it to managedPmsWrites or managedConsoleDeletes in src/http/managed-write.ts if it may, or to operationsTheManagedConsoleMayNotRun in this test if it may not. It must be in exactly one.`,
      ).toBe(true);
    }
  });

  it("keeps the console deletes at the admin scope for a write key without a managed assertion", () => {
    const actor: Actor = {
      surface: "http",
      orgId: "org",
      keyId: "key",
      scopes: ["read", "write"],
      propertyIds: null,
    };
    for (const id of managedConsoleDeletes) {
      const operation = OPERATIONS.find((op) => op.id === id);
      if (!operation) throw new Error(`missing ${id}`);
      expect(() => assertAllowed(operation, actor), id).toThrow(
        `${id} requires the admin scope; this key has read, write`,
      );
    }
  });

  it("denies every other admin operation to a managed write-scoped actor", () => {
    const actor: Actor = {
      surface: "http",
      orgId: "org",
      keyId: "key",
      scopes: ["read", "write"],
      propertyIds: null,
    };
    const deadline = {
      expiresAt: Date.now() + 10000,
      monotonicExpiresAt: performance.now() + 10000,
    };
    withManagedWriteDeadline(deadline, () => {
      for (const operation of OPERATIONS.filter((op) => op.scope === "admin" && !op.localOnly)) {
        if (managedPmsWrites.has(operation.id) || managedConsoleDeletes.has(operation.id))
          expect(() => assertAllowed(operation, actor)).not.toThrow();
        else
          expect(() => assertAllowed(operation, actor), operation.id).toThrow(
            /requires the admin scope/,
          );
      }
    });
  });
});
