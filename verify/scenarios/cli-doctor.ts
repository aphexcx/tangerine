import assert from "node:assert/strict";
import { SECRETS } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type Doctor = {
  database: string;
  schemaVersion: string | null;
  org: { id: string; name: string } | null;
  telephony: string;
  serviceState: string;
};

export const cliDoctor: Scenario = {
  name: "cli-doctor",
  summary:
    "The image's doctor command reports the database, latest applied schema, organization, telephony and service state. It distinguishes a reachable unmigrated database and exits nonzero for an inaccessible database, invalid configuration, or a missing required startup variable.",
  proves: ["cli.doctor"],
  line: { kind: "legacy" },
  async run({ cell, world, observe }) {
    const doctor = async (env: Record<string, string> = {}) => {
      const result = await cell.cliResult(["doctor"], undefined, env);
      if (result.code !== 0) assert.equal(result.stdout, "", "doctor errors have no stdout");
      return {
        code: result.code,
        report: result.stdout.trim() ? (JSON.parse(result.stdout) as Doctor) : null,
        stderr: result.stderr.trim(),
      };
    };
    const partialPath = "/data/partial.db";
    const setup = await cell.imageResult(
      [
        "node",
        "--input-type=module",
        "-e",
        `
          import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
          import { join } from "node:path";
          import { tmpdir } from "node:os";
          import { createDb } from "./dist/db/client.js";
          import { MIGRATIONS_FOLDER, runMigrations } from "./dist/db/migrate.js";
          const folder = mkdtempSync(join(tmpdir(), "doctor-migrations-"));
          cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
          const path = join(folder, "meta", "_journal.json");
          const journal = JSON.parse(readFileSync(path, "utf8"));
          const latest = journal.entries.pop().tag;
          const previous = journal.entries.at(-1).tag;
          writeFileSync(path, JSON.stringify(journal));
          const client = createDb(process.env.TANGERINE_DB_PATH);
          try {
            await runMigrations(client, folder);
          } finally {
            client.sqlite.close();
          }
          process.stdout.write(JSON.stringify({ latest, previous }));
        `,
      ],
      undefined,
      { TANGERINE_DB_PATH: partialPath },
    );
    assert.equal(setup.code, 0, "could not prepare the partially migrated database");
    const tags = JSON.parse(setup.stdout) as { latest: string; previous: string };

    const startup = {
      TELEPHONY_PROVIDER: "retell",
      TANGERINE_LLM_PROVIDER: "anthropic",
      RETELL_API_KEY: SECRETS.retellKey,
      RETELL_WEBSOCKET_SECRET: SECRETS.socketSecret,
    };
    const deployment = {
      ...startup,
      PUBLIC_BASE_URL: "https://verify.invalid",
      ANTHROPIC_API_KEY: "verify-placeholder",
    };
    const healthy = await doctor(deployment);
    const partial = await doctor({ ...deployment, TANGERINE_DB_PATH: partialPath });
    const unmigrated = await doctor({ ...deployment, TANGERINE_DB_PATH: "/data/unmigrated.db" });
    const unreachable = await doctor({
      ...deployment,
      TANGERINE_DB_PATH: "/missing/dir/tangerine.db",
    });
    const badTelephony = await doctor({ ...deployment, TELEPHONY_PROVIDER: "bogus" });
    const badPort = await doctor({ ...deployment, PORT: "notaport" });
    const missingModelKey = await doctor({
      ...startup,
      PUBLIC_BASE_URL: deployment.PUBLIC_BASE_URL,
    });
    const missingPublicUrl = await doctor({
      ...startup,
      ANTHROPIC_API_KEY: deployment.ANTHROPIC_API_KEY,
    });

    const baseReport = { database: "ok", telephony: "retell", serviceState: "active" };
    const success = (report: Doctor) => ({ code: 0, report, stderr: "" });
    const normalized = (result: typeof healthy, schemaTag: string, schemaLabel: string) => ({
      ...result,
      report: result.report && {
        ...result.report,
        schemaVersion: result.report.schemaVersion === schemaTag ? schemaLabel : "unexpected",
        org: result.report.org && {
          ...result.report.org,
          id: result.report.org.id === world.orgId ? "home" : "unexpected",
        },
      },
    });
    const results = {
      healthy: normalized(healthy, tags.latest, "latest"),
      partial: normalized(partial, tags.previous, "previous"),
      unmigrated,
      unreachable,
      badTelephony,
      badPort,
      missingModelKey,
      missingPublicUrl,
    };
    const failed = (stderr: string) => ({ code: 1, report: null, stderr });
    assert.deepEqual(results, {
      healthy: success({
        ...baseReport,
        schemaVersion: "latest",
        org: { id: "home", name: "Maple Court Homes" },
      }),
      partial: success({ ...baseReport, schemaVersion: "previous", org: null }),
      unmigrated: success({ ...baseReport, schemaVersion: null, org: null }),
      unreachable: failed("error: internal error (EACCES)"),
      badTelephony: failed(
        'error: Invalid configuration: TELEPHONY_PROVIDER: Invalid option: expected one of "twilio"|"retell"|"both"',
      ),
      badPort: failed(
        "error: Invalid configuration: PORT: Invalid input: expected number, received NaN",
      ),
      missingModelKey: failed(
        "error: Invalid configuration: ANTHROPIC_API_KEY: required when TANGERINE_LLM_PROVIDER=anthropic",
      ),
      missingPublicUrl: failed(
        "error: Invalid configuration: PUBLIC_BASE_URL: Invalid input: expected string, received undefined",
      ),
    });
    observe("doctor", results);
  },
};
