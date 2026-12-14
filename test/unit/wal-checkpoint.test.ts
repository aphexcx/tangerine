import { describe, expect, it, vi } from "vitest";
import { checkpointDeferringBusy, closeAfterFinalCheckpoint } from "../../src/db/sqlite.js";

describe("checkpointDeferringBusy", () => {
  it("defers a busy checkpoint to the next interval without a warning", async () => {
    const warn = vi.fn();
    const truncate = checkpointDeferringBusy(
      () => Promise.reject(Object.assign(new Error("wal_checkpoint is busy"), { errcode: 5 })),
      { warn },
    );
    await expect(truncate()).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns about any other checkpoint failure, because the WAL keeps growing", async () => {
    const warn = vi.fn();
    const failure = Object.assign(new Error("disk I/O error"), { errcode: 10 });
    const truncate = checkpointDeferringBusy(() => Promise.reject(failure), { warn });
    await expect(truncate()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith({ err: failure }, "wal checkpoint failed");
  });
});

describe("closeAfterFinalCheckpoint", () => {
  it("stops the interval, lands a final checkpoint, then closes the handle", async () => {
    const order: string[] = [];
    await closeAfterFinalCheckpoint({
      stopCheckpoint: () => order.push("interval stopped"),
      finalCheckpoint: async () => {
        await Promise.resolve();
        order.push("final checkpoint");
      },
      close: () => order.push("handle closed"),
    })();
    expect(order).toEqual(["interval stopped", "final checkpoint", "handle closed"]);
  });

  it("closes without a checkpoint when checkpointing is off", async () => {
    const order: string[] = [];
    await closeAfterFinalCheckpoint({
      stopCheckpoint: null,
      finalCheckpoint: null,
      close: () => order.push("handle closed"),
    })();
    expect(order).toEqual(["handle closed"]);
  });
});
