import { describe, expect, it } from "vitest";
import { OPERATIONS } from "../../src/operations/registry.js";

const writes = OPERATIONS.filter((op) => op.risk !== "read");

describe("write idempotency", () => {
  it("makes every write idempotent unless it names a reason", () => {
    expect(OPERATIONS.filter((op) => op.risk === "read" && op.notIdempotent !== undefined)).toEqual(
      [],
    );
    expect(writes.filter((op) => op.idempotent === (op.notIdempotent !== undefined))).toEqual([]);
    expect(
      Object.fromEntries(
        writes
          .filter((op) => op.notIdempotent !== undefined)
          .map((op) => [op.id, op.notIdempotent])
          .sort(([a], [b]) => String(a).localeCompare(String(b))),
      ),
    ).toEqual({
      "apikey.create": "credential",
      "apikey.revoke": "credential",
      "backup.restore": "instance-wide",
      "numbers.quote-purchase": "creates-nothing",
      "numbers.quote-removal": "creates-nothing",
      "organization.create": "credential",
      "pms.connect": "credential",
      "pms.rotate": "credential",
      "resident-import.rows": "row-keys",
      "tour.feed-create": "secret-response",
      "tour.feed-rotate": "secret-response",
    });
  });

  it("never stores a credential, keeps bridged writes on the control plane and never reads", () => {
    expect(
      writes.filter((op) => (op.risk === "credential") !== (op.notIdempotent === "credential")),
    ).toEqual([]);
    expect(
      writes.filter(
        (op) => op.bridge && !op.externalIdempotency && op.notIdempotent !== "creates-nothing",
      ),
    ).toEqual([]);
    expect(writes.filter((op) => op.externalIdempotency && !op.bridge)).toEqual([]);
    expect(writes.filter((op) => op.instanceWide && op.idempotent)).toEqual([]);
    expect(OPERATIONS.filter((op) => op.risk === "read" && op.idempotent)).toEqual([]);
  });
});

describe("local-only operations", () => {
  it("keeps local-only operations off the bridge and routing behind admin", () => {
    expect(OPERATIONS.filter((op) => op.localOnly && op.bridge).map((op) => op.id)).toEqual([]);
    expect(
      OPERATIONS.filter((op) => op.risk === "routing" && op.scope !== "admin").map((op) => op.id),
    ).toEqual([]);
    expect(
      OPERATIONS.filter((op) => op.risk === "routing" && op.bridge && op.localOnly).map(
        (op) => op.id,
      ),
    ).toEqual([]);
    expect(
      OPERATIONS.filter((op) => op.risk === "routing" && op.bridge)
        .map((op) => op.id)
        .sort(),
    ).toEqual(["lines.publish", "lines.save-draft"]);
  });
});
