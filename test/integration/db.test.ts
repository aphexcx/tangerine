import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants, DatabaseSync } from "node:sqlite";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../../src/db/client.js";
import { organizations } from "../../src/db/schema.js";
import { runAfterCommit } from "../../src/db/sqlite.js";
import { testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
const scratch = mkdtempSync(join(tmpdir(), "tangerine-adapter-"));
afterAll(() => {
  sqlite.close();
  rmSync(scratch, { recursive: true, force: true });
});
beforeEach(() => truncateAll(db));

describe("database adapter", () => {
  it("assigns distinct savepoint names to nested and sibling transactions", async () => {
    const names: string[] = [];
    sqlite.setAuthorizer((action, operation, name) => {
      if (action === constants.SQLITE_SAVEPOINT && operation === "BEGIN" && name) names.push(name);
      return constants.SQLITE_OK;
    });
    try {
      await db.transaction(async (tx) => {
        await tx.transaction(async (inner) => {
          await inner.transaction(async () => undefined);
        });
        await tx.transaction(async () => undefined);
      });
    } finally {
      sqlite.setAuthorizer(null);
    }
    expect(names).toHaveLength(3);
    expect(new Set(names).size).toBe(3);
  });

  it("isolates overlapping sibling savepoints and their callbacks", async () => {
    const calls: string[] = [];
    let releaseFirst!: () => void;
    let firstOpened!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const opened = new Promise<void>((resolve) => {
      firstOpened = resolve;
    });
    await db.transaction(async (tx) => {
      const first = tx.transaction(async (inner) => {
        await inner.insert(organizations).values({ name: "Rolled back" });
        runAfterCommit(() => calls.push("rolled back"));
        firstOpened();
        await gate;
        throw new Error("first failed");
      });
      const failed = expect(first).rejects.toThrow("first failed");
      await opened;
      const second = tx.transaction(async (inner) => {
        await inner.insert(organizations).values({ name: "Committed" });
        runAfterCommit(() => calls.push("committed"));
      });
      releaseFirst();
      await Promise.all([failed, second]);
      expect(calls).toEqual([]);
    });
    expect((await db.select().from(organizations)).map((row) => row.name)).toEqual(["Committed"]);
    expect(calls).toEqual(["committed"]);
  });

  it("retains rows from two overlapping successful siblings", async () => {
    let releaseFirst!: () => void;
    let firstOpened!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const opened = new Promise<void>((resolve) => {
      firstOpened = resolve;
    });
    await db.transaction(async (tx) => {
      const first = tx.transaction(async (inner) => {
        await inner.insert(organizations).values({ name: "First" });
        firstOpened();
        await gate;
      });
      await opened;
      const second = tx.transaction(async (inner) => {
        await inner.insert(organizations).values({ name: "Second" });
      });
      releaseFirst();
      await Promise.all([first, second]);
    });
    expect((await db.select().from(organizations)).map((row) => row.name)).toEqual([
      "First",
      "Second",
    ]);
  });
  it("discards callbacks from a rolled-back savepoint and retains sibling callbacks", async () => {
    const calls: string[] = [];
    await db.transaction(async (tx) => {
      runAfterCommit(() => calls.push("outer"));
      await expect(
        tx.transaction(async () => {
          runAfterCommit(() => calls.push("rolled back"));
          await db.transaction(async () => {
            runAfterCommit(() => calls.push("deeper"));
          });
          throw new Error("savepoint failed");
        }),
      ).rejects.toThrow("savepoint failed");
      await db.transaction(async () => {
        runAfterCommit(() => calls.push("sibling"));
      });
      expect(calls).toEqual([]);
    });
    expect(calls).toEqual(["outer", "sibling"]);
  });

  it("runs nested callbacks only after the outer commit, and drops them on outer rollback", async () => {
    const calls: string[] = [];
    await db.transaction(async (tx) => {
      await tx.transaction(async (inner) => {
        runAfterCommit(() => calls.push("nested"));
        await inner.transaction(async () => {
          runAfterCommit(() => calls.push("deeper"));
        });
      });
      expect(calls).toEqual([]);
      runAfterCommit(() => calls.push("outer"));
    });
    expect(calls).toEqual(["nested", "deeper", "outer"]);

    await expect(
      db.transaction(async (tx) => {
        await tx.transaction(async () => runAfterCommit(() => calls.push("discarded")));
        throw new Error("outer failed");
      }),
    ).rejects.toThrow("outer failed");
    expect(calls).toEqual(["nested", "deeper", "outer"]);
  });

  it("runs a callback at once when no transaction is open", () => {
    const calls: string[] = [];
    runAfterCommit(() => calls.push("now"));
    expect(calls).toEqual(["now"]);
  });

  it("nests a transaction as a savepoint instead of a second begin", async () => {
    const [outer] = await db.transaction(async (tx) => {
      const [org] = await tx.insert(organizations).values({ name: "Outer" }).returning();
      if (!org) throw new Error("no org");
      await expect(
        tx.transaction(async (inner) => {
          await inner.insert(organizations).values({ name: "Inner" });
          throw new Error("inner failed");
        }),
      ).rejects.toThrow("inner failed");
      return [org];
    });
    const names = (await db.select().from(organizations)).map((row) => row.name);
    expect(names).toEqual(["Outer"]);
    expect(outer?.name).toBe("Outer");
  });

  it("rolls the whole transaction back when the callback throws", async () => {
    await expect(
      db.transaction(async (tx) => {
        await tx.insert(organizations).values({ name: "Gone" });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await db.select().from(organizations)).toHaveLength(0);
  });

  it("stores a Date as epoch milliseconds and reads it back exactly", async () => {
    const at = new Date("2026-03-04T05:06:07.089Z");
    const [row] = await db
      .insert(organizations)
      .values({ name: "Clock", createdAt: at })
      .returning();
    const stored = await db.select().from(organizations).where(eq(organizations.name, "Clock"));
    expect(row?.createdAt.getTime()).toBe(at.getTime());
    expect(stored[0]?.createdAt.toISOString()).toBe("2026-03-04T05:06:07.089Z");
  });

  it("makes a statement outside an open transaction wait for it instead of reading its rows", async () => {
    let inserted!: () => void;
    const insertedRow = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const transaction = db.transaction(async (tx) => {
      await tx.insert(organizations).values({ name: "Uncommitted" });
      inserted();
      await gate;
      throw new Error("rolled back");
    });
    await insertedRow;
    const outside = db
      .select({ name: organizations.name })
      .from(organizations)
      .then((rows) => rows);
    await new Promise((resolve) => setTimeout(resolve, 20));
    finish();
    await expect(transaction).rejects.toThrow("rolled back");
    expect(await outside).toEqual([]);
  });

  it("begins a transaction immediate unless the caller asks for another behavior", async () => {
    const prepared = vi.spyOn(sqlite, "prepare");
    try {
      await db.transaction(async () => undefined);
      await db.transaction(async () => undefined, { behavior: "deferred" });
      const begins = prepared.mock.calls
        .map(([query]) => query)
        .filter((query) => /^\s*begin/i.test(query));
      expect(begins).toEqual(["begin immediate", "begin deferred"]);
    } finally {
      prepared.mockRestore();
    }
  });

  it("retries a write another connection blocks, letting that connection commit meanwhile", async () => {
    const path = join(scratch, "busy.db");
    const handle = createDb(path);
    const other = new DatabaseSync(path);
    try {
      await handle.db.run(sql`create table busy_probe (n integer)`);
      other.exec("begin immediate");
      other.exec("insert into busy_probe values (1)");
      let released = false;
      setTimeout(() => {
        other.exec("commit");
        released = true;
      }, 50);
      await handle.db.run(sql`insert into busy_probe values (2)`);
      expect(released).toBe(true);
      expect(await handle.db.values(sql`select n from busy_probe order by n`)).toEqual([[1], [2]]);
    } finally {
      other.close();
      handle.sqlite.close();
    }
  });

  it("waits for another process's lock while it switches a new file to WAL", async () => {
    const path = join(scratch, "opening.db");
    const holder = spawn(process.execPath, [
      "-e",
      [
        'const { DatabaseSync } = require("node:sqlite");',
        `const db = new DatabaseSync(${JSON.stringify(path)});`,
        'db.exec("create table held (n integer)");',
        'db.exec("begin exclusive");',
        'db.exec("insert into held values (1)");',
        'process.stdout.write("locked");',
        'setTimeout(() => { db.exec("commit"); db.close(); }, 300);',
      ].join("\n"),
    ]);
    try {
      await once(holder.stdout, "data");
      const opened = createDb(path);
      try {
        expect(await opened.db.values(sql`pragma journal_mode`)).toEqual([["wal"]]);
        expect(await opened.db.values(sql`select n from held`)).toEqual([[1]]);
      } finally {
        opened.sqlite.close();
      }
    } finally {
      holder.kill();
    }
  });
});
