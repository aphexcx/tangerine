import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/http/errors.js";
import {
  cursorFromQuery,
  encodeCursor,
  page,
  pageQuery,
  parseCursor,
} from "../../src/http/pagination.js";

const ID = "4f8b1c6e-2d3a-4b5c-9e7f-0a1b2c3d4e5f";
const AT = new Date("2026-11-02T12:34:56.789Z");

describe("parseCursor", () => {
  it("returns null for absent, empty, or non-cursor input", () => {
    expect(parseCursor()).toBeNull();
    expect(parseCursor("")).toBeNull();
    expect(parseCursor("not-a-cursor")).toBeNull();
    expect(parseCursor(Buffer.from("no separator here").toString("base64url"))).toBeNull();
  });

  it("rejects a bad timestamp, a bad uuid, and a missing half", () => {
    const enc = (s: string) => Buffer.from(s).toString("base64url");
    expect(parseCursor(enc(`garbage|${ID}`))).toBeNull();
    expect(parseCursor(enc("2026-11-02T12:34:56.789Z|not-a-uuid"))).toBeNull();
    expect(parseCursor(enc(`|${ID}`))).toBeNull();
    expect(parseCursor(enc("2026-11-02T12:34:56.789Z|"))).toBeNull();
    expect(parseCursor(enc(`2026-11-02T12:34:56Z|${ID}`))).toBeNull();
  });

  it("round-trips through encodeCursor", () => {
    const cursor = encodeCursor({ createdAt: AT, id: ID });
    expect(cursor).not.toContain("+");
    expect(cursor).not.toContain("/");
    expect(cursor).not.toContain("=");
    expect(parseCursor(cursor)).toEqual({ createdAt: AT, id: ID });
  });
});

describe("cursorFromQuery", () => {
  it("is null when absent and a 400 ApiError when invalid", () => {
    expect(cursorFromQuery(undefined)).toBeNull();
    expect(() => cursorFromQuery("garbage")).toThrowError(ApiError);
    try {
      cursorFromQuery("garbage");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      if (err instanceof ApiError) {
        expect(err.status).toBe(400);
        expect(err.body()).toEqual({ error: { code: "bad_request", message: "invalid cursor" } });
      }
    }
  });

  it("returns the parsed cursor when valid", () => {
    expect(cursorFromQuery(encodeCursor({ createdAt: AT, id: ID }))).toEqual({
      createdAt: AT,
      id: ID,
    });
  });
});

describe("pageQuery", () => {
  it("defaults limit to 50 and caps it at 200", () => {
    expect(pageQuery.parse({})).toEqual({ limit: 50 });
    expect(pageQuery.parse({ limit: "200" })).toEqual({ limit: 200 });
    expect(pageQuery.safeParse({ limit: "201" }).success).toBe(false);
    expect(pageQuery.safeParse({ limit: "0" }).success).toBe(false);
    expect(pageQuery.safeParse({ limit: "1.5" }).success).toBe(false);
    expect(pageQuery.safeParse({ limit: "abc" }).success).toBe(false);
    expect(pageQuery.safeParse({ cursor: "" }).success).toBe(false);
  });

  it("passes the cursor through untouched", () => {
    expect(pageQuery.parse({ cursor: "abc" })).toEqual({ limit: 50, cursor: "abc" });
  });
});

describe("page", () => {
  const rows = [3, 2, 1].map((n) => ({
    id: `00000000-0000-0000-0000-00000000000${n}`,
    createdAt: new Date(AT.getTime() - n),
    n,
  }));

  it("has no next cursor when the fetch returned at most `limit` rows", () => {
    expect(page([], 2)).toEqual({ items: [], nextCursor: null });
    expect(page(rows.slice(0, 2), 2)).toEqual({ items: rows.slice(0, 2), nextCursor: null });
  });

  it("trims the extra row and points the cursor at the last returned row", () => {
    const result = page(rows, 2);
    expect(result.items).toEqual(rows.slice(0, 2));
    expect(result.nextCursor).not.toBeNull();
    expect(parseCursor(result.nextCursor ?? undefined)).toEqual({
      createdAt: rows[1]?.createdAt,
      id: rows[1]?.id,
    });
  });
});
