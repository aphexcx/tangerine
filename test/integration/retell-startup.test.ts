import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeEach, expect, it } from "vitest";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { db, sqlite } = testDb();
beforeEach(() => truncateAll(db));
afterAll(() => sqlite.close());

/** A port the kernel just handed out. Another worker can still take it before the child binds. */
async function reservePort(): Promise<number> {
  const reservation = createServer();
  await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  return port;
}

function boot(port: number, propertyId: string, extraEnv: Record<string, string> = {}) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(port),
      LOG_LEVEL: "info",
      LOG_PRETTY: "false",
      PUBLIC_BASE_URL: "https://test.example",
      TANGERINE_DB_PATH: TEST_DATABASE_PATH,
      ANTHROPIC_API_KEY: "fake-local-model-key",
      TWILIO_ACCOUNT_SID: "",
      TWILIO_AUTH_TOKEN: "",
      TELEPHONY_PROVIDER: "retell",
      RETELL_API_KEY: "fake-local-retell-key",
      RETELL_WEBSOCKET_SECRET: "local_socket_secret_012345678901234567890123",
      RETELL_BINDINGS: JSON.stringify([
        { agentId: "agent_local", phoneNumber: "+15550002000", propertyId },
      ]),
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    output += String(chunk);
  });
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  return { child, output: () => output, exited };
}

it("boots the real Retell-only composition root without Twilio credentials and shuts down cleanly", async () => {
  const { propertyId } = await seedOrg(db);
  for (let attempt = 1; ; attempt += 1) {
    const port = await reservePort();
    const app = boot(port, propertyId);
    try {
      const deadline = Date.now() + 20_000;
      while (!app.output().includes("http server listening")) {
        if (app.child.exitCode !== null) break;
        if (Date.now() > deadline) {
          throw new Error(`Startup did not listen within 20s: ${app.output()}`);
        }
        await sleep(50);
      }
      if (!app.output().includes("http server listening")) {
        if (attempt < 3 && app.output().includes("EADDRINUSE")) continue;
        throw new Error(`Startup exited: ${app.output()}`);
      }
      expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(200);
      expect(
        (await fetch(`http://127.0.0.1:${port}/twilio/voice`, { method: "POST" })).status,
      ).toBe(404);
      app.child.kill("SIGTERM");
      expect(await app.exited).toBe(0);
      expect(app.output()).toContain("shutdown complete");
      expect(statSync(`${TEST_DATABASE_PATH}-wal`, { throwIfNoEntry: false })?.size ?? 0).toBe(0);
      expect(app.output()).not.toContain("fake-local-retell-key");
      expect(app.output()).not.toContain("local_socket_secret_");
      return;
    } finally {
      if (app.child.exitCode === null) app.child.kill("SIGKILL");
      await app.exited;
    }
  }
});

it("logs a malformed telemetry endpoint as a configuration warning and keeps serving", async () => {
  const { propertyId } = await seedOrg(db);
  for (let attempt = 1; ; attempt += 1) {
    const port = await reservePort();
    const app = boot(port, propertyId, { OTEL_EXPORTER_OTLP_ENDPOINT: "not a url" });
    try {
      const deadline = Date.now() + 20_000;
      while (!app.output().includes("http server listening")) {
        if (app.child.exitCode !== null) break;
        if (Date.now() > deadline) {
          throw new Error(`Startup did not listen within 20s: ${app.output()}`);
        }
        await sleep(50);
      }
      if (!app.output().includes("http server listening")) {
        if (attempt < 3 && app.output().includes("EADDRINUSE")) continue;
        throw new Error(`Startup exited: ${app.output()}`);
      }
      const warning = app
        .output()
        .split("\n")
        .filter((line) => line.includes('"telemetry configuration"'));
      expect(warning).toHaveLength(1);
      expect(warning[0]).toContain("OTEL_EXPORTER_OTLP_ENDPOINT is not a URL; export stays off");
      expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(200);
      app.child.kill("SIGTERM");
      expect(await app.exited).toBe(0);
      return;
    } finally {
      if (app.child.exitCode === null) app.child.kill("SIGKILL");
      await app.exited;
    }
  }
});

it("mounts no SMS or web chat route while both text channels are disabled", async () => {
  const { propertyId } = await seedOrg(db);
  for (let attempt = 1; ; attempt += 1) {
    const port = await reservePort();
    const app = boot(port, propertyId, {
      SMS_ENABLED: "false",
      WEB_CHAT_ENABLED: "false",
      TELNYX_API_KEY: "fake-local-telnyx-key",
      TELNYX_PUBLIC_KEY: "fake-local-telnyx-public-key",
    });
    try {
      const deadline = Date.now() + 20_000;
      while (!app.output().includes("http server listening")) {
        if (app.child.exitCode !== null) break;
        if (Date.now() > deadline) {
          throw new Error(`Startup did not listen within 20s: ${app.output()}`);
        }
        await sleep(50);
      }
      if (!app.output().includes("http server listening")) {
        if (attempt < 3 && app.output().includes("EADDRINUSE")) continue;
        throw new Error(`Startup exited: ${app.output()}`);
      }
      const statuses = {
        sms: (
          await fetch(`http://127.0.0.1:${port}/sms/telnyx/webhook`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          })
        ).status,
        webChat: (await fetch(`http://127.0.0.1:${port}/widget/v1/config`)).status,
      };
      expect(statuses).toEqual({ sms: 404, webChat: 404 });
      app.child.kill("SIGTERM");
      expect(await app.exited).toBe(0);
      return;
    } finally {
      if (app.child.exitCode === null) app.child.kill("SIGKILL");
      await app.exited;
    }
  }
});
