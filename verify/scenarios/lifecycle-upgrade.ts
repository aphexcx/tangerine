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

export const lifecycleUpgrade: Scenario = {
  name: "lifecycle-upgrade",
  summary:
    "A rebuilt release seeds a lead through HTTP, then the candidate migrates the same volume and serves the lead intact.",
  proves: ["lifecycle.upgrade.from_release"],
  line: { kind: "legacy" },
  useUpgradeBaseline: true,
  async run({ cell, observe, startUpgradeCandidate }) {
    assert.ok(startUpgradeCandidate, "upgrade candidate handoff is required");
    const version = await fetch(`${cell.url}/version`);
    assert.equal(version.status, 200);
    assert.equal(((await version.json()) as { commit: string }).commit, UPGRADE_BASELINE);

    const ledger = () =>
      cell.query<{ hash: string; created_at: number }>(
        "SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at",
      );
    const identityIndexes = () =>
      cell
        .query<{ name: string }>(
          "SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN ('leads_open_phone_idx', 'leads_open_phone_name_idx') ORDER BY name",
        )
        .map(({ name }) => name);
    const before = ledger();
    assert.equal(before.length, 32);
    assert.deepEqual(identityIndexes(), ["leads_open_phone_idx"]);

    const seeded = {
      propertyId: cell.propertyId,
      name: "Anika Reed",
      phone: "+15550104174",
      budget: 1875,
    };
    const lead = await cell.api<Lead>("POST", "/leads", seeded);
    assert.ok(lead.id, "baseline API must create a lead");

    await startUpgradeCandidate();

    const after = ledger();
    assert.deepEqual(after.slice(0, 32), before, "the prior migration ledger must survive");
    assert.equal(
      after[32]?.created_at,
      1794905122364,
      "the lead identity migration must be applied",
    );
    const indexes = identityIndexes();
    assert.deepEqual(indexes, ["leads_open_phone_name_idx"]);
    const integrity = cell.query<{ integrity_check: string }>("PRAGMA integrity_check");
    assert.equal(integrity.length, 1);
    assert.equal(integrity[0]?.integrity_check, "ok");
    const foreignKeyViolations = cell.query("PRAGMA foreign_key_check");
    assert.equal(foreignKeyViolations.length, 0);

    const { id, propertyId, name, phone, budget, status } = await cell.api<Lead>(
      "GET",
      `/leads/${lead.id}`,
    );
    const persisted = { id, propertyId, name, phone, budget, status };
    assert.deepEqual(
      persisted,
      { id: lead.id, ...seeded, status: "new" },
      "upgrade changed the seeded lead",
    );
    observe("migration", { before: before.length, after: after.length, indexes });
    observe("integrity", {
      check: integrity[0]?.integrity_check,
      foreignKeyViolations: foreignKeyViolations.length,
    });
    observe("persistedLead", persisted);
  },
};
