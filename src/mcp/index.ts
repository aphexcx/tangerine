import { serve } from "@hono/node-server";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import type { Logger } from "../logger.js";
import type { Actor, OperationServices } from "../operations/types.js";
import { createMcpApp } from "./http.js";
import { createMcpHandler } from "./server.js";
import { runStdio } from "./stdio.js";

export type RunMcpOptions = {
  db: Db;
  config: Config;
  log: Logger;
  services: OperationServices;
  transport: "stdio" | "http";
  port: number;
  host: string;
  path: string;
  orgId: string;
};

export async function runMcpServer(options: RunMcpOptions): Promise<void> {
  if (options.transport === "stdio") {
    const actor: Actor = {
      surface: "mcp",
      orgId: options.orgId,
      keyId: null,
      scopes: ["read", "write", "admin"],
      propertyIds: null,
    };
    await runStdio(createMcpHandler(options), actor);
    return;
  }

  const app = createMcpApp(options);
  await new Promise<void>((resolve, reject) => {
    const server = serve(
      { fetch: app.fetch, port: options.port, hostname: options.host },
      (info) => {
        options.log.info({ address: info.address, port: info.port }, "mcp server listening");
      },
    );

    function cleanup(): void {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      server.off("error", fail);
    }

    function stop(): void {
      server.close(() => {
        cleanup();
        resolve();
      });
    }

    function fail(err: Error): void {
      cleanup();
      reject(err);
    }

    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    server.once("error", fail);
  });
}
