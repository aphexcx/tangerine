import * as fs from "node:fs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorageDb } from "../../src/db/client.js";
import type { Event } from "../../src/db/schema.js";
import { followEvents, readCursorFile, writeCursorFile } from "../../src/events/follow.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    writeSync: vi.fn(actual.writeSync),
    fsyncSync: vi.fn(actual.fsyncSync),
    renameSync: vi.fn(actual.renameSync),
  };
});

const stored: Event[] = [];

vi.mock("../../src/events/store.js", () => ({
  listEvents: async (_db: StorageDb, _orgId: string, query: { after?: number; limit: number }) => ({
    items: stored.filter((event) => event.seq > (query.after ?? 0)).slice(0, query.limit),
    nextCursor: null,
  }),
}));

function event(seq: number): Event {
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    orgId: "org",
    seq,
    type: "call.completed",
    data: { seq },
    operationId: null,
    createdAt: new Date(0),
  } as Event;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tangerine-follow-unit-"));
  stored.splice(0, stored.length, event(1), event(2), event(3));
  vi.clearAllMocks();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const follow = (overrides: Partial<Parameters<typeof followEvents>[0]>) =>
  followEvents({
    db: {} as StorageDb,
    orgId: "org",
    after: 0,
    limit: 3,
    signal: new AbortController().signal,
    pollMs: 1,
    write: () => undefined,
    ...overrides,
  });

describe("the cursor file", () => {
  it("reads a cursor file that carries fields beyond seq", () => {
    const path = join(dir, "cursor.json");
    writeFileSync(
      path,
      '{"seq":4,"instance":"https://tangerine.example","types":["call.completed"]}',
    );
    expect(readCursorFile(path)).toBe(4);
  });

  it("keeps the previous cursor when a write fails part way", () => {
    const path = join(dir, "cursor.json");
    writeCursorFile(path, 7);
    vi.mocked(fs.writeSync).mockImplementationOnce((fd: number) => {
      fs.writeSync(fd, '{"se');
      throw new Error("disk full");
    });
    expect(() => writeCursorFile(path, 8)).toThrow("disk full");
    expect(readCursorFile(path)).toBe(7);
  });

  it("flushes the new cursor to disk before it replaces the old one", () => {
    const path = join(dir, "cursor.json");
    writeCursorFile(path, 9);
    const fsynced = vi.mocked(fs.fsyncSync).mock.invocationCallOrder;
    const renamed = vi.mocked(fs.renameSync).mock.invocationCallOrder;
    expect(fsynced).toHaveLength(1);
    expect(renamed).toHaveLength(1);
    expect(fsynced[0]).toBeLessThan(renamed[0] ?? 0);
    expect(readFileSync(path, "utf8").trim()).toBe('{"seq":9}');
  });

  it("writes the replacement beside the cursor file, so the rename stays on one filesystem", () => {
    const path = join(dir, "nested", "cursor.json");
    writeCursorFile(path, 10);
    const [from, to] = vi.mocked(fs.renameSync).mock.calls[0] ?? [];
    expect(to).toBe(path);
    expect(dirname(String(from))).toBe(dirname(path));
  });
});

describe("following", () => {
  it("writes no file at all when no cursor file is given", async () => {
    const result = await follow({});
    expect(result).toMatchObject({ followed: 3, cursor: 3 });
    expect(fs.openSync).not.toHaveBeenCalled();
    expect(fs.renameSync).not.toHaveBeenCalled();
  });

  it("advances the cursor file only after the consumer's write settles", async () => {
    const cursorFile = join(dir, "cursor.json");
    const seen: (number | null)[] = [];
    await follow({
      cursorFile,
      write: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        seen.push(readCursorFile(cursorFile));
      },
    });
    expect(seen).toEqual([null, 1, 2]);
    expect(readCursorFile(cursorFile)).toBe(3);
  });

  it("leaves the cursor on the last written event when a write fails", async () => {
    const cursorFile = join(dir, "cursor.json");
    await expect(
      follow({
        cursorFile,
        write: (next) => {
          if (next.seq === 2) throw new Error("stdout closed");
        },
      }),
    ).rejects.toThrow("stdout closed");
    expect(readCursorFile(cursorFile)).toBe(1);
  });
});
