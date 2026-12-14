import { randomUUID } from "node:crypto";
import { and, eq, lte, sql } from "drizzle-orm";
import type { Fence } from "../calls/fence.js";
import type { Db } from "../db/client.js";
import { callLeases } from "../db/schema.js";

export type CallLease = {
  fence: Fence;
  release(): Promise<void>;
  onLost(listener: () => void): void;
};
export interface CallLeases {
  acquire(callId: string): Promise<CallLease | null>;
}

const LEASE_TTL_MS = 30_000;
const HEARTBEAT_MS = 5_000;

export class SqliteCallLeases implements CallLeases {
  constructor(private readonly db: Db) {}

  async acquire(callId: string): Promise<CallLease | null> {
    const owner = randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + LEASE_TTL_MS);
    const [won] = await this.db
      .insert(callLeases)
      .values({ callId, owner, generation: 1, expiresAt, acquiredAt: now })
      .onConflictDoUpdate({
        target: callLeases.callId,
        set: {
          owner,
          expiresAt,
          acquiredAt: now,
          generation: sql`${callLeases.generation} + 1`,
        },
        setWhere: lte(callLeases.expiresAt, now),
      })
      .returning({ callId: callLeases.callId, generation: callLeases.generation });
    if (!won) return null;
    const fence: Fence = { callId, token: won.generation };

    let lost = false;
    let listener: (() => void) | undefined;
    let released = false;
    const lose = () => {
      if (lost) return;
      lost = true;
      listener?.();
    };

    const heartbeat = setInterval(() => {
      this.db
        .update(callLeases)
        .set({ expiresAt: new Date(Date.now() + LEASE_TTL_MS) })
        .where(and(eq(callLeases.callId, callId), eq(callLeases.owner, owner)))
        .returning({ callId: callLeases.callId })
        .then((rows) => {
          if (rows.length === 0) lose();
        })
        .catch(() => undefined);
    }, HEARTBEAT_MS);
    heartbeat.unref();

    return {
      fence,
      release: async () => {
        if (released) return;
        released = true;
        clearInterval(heartbeat);
        await this.db
          .update(callLeases)
          .set({ expiresAt: new Date(0) })
          .where(and(eq(callLeases.callId, callId), eq(callLeases.owner, owner)));
      },
      onLost: (fn) => {
        listener = fn;
        if (lost) fn();
      },
    };
  }
}
