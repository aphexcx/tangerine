import assert from "node:assert/strict";
import type { Scenario } from "../lib/scenario.js";
import { UPGRADE_BASELINE } from "../lib/upgrade.js";

type Lead = {
  id: string;
  propertyId: string;
  name: string;
  phone: string;
  budget: number | null;
  status: string;
};

export const lifecycleRollback: Scenario = {
  name: "lifecycle-rollback",
  summary:
    "A pinned release restarts on the candidate's migrated volume and reads and updates a lead the candidate wrote.",
  proves: ["lifecycle.rollback.previous_release"],
  line: { kind: "legacy" },
  useUpgradeBaseline: true,
  async run({ cell, observe, startUpgradeCandidate, startRollbackBaseline }) {
    assert.ok(startUpgradeCandidate && startRollbackBaseline, "release handoff is required");
    const assertBaseline = async () => {
      const version = await fetch(`${cell.url}/version`);
      assert.equal(version.status, 200);
      assert.equal(((await version.json()) as { commit: string }).commit, UPGRADE_BASELINE);
    };
    const ledger = () =>
      cell.query<{ hash: string; created_at: number }>(
        "SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at",
      );
    const schema = () =>
      cell.query("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name");

    await assertBaseline();
    const original = ledger();
    assert.equal(original.length, 32);
    await startUpgradeCandidate();
    const migrated = ledger();
    assert.deepEqual(migrated.slice(0, 32), original, "candidate must retain the prior ledger");
    assert.equal(migrated[32]?.created_at, 1794905122364, "candidate must apply lead identity");
    const migratedSchema = schema();

    const seeded = {
      propertyId: cell.propertyId,
      name: "Tessa Shah",
      phone: "+15550104729",
      budget: 1850,
    };
    const { id } = await cell.api<Lead>("POST", "/leads", seeded);
    assert.ok(id, "candidate must create a lead");
    const path = `/leads/${id}`;

    await startRollbackBaseline();
    await assertBaseline();
    const readLead = async () => {
      const { id, propertyId, name, phone, budget, status } = await cell.api<Lead>("GET", path);
      return { id, propertyId, name, phone, budget, status };
    };
    const expected = { id, ...seeded, status: "new" };
    const restored = await readLead();
    assert.deepEqual(restored, expected, "pinned release must read the candidate lead unchanged");
    await cell.api("PATCH", path, { budget: 1950 });
    const updated = await readLead();
    assert.deepEqual(
      updated,
      { ...expected, budget: 1950 },
      "pinned release must persist the update",
    );

    assert.deepEqual(ledger(), migrated, "rollback must not change the migrated ledger");
    assert.deepEqual(schema(), migratedSchema, "rollback must not change the migrated schema");
    const indexes = cell
      .query<{ name: string }>(
        "SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN ('leads_open_phone_idx', 'leads_open_phone_name_idx') ORDER BY name",
      )
      .map(({ name }) => name);
    assert.deepEqual(indexes, ["leads_open_phone_name_idx"]);
    const integrity = cell.query<{ integrity_check: string }>("PRAGMA integrity_check");
    assert.equal(integrity.length, 1);
    assert.equal(integrity[0]?.integrity_check, "ok");
    const foreignKeyViolations = cell.query("PRAGMA foreign_key_check");
    assert.equal(foreignKeyViolations.length, 0);
    observe("migration", { before: original.length, retained: migrated.length, indexes });
    observe("integrity", { check: "ok", foreignKeyViolations: foreignKeyViolations.length });
    observe("restoredLead", restored);
    observe("updatedLead", updated);
  },
};
