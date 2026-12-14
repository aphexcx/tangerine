import type { ServerType } from "@hono/node-server";
import type { WebSocketServer } from "ws";

export const SHUTDOWN_TIMEOUT_MS = 10_000;

export type ShutdownDeps = {
  workers: AbortController;
  workerDone: Promise<unknown>;
  server: ServerType;
  privateServer?: ServerType;
  wss: WebSocketServer;
  drainRelay: () => Promise<void>;
  flushTelemetry?: () => Promise<void>;
  stopTokenRefresh?: () => void;
  sqlite: { close(): void | Promise<void> };
};

export async function shutdownGracefully(deps: ShutdownDeps): Promise<void> {
  deps.workers.abort();
  const serverClosed = new Promise<void>((resolve) => {
    deps.server.close(() => resolve());
    deps.wss.close();
    for (const client of deps.wss.clients) client.terminate();
  });
  const privateServerClosed = deps.privateServer
    ? new Promise<void>((resolve) => deps.privateServer?.close(() => resolve()))
    : Promise.resolve();
  await Promise.all([deps.workerDone, serverClosed, privateServerClosed, deps.drainRelay()]);
  if (deps.flushTelemetry) {
    await Promise.race([
      deps.flushTelemetry(),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
  }
  deps.stopTokenRefresh?.();
  await deps.sqlite.close();
}
