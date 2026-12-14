import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import type { StorageDb } from "../db/client.js";
import type { Event } from "../db/schema.js";
import { listEvents } from "./store.js";

export const FOLLOW_POLL_MS = 1_000;
const FOLLOW_PAGE = 100;

type CursorFile = { seq: number };

export class CursorFileError extends Error {}

export function readCursorFile(path: string): number | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new CursorFileError(`cannot read --cursor-file ${path}: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CursorFileError(`--cursor-file ${path} is not JSON`);
  }
  const seq = (parsed as Partial<CursorFile> | null)?.seq;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) {
    throw new CursorFileError(`--cursor-file ${path} has no usable "seq"`);
  }
  return seq;
}

export function writeCursorFile(path: string, seq: number): void {
  const temp = `${path}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(temp, "w");
  try {
    writeSync(fd, `${JSON.stringify({ seq } satisfies CursorFile)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

export type FollowOptions = {
  db: StorageDb;
  orgId: string;
  after: number;
  limit?: number | undefined;
  cursorFile?: string | undefined;
  signal: AbortSignal;
  write: (event: Event) => void | Promise<void>;
  pollMs?: number | undefined;
};

export type FollowResult = {
  followed: number;
  cursor: number;
  interrupted: boolean;
};

export async function followEvents(options: FollowOptions): Promise<FollowResult> {
  const pollMs = options.pollMs ?? FOLLOW_POLL_MS;
  let cursor = options.after;
  let followed = 0;
  while (!options.signal.aborted) {
    const remaining =
      options.limit === undefined ? FOLLOW_PAGE : Math.min(FOLLOW_PAGE, options.limit - followed);
    if (remaining <= 0) break;
    const { items } = await listEvents(options.db, options.orgId, {
      after: cursor,
      limit: remaining,
    });
    if (items.length === 0) {
      await sleep(pollMs, options.signal);
      continue;
    }
    for (const event of items) {
      if (options.signal.aborted) break;
      await options.write(event);
      cursor = event.seq;
      followed += 1;
      if (options.cursorFile) writeCursorFile(options.cursorFile, cursor);
      if (options.limit !== undefined && followed >= options.limit) break;
    }
  }
  return { followed, cursor, interrupted: options.signal.aborted };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
