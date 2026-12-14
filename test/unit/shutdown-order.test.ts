import { afterEach, describe, expect, it, vi } from "vitest";
import { shutdownGracefully } from "../../src/shutdown.js";

function harness() {
  const order: string[] = [];
  const workers = new AbortController();
  const workerDone = new Promise<void>((resolve) => {
    workers.signal.addEventListener(
      "abort",
      () => {
        order.push("workers stopped");
        resolve();
      },
      { once: true },
    );
  });
  const server = {
    close(done: () => void) {
      order.push("server closed");
      done();
    },
  };
  const wss = {
    clients: new Set([{ terminate: () => order.push("socket terminated") }]),
    close: () => order.push("socket server closed"),
  };
  const deps = {
    workers,
    workerDone,
    server: server as never,
    wss: wss as never,
    drainRelay: async () => {
      order.push("relay drained");
    },
    sqlite: { close: () => void order.push("database closed") },
  };
  return { order, deps };
}

describe("shutdownGracefully", () => {
  it("stops the gateway token refresh after the drain and the telemetry flush, before the database closes", async () => {
    const { order, deps } = harness();
    await shutdownGracefully({
      ...deps,
      flushTelemetry: async () => {
        order.push("telemetry flushed");
      },
      stopTokenRefresh: () => order.push("token refresh stopped"),
    });
    expect(order.slice(-3)).toEqual([
      "telemetry flushed",
      "token refresh stopped",
      "database closed",
    ]);
    expect(order.indexOf("relay drained")).toBeLessThan(order.indexOf("token refresh stopped"));
  });

  it("stops taking work and lets the workers stop before it closes the database", async () => {
    const { order, deps } = harness();
    const outcome = await Promise.race([
      shutdownGracefully(deps).then(() => "finished"),
      new Promise<string>((resolve) => setTimeout(() => resolve("stalled"), 1_000)),
    ]);
    expect(outcome).toBe("finished");
    expect(order.at(-1)).toBe("database closed");
    expect(order.slice(0, -1).sort()).toEqual(
      [
        "relay drained",
        "server closed",
        "socket server closed",
        "socket terminated",
        "workers stopped",
      ].sort(),
    );
  });

  it("waits for a slow call drain to finish before it closes the database", async () => {
    const { order, deps } = harness();
    await shutdownGracefully({
      ...deps,
      drainRelay: () =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            order.push("call transcripts flushed");
            resolve();
          }, 20),
        ),
    });
    expect(order.slice(-2)).toEqual(["call transcripts flushed", "database closed"]);
  });

  it("closes the database after the in-flight writes and the telemetry flush have landed", async () => {
    const { order, deps } = harness();
    const workerDone = deps.workerDone.then(
      () =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            order.push("in-flight write committed");
            resolve();
          }, 20),
        ),
    );
    await shutdownGracefully({
      ...deps,
      workerDone,
      flushTelemetry: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push("telemetry flushed");
      },
    });
    expect(order.at(-1)).toBe("database closed");
    expect(order).toContain("in-flight write committed");
    expect(order).toContain("telemetry flushed");
  });

  describe("with a telemetry flush that never settles", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("gives up on the flush after its deadline and still closes the database", async () => {
      vi.useFakeTimers();
      const { order, deps } = harness();
      let finished = false;
      void shutdownGracefully({ ...deps, flushTelemetry: () => new Promise<void>(() => {}) }).then(
        () => {
          finished = true;
        },
      );
      await vi.advanceTimersByTimeAsync(2_000);
      expect(finished).toBe(true);
      expect(order.at(-1)).toBe("database closed");
    });
  });
});
