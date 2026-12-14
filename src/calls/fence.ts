import { eq } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { callLeases } from "../db/schema.js";

export type Fence = { callId: string; token: number };

export class StaleLeaseError extends Error {
  constructor(
    readonly callId: string,
    readonly token: number,
  ) {
    super(`call ${callId} is no longer on lease generation ${token}`);
    this.name = "StaleLeaseError";
  }
}

export async function assertFence(tx: Tx, fence: Fence, onRejected?: () => void): Promise<void> {
  const [row] = await tx
    .select({ generation: callLeases.generation })
    .from(callLeases)
    .where(eq(callLeases.callId, fence.callId));
  if (!row || row.generation !== fence.token) {
    onRejected?.();
    throw new StaleLeaseError(fence.callId, fence.token);
  }
}
