import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  abandonServiceReceipt,
  cleanupServiceReceipt,
  installGeneration,
  issueServiceKey,
  revokeServiceKey,
} from "../../src/cli/service-issuance.js";
import { makePrivateDir } from "./private-dir.js";

let db: DatabaseSync;
let dir: string;
let fifoCleanup: (() => Promise<void>) | undefined;
const orgId = randomUUID();
let input: { orgId: string; operationId: string; generation: number; receiptDir: string };
const exec = promisify(execFile);
const schema = `CREATE TABLE organizations (id TEXT PRIMARY KEY);
    CREATE TABLE api_keys (id TEXT PRIMARY KEY, org_id TEXT, name TEXT, prefix TEXT, key_hash TEXT UNIQUE, scopes TEXT, revoked_at INTEGER);
    CREATE TABLE service_generations (org_id TEXT PRIMARY KEY, generation INTEGER);
    CREATE TABLE service_issuances (operation_id TEXT PRIMARY KEY, org_id TEXT, generation INTEGER, scopes TEXT, key_id TEXT, key_hash TEXT, receipt_dir TEXT, cleaned INTEGER DEFAULT 0);`;

beforeEach(() => {
  dir = makePrivateDir(".service-issuance-test-");
  input = { orgId, operationId: randomUUID(), generation: 1, receiptDir: dir };
  db = new DatabaseSync(":memory:");
  db.exec(schema);
  db.prepare("INSERT INTO organizations VALUES (?)").run(orgId);
  installGeneration(db, orgId, 1);
});

afterEach(async () => {
  await fifoCleanup?.();
  fifoCleanup = undefined;
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("service issuance", () => {
  it("recovers a durable receipt after a transaction fails and retries the same key", () => {
    expect(() =>
      issueServiceKey(db, input, (point) => {
        if (point === "receipt-durable") throw new Error("injected");
      }),
    ).toThrow("injected");
    expect(db.prepare("SELECT count(*) AS n FROM api_keys").get()?.n).toBe(0);
    const receipt = JSON.parse(readFileSync(join(dir, `${input.operationId}.json`), "utf8"));
    const result = issueServiceKey(db, input);
    expect(result).toEqual({ keyId: receipt.keyId, keyHash: receipt.keyHash });
    expect(issueServiceKey(db, input)).toEqual(result);
    expect(db.prepare("SELECT count(*) AS n FROM api_keys").get()?.n).toBe(1);
  });

  it("rejects stale issuance and revocation after a newer generation is installed", () => {
    const key = issueServiceKey(db, input);
    installGeneration(db, orgId, 2);
    expect(() => issueServiceKey(db, input)).toThrow("generation not installed");
    expect(() => revokeServiceKey(db, orgId, 1, key.keyId)).toThrow("generation not installed");
    expect(
      db.prepare("SELECT revoked_at FROM api_keys WHERE id = ?").get(key.keyId)?.revoked_at,
    ).toBeNull();
    revokeServiceKey(db, orgId, 2, key.keyId);
    revokeServiceKey(db, orgId, 2, key.keyId);
  });

  it("recovers after the commit succeeds but the response is lost", () => {
    expect(() =>
      issueServiceKey(db, input, (point) => {
        if (point === "after-commit") throw new Error("lost response");
      }),
    ).toThrow("lost response");
    expect(() => cleanupServiceReceipt(db, input, "0".repeat(64))).toThrow("issuance conflict");
    const result = issueServiceKey(db, input);
    expect(db.prepare("SELECT count(*) AS n FROM api_keys").get()?.n).toBe(1);
    expect(JSON.parse(readFileSync(join(dir, `${input.operationId}.json`), "utf8")).keyHash).toBe(
      result.keyHash,
    );
  });

  it("tombstones before cleanup and permits cleanup retry without reissuing", () => {
    const { keyHash } = issueServiceKey(db, input);
    expect(() => cleanupServiceReceipt(db, input, "0".repeat(64))).toThrow("issuance conflict");
    expect(() =>
      cleanupServiceReceipt(db, input, keyHash, () => {
        throw new Error("injected");
      }),
    ).toThrow("injected");
    expect(() => issueServiceKey(db, input)).toThrow("issuance conflict");
    cleanupServiceReceipt(db, input, keyHash);
    cleanupServiceReceipt(db, input, keyHash);
    expect(() => readFileSync(join(dir, `${input.operationId}.json`))).toThrow();
  });

  it("refuses a symlink receipt and does not mint a key", () => {
    symlinkSync("/dev/null", join(dir, `${input.operationId}.json`));
    expect(() => issueServiceKey(db, input)).toThrow();
    expect(db.prepare("SELECT count(*) AS n FROM api_keys").get()?.n).toBe(0);
  });

  it("rejects a FIFO receipt without blocking the write transaction", async () => {
    const dbPath = join(dir, "fifo.db");
    const disk = new DatabaseSync(dbPath);
    let diskClosed = false;
    const closeDisk = () => {
      if (!diskClosed) {
        disk.close();
        diskClosed = true;
      }
    };
    try {
      disk.exec(schema);
      disk.prepare("INSERT INTO organizations VALUES (?)").run(orgId);
      installGeneration(disk, orgId, 1);
      execFileSync("mkfifo", [join(dir, `${input.operationId}.json`)]);
      const source = `import { DatabaseSync } from 'node:sqlite';
      import { writeSync } from 'node:fs';
      import { issueServiceKey } from './src/cli/service-issuance.ts';
      const db = new DatabaseSync(process.argv[1]);
      const input = JSON.parse(process.argv[2]);
      writeSync(1, 'ready\\n');
      await new Promise(resolve => process.stdin.once('data', resolve));
      try { issueServiceKey(db, input); }
      catch (error) {
        if (error.message !== 'unsafe receipt') process.exit(3);
        writeSync(1, 'rejected\\n');
        await new Promise(resolve => process.stdin.once('data', resolve));
        db.close(); process.exit(2);
      }`;
      const child = spawn(process.execPath, [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        source,
        dbPath,
        JSON.stringify(input),
      ]);
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      fifoCleanup = async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await closed;
        closeDisk();
      };
      try {
        const exitCode = await new Promise<number | null>((resolve, reject) => {
          let failure: Error | undefined;
          let timer = setTimeout(() => {
            failure = new Error("FIFO test subprocess did not start");
            child.kill("SIGKILL");
          }, 25_000);
          let output = "";
          let ready = false;
          child.stdout.on("data", (data: Buffer) => {
            output += data.toString();
            const newline = output.indexOf("\n");
            if (newline < 0) return;
            const line = output.slice(0, newline);
            output = output.slice(newline + 1);
            clearTimeout(timer);
            if (!ready && line === "ready") {
              ready = true;
              timer = setTimeout(() => {
                failure = new Error("FIFO receipt blocked issuance");
                child.kill("SIGKILL");
              }, 5_000);
              child.stdin.write("start\n");
            } else if (ready && line === "rejected") {
              try {
                expect(disk.prepare("SELECT count(*) AS n FROM api_keys").get()?.n).toBe(0);
                disk.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; ROLLBACK");
                child.stdin.end("done\n");
              } catch (error) {
                failure = error as Error;
                child.kill("SIGKILL");
              }
              timer = setTimeout(() => {
                failure = new Error("FIFO test subprocess did not exit");
                child.kill("SIGKILL");
              }, 5_000);
            } else {
              failure = new Error("FIFO test subprocess sent an invalid signal");
              child.kill("SIGKILL");
            }
          });
          child.stdin.on("error", () => {});
          child.once("error", (error) => {
            failure = error;
          });
          child.once("close", (code) => {
            clearTimeout(timer);
            if (failure) reject(failure);
            else resolve(code);
          });
        });
        expect(exitCode).toBe(2);
      } finally {
        await fifoCleanup();
      }
    } finally {
      closeDisk();
    }
  }, 45_000);

  it("abandons only an uncommitted operation and permanently rejects late issuance", () => {
    expect(() =>
      issueServiceKey(db, input, (point) => {
        if (point === "receipt-durable") throw new Error("injected");
      }),
    ).toThrow();
    installGeneration(db, orgId, 2);
    const current = { ...input, generation: 2 };
    abandonServiceReceipt(db, current);
    abandonServiceReceipt(db, current);
    expect(() => issueServiceKey(db, current)).toThrow("issuance conflict");
    const next = { ...current, operationId: randomUUID() };
    issueServiceKey(db, next);
    expect(() => abandonServiceReceipt(db, next)).toThrow("operation already issued");
  });

  it("serializes concurrent processes and recovers after process death", async () => {
    const dbPath = join(dir, "test.db");
    const disk = new DatabaseSync(dbPath);
    disk.exec(`PRAGMA journal_mode = WAL; ${schema}`);
    disk.prepare("INSERT INTO organizations VALUES (?)").run(orgId);
    installGeneration(disk, orgId, 1);
    const source = `import { DatabaseSync } from 'node:sqlite';
      import { issueServiceKey } from './src/cli/service-issuance.ts';
      const db = new DatabaseSync(process.argv[1]);
      const input = JSON.parse(process.argv[2]);
      const result = issueServiceKey(db, input, point => { if (process.argv[3] === point) process.exit(19); });
      console.log(JSON.stringify(result)); db.close();`;
    const run = (fault = "") =>
      exec(process.execPath, [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        source,
        dbPath,
        JSON.stringify(input),
        fault,
      ]);
    await expect(run("temporary-durable")).rejects.toMatchObject({ code: 19 });
    await expect(run("receipt-linked")).rejects.toMatchObject({ code: 19 });
    const [first, second] = await Promise.all([run(), run()]);
    expect(JSON.parse(first.stdout)).toEqual(JSON.parse(second.stdout));
    expect(disk.prepare("SELECT count(*) AS n FROM api_keys").get()?.n).toBe(1);
    disk.close();
  });

  it.each([
    ["issue", "generation"],
    ["generation", "issue"],
    ["revoke", "generation"],
    ["generation", "revoke"],
  ])(
    "serializes %s before %s across processes",
    async (first, second) => {
      const dbPath = join(dir, "race.db");
      const barrier = join(dir, "release");
      const disk = new DatabaseSync(dbPath);
      disk.exec(`PRAGMA journal_mode = WAL; ${schema}`);
      disk.prepare("INSERT INTO organizations VALUES (?)").run(orgId);
      installGeneration(disk, orgId, 1);
      const keyId =
        first === "revoke" || second === "revoke" ? issueServiceKey(disk, input).keyId : "";
      const source = `import { DatabaseSync } from 'node:sqlite';
      import { existsSync, writeSync } from 'node:fs';
      import { issueServiceKey, installGeneration, revokeServiceKey } from './src/cli/service-issuance.ts';
      const [path, raw, action, hold, barrier, keyId] = process.argv.slice(1);
      const db = new DatabaseSync(path); const input = JSON.parse(raw);
      const originalExec = db.exec.bind(db);
      if (hold === 'no') db.exec = sql => {
        if (!sql.includes('BEGIN IMMEDIATE')) return originalExec(sql);
        try { return originalExec(sql.replace('busy_timeout = 60000', 'busy_timeout = 0')); }
        catch (error) {
          if (error.errcode !== 5) throw error;
          writeSync(1, 'contended\\n');
          while (!existsSync(barrier)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
          return originalExec(sql);
        }
      };
      const fault = point => { if (hold === 'yes' && point === 'before-commit') {
        writeSync(1, 'locked\\n');
        while (!existsSync(barrier)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }};
      try {
        if (action === 'generation') installGeneration(db, input.orgId, 2, fault);
        else if (action === 'issue') issueServiceKey(db, input, fault);
        else revokeServiceKey(db, input.orgId, 1, keyId, fault);
        db.close(); process.exit(0);
      } catch (error) { writeSync(1, 'error:' + error.message + '\\n'); db.close(); process.exit(2); }`;
      function start(action: string, hold: boolean) {
        const child = spawn(process.execPath, [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          source,
          dbPath,
          JSON.stringify(input),
          action,
          hold ? "yes" : "no",
          barrier,
          keyId,
        ]);
        let output = "";
        const listeners: Array<() => void> = [];
        child.stdout.on("data", (chunk) => {
          output += String(chunk);
          for (const listener of listeners) listener();
        });
        const marker = (text: string) =>
          new Promise<void>((resolve, reject) => {
            const check = () => {
              if (output.includes(`${text}\n`)) resolve();
            };
            listeners.push(check);
            check();
            child.once("exit", () => {
              if (!output.includes(`${text}\n`)) reject(new Error(`child exited before ${text}`));
            });
          });
        const exit = new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", resolve);
        });
        return { child, marker, exit, output: () => output };
      }
      const holder = start(first, true);
      await holder.marker("locked");
      const contender = start(second, false);
      await contender.marker("contended");
      writeFileSync(barrier, "release");
      expect(await holder.exit).toBe(0);
      expect(await contender.exit).toBe(first === "generation" ? 2 : 0);
      if (first === "generation")
        expect(contender.output()).toContain("error:generation not installed\n");
      expect(
        disk.prepare("SELECT generation FROM service_generations WHERE org_id = ?").get(orgId)
          ?.generation,
      ).toBe(2);
      if (first === "issue" || second === "issue")
        expect(disk.prepare("SELECT count(*) AS n FROM api_keys").get()?.n).toBe(
          first === "issue" ? 1 : 0,
        );
      else
        expect(
          disk.prepare("SELECT revoked_at FROM api_keys WHERE id = ?").get(keyId)?.revoked_at ===
            null,
        ).toBe(first === "generation");
      disk.close();
    },
    30_000,
  );
});
