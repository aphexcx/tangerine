import assert from "node:assert/strict";
import { chmodSync, existsSync, linkSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { Scenario } from "../lib/scenario.js";

const ROOT = "/data/backup-proof";
const SOURCE = `${ROOT}/source.db`;
const GOOD = `${ROOT}/good.yml`;
const MISSING = `${ROOT}/missing.yml`;
const BAD = `${ROOT}/bad.yml`;
const TARGET = `${ROOT}/restored.db`;
const BAD_SOURCE = `${ROOT}/bad-source.db`;
const TITLE = "Bedroom window does not latch";
const DESCRIPTION = "The bedroom window in 3C does not latch closed.";
const NEW_TITLE = "Bedroom window repair scheduled";

function check(actual: unknown, expected: unknown, label: string) {
  assert.ok(isDeepStrictEqual(actual, expected), label);
}

export const cliBackup: Scenario = {
  name: "cli-backup",
  summary:
    "Report backup and migration status, restore a verified local Litestream replica, and refuse bad replicas without publishing or damaging a destination.",
  proves: ["cli.backup.status", "cli.backup.verify", "cli.backup.restore", "cli.migrate.status"],
  line: { kind: "legacy" },
  world: ["openWorkOrder"],
  async run({ cell, observe }) {
    const scratch = join(cell.dataDir, "backup-proof");
    mkdirSync(scratch);
    chmodSync(scratch, 0o777);
    const host = (name: string) => join(scratch, name);
    const source = new DatabaseSync(join(cell.dataDir, "tangerine.db"), { readOnly: true });
    try {
      source.prepare("vacuum into ?").run(host("source.db"));
    } finally {
      source.close();
    }
    chmodSync(host("source.db"), 0o666);
    const run = async (args: string[], config?: string, database = SOURCE) => {
      const { code, stdout, stderr } = await cell.cliResult(args, undefined, {
        TANGERINE_DB_PATH: database,
        ...(config ? { LITESTREAM_CONFIG: config } : {}),
      });
      let body: unknown;
      if (stdout) {
        try {
          body = JSON.parse(stdout);
        } catch {
          throw new Error("backup CLI returned invalid JSON");
        }
      }
      return { code, body, stderr: stderr.trim() };
    };
    const ok = (body: unknown) => ({ code: 0, body, stderr: "" });
    for (const name of ["good", "missing", "bad"]) {
      mkdirSync(host(name));
      chmodSync(host(name), 0o777);
      writeFileSync(
        host(`${name}.yml`),
        `dbs:\n  - path: ${name === "bad" ? BAD_SOURCE : SOURCE}\n    replicas:\n      - type: file\n        path: ${ROOT}/${name}\n`,
        { mode: 0o644 },
      );
      chmodSync(host(`${name}.yml`), 0o644);
    }
    const replicate = async (config: string) => {
      const result = await cell.imageResult([
        "litestream",
        "replicate",
        "-once",
        "-force-snapshot",
        "-config",
        config,
      ]);
      assert.ok(result.code === 0, "could not create the local Litestream replica");
    };
    const ledger = await cell.imageResult([
      "node",
      "-e",
      "const { entries } = require('./drizzle/meta/_journal.json'); process.stdout.write(JSON.stringify([entries.length, entries.at(-1).tag]));",
    ]);
    assert.ok(ledger.code === 0, "image migration journal was unavailable");
    const [journal, schemaVersion] = JSON.parse(ledger.stdout) as [number, string];
    assert.ok(journal > 0 && typeof schemaVersion === "string");
    const unconfigured = await run(["backup", "status"]);
    const configured = await run(["backup", "status"], GOOD);
    const sizeBytes = statSync(host("source.db")).size;
    assert.ok(sizeBytes > 0);
    check(
      unconfigured,
      ok({
        databasePath: SOURCE,
        sizeBytes,
        replicationConfigured: false,
        configPath: "/etc/litestream.yml",
        schemaVersion,
      }),
      "unconfigured backup status changed",
    );
    check(
      configured,
      ok({
        databasePath: SOURCE,
        sizeBytes,
        replicationConfigured: true,
        configPath: GOOD,
        schemaVersion,
      }),
      "configured backup status changed",
    );
    const migrate = (path = SOURCE) => run(["migrate", "status"], undefined, path);
    check(
      await migrate(),
      ok({ applied: journal, journal, agree: true }),
      "migrated backup source did not agree with the journal",
    );
    check(
      await migrate(`${ROOT}/fresh.db`),
      ok({ applied: 0, journal, agree: false }),
      "empty database reported migration agreement",
    );

    await replicate(GOOD);
    const edited = new DatabaseSync(host("source.db"));
    try {
      const update = edited
        .prepare("update work_orders set title = ? where title = ?")
        .run(NEW_TITLE, TITLE);
      assert.ok(update.changes === 1, "could not distinguish the source from its backup");
    } finally {
      edited.close();
    }
    const report = {
      ok: true,
      problems: [],
      counts: {
        properties: [1, 1],
        residents: [2, 2],
        resident_phones: [2, 2],
        calls: [0, 0],
        call_turns: [0, 0],
        document_chunks: [2, 2],
        work_orders: [1, 1],
      },
      details: ["integrity_check: ok", "foreign_key_check: clean", "fts triggers: present"],
    };
    const verify = await run(["backup", "verify"], GOOD);
    check(verify, ok(report), "good backup verification changed");
    const refusal = (code: number, stderr: string) => ({ code, body: undefined, stderr });
    check(
      await run(["backup", "verify"]),
      refusal(
        2,
        "error: replication is not configured: set LITESTREAM_S3_BUCKET, or LITESTREAM_CONFIG for a replica that is not S3",
      ),
      "verify did not refuse missing configuration",
    );
    const restore = (output: string, config: string, ...flags: string[]) =>
      run(["backup", "restore", "--output", output, ...flags], config);
    check(
      await restore(TARGET, GOOD, "--dry-run"),
      ok({
        dryRun: true,
        operation: "backup.restore",
        plan: { outputPath: TARGET, livePath: SOURCE },
      }),
      "restore plan changed",
    );
    assert.ok(!existsSync(host("restored.db")), "dry run wrote a restore target");
    check(
      await restore(TARGET, GOOD),
      refusal(2, "error: backup.restore is a destructive operation; pass --yes to run it"),
      "restore did not require confirmation",
    );
    assert.ok(!existsSync(host("restored.db")), "unconfirmed restore wrote a target");
    const restored = await restore(TARGET, GOOD, "--yes");
    check(restored, ok(report), "good backup restore changed");
    const inspect = async <T>(script: string, ...args: string[]): Promise<T> => {
      const result = await cell.imageResult(["node", "--input-type=module", "-e", script, ...args]);
      assert.ok(result.code === 0, "could not inspect the backup fixture in the image");
      return JSON.parse(result.stdout) as T;
    };
    const readOrder = (file: string) =>
      inspect<string[][]>(
        `
        import { DatabaseSync } from "node:sqlite";
        const db = new DatabaseSync(process.argv[1], { readOnly: true });
        try {
          const rows = db.prepare("select title, description from work_orders").all();
          process.stdout.write(JSON.stringify(rows.map(({ title, description }) => [title, description])));
        } finally {
          db.close();
        }
      `,
        file,
      );
    const snapshotTarget = () =>
      inspect<[number, number, string] | null>(
        `
      import { createHash } from "node:crypto";
      import { existsSync, readFileSync, statSync } from "node:fs";
      const path = process.argv[1];
      const result = existsSync(path)
        ? [statSync(path).ino, statSync(path).mode & 0o777, createHash("sha256").update(readFileSync(path)).digest("hex")]
        : null;
      process.stdout.write(JSON.stringify(result));
    `,
        TARGET,
      );
    check(
      await readOrder(TARGET),
      [[TITLE, DESCRIPTION]],
      "the restored work order could not be read",
    );
    check(
      await migrate(TARGET),
      ok({ applied: journal, journal, agree: true }),
      "the restored migration ledger did not agree",
    );

    const target = await snapshotTarget();
    assert.ok(target?.[1] === 0o600, "restored destination is not private");
    const sourceInode = statSync(host("source.db")).ino;
    linkSync(host("source.db"), host("source-alias.db"));
    check(
      await restore(`${ROOT}/source-alias.db`, MISSING, "--yes"),
      refusal(
        2,
        `error: refusing to restore over the live database ${SOURCE}; name another --output`,
      ),
      "restore did not refuse a hard link to its source",
    );
    assert.ok(
      statSync(host("source.db")).ino === sourceInode &&
        statSync(host("source-alias.db")).ino === sourceInode,
      "protected source was replaced",
    );
    check(
      await readOrder(SOURCE),
      [[NEW_TITLE, DESCRIPTION]],
      "protected source lost its work order",
    );
    const missing = await run(["backup", "verify"], MISSING);
    assert.ok(
      missing.code === 1 &&
        missing.body === undefined &&
        /^error: restore into \/tmp\/tangerine-verify-[^/]+\/restored\.db failed: litestream restore exited 1: Error: no matching backup files available$/.test(
          missing.stderr,
        ),
      "verify did not refuse the empty replica",
    );

    await inspect<null>(
      `
      import { chmodSync, copyFileSync } from "node:fs";
      const [source, destination] = process.argv.slice(1);
      copyFileSync(source, destination);
      chmodSync(destination, 0o666);
      process.stdout.write("null");
    `,
      TARGET,
      BAD_SOURCE,
    );
    const liveEdit = new DatabaseSync(host("bad-source.db"));
    let trigger: unknown;
    try {
      trigger = liveEdit
        .prepare(
          "select sql from sqlite_schema where type = 'trigger' and name = 'document_chunks_fts_update'",
        )
        .get()?.sql;
      assert.ok(typeof trigger === "string", "source is missing the FTS trigger before snapshot");
      liveEdit.exec("drop trigger document_chunks_fts_update");
      liveEdit.exec("pragma wal_checkpoint(truncate)");
    } finally {
      liveEdit.close();
    }
    await replicate(BAD);
    const repaired = new DatabaseSync(host("bad-source.db"));
    try {
      repaired.exec(trigger);
      repaired.exec("pragma wal_checkpoint(truncate)");
    } finally {
      repaired.close();
    }
    const badVerify = await run(["backup", "verify"], BAD, BAD_SOURCE);
    check(
      badVerify,
      {
        code: 1,
        body: {
          ...report,
          ok: false,
          problems: ["missing trigger(s): document_chunks_fts_update"],
          details: ["integrity_check: ok", "foreign_key_check: clean"],
        },
        stderr: "",
      },
      "verify did not report the missing FTS trigger",
    );
    check(await snapshotTarget(), target, "verification changed the restored target");
    const absent = `${ROOT}/not-published.db`;
    const existing = await restore(TARGET, GOOD, "--yes");
    assert.ok(existing.code !== 0, "a good replica replaced an existing destination");
    check(await snapshotTarget(), target, "existing destination changed");
    for (const output of [TARGET, absent]) {
      const preserved = async () => {
        if (output === TARGET) {
          check(await snapshotTarget(), target, "failed restore damaged the existing destination");
        } else {
          assert.ok(
            !existsSync(host("not-published.db")),
            "failed restore published a destination",
          );
        }
      };
      check(
        await restore(output, MISSING, "--yes"),
        refusal(
          1,
          `error: restore into ${output} failed: litestream restore exited 1: Error: no matching backup files available`,
        ),
        "restore did not refuse the empty replica",
      );
      await preserved();
      check(
        await run(["backup", "restore", "--output", output, "--yes"], BAD, BAD_SOURCE),
        badVerify,
        "restore did not refuse the replica missing a required trigger",
      );
      await preserved();
    }
    observe("backup", {
      report: verify.body,
      record: await readOrder(TARGET),
      missingReplicaExit: missing.code,
      damagedReplica: badVerify.body,
      failedRestoreDestinations: ["existing preserved", "absent not published"],
    });
  },
};
