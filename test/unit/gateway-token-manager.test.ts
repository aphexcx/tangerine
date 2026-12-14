import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../../src/logger.js";
import { RetellClient } from "../../src/retell/client.js";
import { GatewayTokenManager, type GatewayTokenState } from "../../src/retell/token-manager.js";

const tokenWrite = vi.hoisted(() => ({ hold: null as Promise<void> | null, opened: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      tokenWrite.opened += 1;
      if (tokenWrite.hold) await tokenWrite.hold;
      return actual.open(...args);
    },
  };
});

const REFRESH_URL = "https://control.example.test/api/gateway/token";
const NOW = new Date("2026-11-05T12:00:00.000Z");
const HOUR = 60 * 60_000;
const MINUTE = 60_000;

function recordingLogger() {
  const lines: Array<{ level: "info" | "warn" | "error"; message: string; detail: unknown }> = [];
  const record = (level: "info" | "warn" | "error") => (detail: unknown, message?: string) => {
    // pino calls `log.info(detail, message)` and `log.info(message)`; normalize both.
    lines.push({
      level,
      message: typeof detail === "string" ? detail : (message ?? ""),
      detail: typeof detail === "string" ? undefined : detail,
    });
  };
  const logger = {
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    child: () => logger,
  } as unknown as Logger;
  return { logger, lines };
}

function stateFor(token: string, from: Date, lifeMs = 24 * HOUR): GatewayTokenState {
  return {
    token,
    expiresAt: new Date(from.getTime() + lifeMs).toISOString(),
    refreshAt: new Date(from.getTime() + lifeMs / 2).toISOString(),
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sequencedFetch() {
  const calls: Array<{ url: string; authorization: string | null }> = [];
  const queue: Array<() => Promise<Response>> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const request = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
    const headers = new Headers(init?.headers);
    calls.push({ url: request, authorization: headers.get("authorization") });
    const next = queue.shift();
    if (!next) throw new Error("unexpected refresh request");
    return next();
  }) as typeof fetch;
  return {
    impl,
    calls,
    respond(body: unknown, status = 200) {
      queue.push(async () => jsonResponse(body, status));
    },
    fail(error = new Error("refresh endpoint unreachable")) {
      queue.push(async () => {
        throw error;
      });
    },
    respondWith(fn: () => Promise<Response>) {
      queue.push(fn);
    },
  };
}

let clock = NOW;
let workDir: string;
let managers: GatewayTokenManager[] = [];

beforeEach(async () => {
  vi.useFakeTimers();
  clock = NOW;
  workDir = await mkdtemp(join(tmpdir(), "gateway-token-"));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await stopManagersAndFinishTokenFileWrites();
  await rm(workDir, { recursive: true, force: true });
});

async function stopManagersAndFinishTokenFileWrites(): Promise<void> {
  for (const manager of managers) {
    manager.stop();
    await (manager as unknown as { inFlight: Promise<void> | null }).inFlight;
  }
  managers = [];
}

async function settle(check: () => boolean, steps = 20): Promise<void> {
  for (let i = 0; i < steps && !check(); i += 1) {
    await vi.advanceTimersByTimeAsync(0);
  }
}

function buildManager(
  options: Partial<ConstructorParameters<typeof GatewayTokenManager>[0]> = {},
): {
  manager: GatewayTokenManager;
  fetch: ReturnType<typeof sequencedFetch>;
  logger: ReturnType<typeof recordingLogger>;
  tokenFile: string;
} {
  const fetch = sequencedFetch();
  const { logger, lines } = recordingLogger();
  const tokenFile = join(workDir, "gateway-token.json");
  const manager = new GatewayTokenManager({
    token: "boot-token",
    refreshUrl: REFRESH_URL,
    tokenFile,
    fetch: fetch.impl,
    now: () => clock,
    logger,
    ...options,
  });
  managers.push(manager);
  return { manager, fetch, logger: { logger, lines }, tokenFile };
}

describe("GatewayTokenManager", () => {
  it("serves the boot token until the first refresh answers", async () => {
    const { manager, fetch } = buildManager();
    expect(manager.getToken()).toBe("boot-token");
    fetch.respond(stateFor("token-2", NOW));
    await manager.start();
    expect(manager.getToken()).toBe("token-2");
    expect(fetch.calls).toHaveLength(1);
    expect(fetch.calls[0]?.url).toBe(REFRESH_URL);
    expect(fetch.calls[0]?.authorization).toBe("Bearer boot-token");
    manager.stop();
  });

  it("refreshes at half-life, well before the token expires", async () => {
    const { manager, fetch } = buildManager();
    fetch.respond(stateFor("token-2", NOW));
    await manager.start();
    expect(fetch.calls).toHaveLength(1);

    fetch.respond(stateFor("token-3", new Date(NOW.getTime() + 12 * HOUR)));
    clock = new Date(NOW.getTime() + 12 * HOUR - 5 * MINUTE);
    await vi.advanceTimersByTimeAsync(12 * HOUR - 5 * MINUTE);
    expect(fetch.calls).toHaveLength(2);
    expect(fetch.calls[1]?.authorization).toBe("Bearer token-2");
    expect(manager.getToken()).toBe("token-3");
    manager.stop();
  });

  it("persists the refreshed token and reloads it after a restart", async () => {
    const first = buildManager();
    first.fetch.respond(stateFor("token-2", NOW));
    await first.manager.start();
    const raw = JSON.parse(await readFile(first.tokenFile, "utf8")) as GatewayTokenState;
    expect(raw.token).toBe("token-2");
    expect((await stat(first.tokenFile)).mode & 0o777).toBe(0o600);
    first.manager.stop();

    const second = buildManager();
    second.fetch.respond(stateFor("token-3", new Date(NOW.getTime() + 12 * HOUR)));
    await second.manager.start();
    expect(second.fetch.calls[0]?.authorization).toBe("Bearer token-2");
    expect(second.manager.getToken()).toBe("token-3");
    second.manager.stop();
  });

  it("keeps the current token and backs off when the refresh endpoint is down", async () => {
    const { manager, fetch } = buildManager();
    fetch.respond(stateFor("token-2", NOW));
    await manager.start();
    expect(manager.getToken()).toBe("token-2");

    clock = new Date(NOW.getTime() + 12 * HOUR - 5 * MINUTE);
    fetch.fail();
    await vi.advanceTimersByTimeAsync(12 * HOUR - 5 * MINUTE);
    await settle(() => fetch.calls.length === 2);
    expect(fetch.calls).toHaveLength(2);
    expect(manager.getToken()).toBe("token-2");

    fetch.fail();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetch.calls).toHaveLength(3);
    fetch.fail();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch.calls).toHaveLength(4);
    expect(manager.getToken()).toBe("token-2");
    manager.stop();
  });

  it("escalates its log as the token runs out while refreshes keep failing", async () => {
    const { manager, fetch, logger } = buildManager();
    fetch.respond(stateFor("token-2", NOW));
    await manager.start();
    expect(logger.lines.some((line) => line.level === "info")).toBe(true);

    clock = new Date(NOW.getTime() + 20 * HOUR);
    fetch.fail();
    await vi.advanceTimersByTimeAsync(12 * HOUR - 5 * MINUTE);
    expect(
      logger.lines.some((line) => line.level === "warn" && /approaching expiry/.test(line.message)),
    ).toBe(true);

    clock = new Date(NOW.getTime() + 22 * HOUR);
    fetch.fail();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(
      logger.lines.some((line) => line.level === "error" && /close to expiry/.test(line.message)),
    ).toBe(true);
    manager.stop();
  });

  it("falls back to the boot token once when a persisted token is refused", async () => {
    const first = buildManager();
    first.fetch.respond(stateFor("token-2", NOW));
    await first.manager.start();
    expect(JSON.parse(await readFile(first.tokenFile, "utf8")).token).toBe("token-2");
    first.manager.stop();

    const second = buildManager();
    second.fetch.respond({ error: "unauthorized" }, 401);
    second.fetch.respond(stateFor("token-3", NOW));
    await second.manager.start();
    expect(second.fetch.calls.map((call) => call.authorization)).toEqual([
      "Bearer token-2",
      "Bearer boot-token",
    ]);
    expect(second.manager.getToken()).toBe("token-3");
    second.manager.stop();
  });

  it("keeps the current token when the refresh response is unusable", async () => {
    const { manager, fetch } = buildManager();
    fetch.respond(stateFor("token-2", NOW));
    await manager.start();

    clock = new Date(NOW.getTime() + 12 * HOUR - 5 * MINUTE);
    fetch.respond({ token: "" });
    await vi.advanceTimersByTimeAsync(12 * HOUR - 5 * MINUTE);
    expect(manager.getToken()).toBe("token-2");
    manager.stop();
  });

  it("refreshes while the credential still works when little life is left", async () => {
    const { manager, fetch } = buildManager();
    fetch.respond({
      token: "short",
      expiresAt: new Date(NOW.getTime() + 20_000).toISOString(),
      refreshAt: new Date(NOW.getTime() + 10_000).toISOString(),
    });
    await manager.start();
    expect(manager.getToken()).toBe("short");

    fetch.respond(stateFor("token-3", NOW));
    await vi.advanceTimersByTimeAsync(9_000);
    expect(fetch.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetch.calls).toHaveLength(2);
    expect(manager.getToken()).toBe("token-3");
    manager.stop();
  });

  it("refreshes from the expiry when the refresh point leaves no time to act", async () => {
    const { manager, fetch } = buildManager();
    const expiresAt = new Date(NOW.getTime() + 2 * HOUR);
    fetch.respond({
      token: "flat",
      expiresAt: expiresAt.toISOString(),
      refreshAt: expiresAt.toISOString(),
    });
    await manager.start();
    expect(manager.getToken()).toBe("flat");

    fetch.respond(stateFor("next", clock));
    for (let step = 0; step < 12 && manager.getToken() !== "next"; step += 1) {
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
    }
    expect(manager.getToken()).toBe("next");
    manager.stop();
  });

  it("keeps the current token when the refresh answers with one that has expired", async () => {
    const { manager, fetch, logger } = buildManager();
    fetch.respond(stateFor("token-2", NOW));
    await manager.start();

    fetch.respond({
      token: "dead",
      expiresAt: new Date(NOW.getTime() - MINUTE).toISOString(),
      refreshAt: new Date(NOW.getTime() - 2 * MINUTE).toISOString(),
    });
    clock = new Date(NOW.getTime() + 12 * HOUR - 5 * MINUTE);
    await vi.advanceTimersByTimeAsync(12 * HOUR - 5 * MINUTE);
    expect(manager.getToken()).toBe("token-2");
    expect(logger.lines.some((line) => line.message.includes("already-expired"))).toBe(true);
    manager.stop();
  });

  it("keeps a refused persisted token when the boot-token retry cannot be sent", async () => {
    const { manager, fetch, tokenFile } = buildManager();
    await writeFile(tokenFile, JSON.stringify(stateFor("persisted", NOW)), { mode: 0o600 });
    fetch.respond({ error: "unauthorized" }, 403);
    fetch.fail();
    await manager.start();
    expect(manager.getToken()).toBe("persisted");
    manager.stop();
  });

  it("keeps retrying inside the token's remaining life instead of backing off past expiry", async () => {
    const { manager, fetch } = buildManager();
    fetch.respond({
      token: "short",
      expiresAt: new Date(NOW.getTime() + 2 * MINUTE).toISOString(),
      refreshAt: new Date(NOW.getTime() + MINUTE).toISOString(),
    });
    await manager.start();
    expect(manager.getToken()).toBe("short");

    for (let attempt = 0; attempt < 8; attempt += 1) fetch.fail();
    for (let step = 1; step <= 22; step += 1) {
      clock = new Date(NOW.getTime() + step * 5_000);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(fetch.calls).toHaveLength(5);
    manager.stop();
  });

  it("still escalates when the token's full life is unknowable", async () => {
    const { manager, fetch, logger } = buildManager();
    const expiresAt = new Date(NOW.getTime() + 20 * MINUTE);
    fetch.respond({
      token: "flat",
      expiresAt: expiresAt.toISOString(),
      refreshAt: expiresAt.toISOString(),
    });
    await manager.start();

    fetch.fail();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await settle(() => logger.lines.some((line) => line.message.includes("approaching expiry")));
    expect(logger.lines.some((line) => line.message.includes("approaching expiry"))).toBe(true);
    manager.stop();
  });

  it("removes its temporary file when the final rename fails", async () => {
    const { manager, fetch, tokenFile } = buildManager();
    await mkdir(tokenFile, { recursive: true });
    fetch.respond(stateFor("token-2", NOW));
    await manager.start();
    expect(manager.getToken()).toBe("token-2");
    expect(await readdir(workDir)).toEqual(["gateway-token.json"]);
    manager.stop();
  });

  it("holds a read-triggered refresh to the backoff a failure already set", async () => {
    const { manager, fetch } = buildManager();
    fetch.respond(stateFor("token-2", NOW));
    await manager.start();

    clock = new Date(NOW.getTime() + 12 * HOUR - 5 * MINUTE);
    fetch.fail();
    await vi.advanceTimersByTimeAsync(12 * HOUR - 5 * MINUTE);
    expect(fetch.calls).toHaveLength(2);

    await manager.refreshNow();
    await manager.refreshNow();
    expect(fetch.calls).toHaveLength(2);

    fetch.respond(stateFor("token-3", clock));
    clock = new Date(clock.getTime() + 2 * MINUTE);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(fetch.calls).toHaveLength(3);
    expect(manager.getToken()).toBe("token-3");
    manager.stop();
  });

  it("persists the token atomically and leaves no temporary file behind", async () => {
    const { manager, fetch, tokenFile } = buildManager();
    fetch.respond(stateFor("token-2", NOW));
    await manager.start();
    expect(JSON.parse(await readFile(tokenFile, "utf8")).token).toBe("token-2");
    expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
    expect(await readdir(workDir)).toEqual(["gateway-token.json"]);
    manager.stop();
  });

  it("stops refreshing once stopped, so a drain leaves no timer behind", async () => {
    const { manager, fetch } = buildManager();
    fetch.respond(stateFor("token-2", NOW));
    await manager.start();
    expect(fetch.calls).toHaveLength(1);
    manager.stop();
    clock = new Date(NOW.getTime() + 12 * HOUR - 5 * MINUTE);
    await vi.advanceTimersByTimeAsync(12 * HOUR);
    expect(fetch.calls).toHaveLength(1);
  });

  it("joins a refresh already in flight instead of sending a second request", async () => {
    const { manager, fetch } = buildManager();
    fetch.respond(stateFor("token-2", NOW));
    await Promise.all([manager.start(), manager.refreshNow(), manager.refreshNow()]);
    expect(fetch.calls).toHaveLength(1);
    expect(manager.getToken()).toBe("token-2");
    manager.stop();
  });

  it("keeps refreshing when the next refresh falls due while the token is still being written", async () => {
    const { manager, fetch } = buildManager();
    let release: () => void = () => undefined;
    tokenWrite.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    tokenWrite.opened = 0;
    try {
      fetch.respond(stateFor("token-2", NOW));
      const started = manager.start();
      await vi.waitFor(() => expect(tokenWrite.opened).toBe(1));
      await vi.advanceTimersByTimeAsync(12 * HOUR);
      release();
      await started;
      expect(fetch.calls).toHaveLength(1);

      fetch.respond(stateFor("token-3", NOW));
      await vi.advanceTimersByTimeAsync(12 * HOUR);
      expect(fetch.calls).toHaveLength(2);
      expect(manager.getToken()).toBe("token-3");
    } finally {
      tokenWrite.hold = null;
      release();
      manager.stop();
    }
  });
});

function telemetryFor(token: string, from: Date, lifeMs = 24 * HOUR) {
  return { ...stateFor(token, from, lifeMs), scope: "telemetry:write" };
}

function pairFor(token: string, telemetry: string, from: Date, lifeMs = 24 * HOUR) {
  return { ...stateFor(token, from, lifeMs), telemetry: telemetryFor(telemetry, from, lifeMs) };
}

async function persisted(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

describe("GatewayTokenManager telemetry tokens", () => {
  it("holds both tokens from one refresh and writes the pair to its file", async () => {
    const { manager, fetch, tokenFile } = buildManager();
    fetch.respond(pairFor("token-2", "telemetry-1", NOW));
    await manager.start();
    expect(manager.getToken()).toBe("token-2");
    expect(manager.getTelemetryToken()).toBe("telemetry-1");

    const written = await persisted(tokenFile);
    expect(written.token).toBe("token-2");
    expect((written.telemetry as GatewayTokenState).token).toBe("telemetry-1");
    expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
    manager.stop();
  });

  it("keeps the telemetry token when a later refresh carries none", async () => {
    const { manager, fetch, tokenFile } = buildManager();
    fetch.respond(pairFor("token-2", "telemetry-1", NOW));
    await manager.start();

    clock = new Date(NOW.getTime() + 12 * HOUR - 5 * MINUTE);
    fetch.respond(stateFor("token-3", clock));
    await vi.advanceTimersByTimeAsync(12 * HOUR - 5 * MINUTE);
    expect(manager.getToken()).toBe("token-3");
    expect(manager.getTelemetryToken()).toBe("telemetry-1");
    expect(((await persisted(tokenFile)).telemetry as GatewayTokenState).token).toBe("telemetry-1");
    manager.stop();
  });

  it("keeps the telemetry token when a response's is malformed", async () => {
    const { manager, fetch, logger } = buildManager();
    fetch.respond(pairFor("token-2", "telemetry-1", NOW));
    await manager.start();

    clock = new Date(NOW.getTime() + 12 * HOUR - 5 * MINUTE);
    fetch.respond({ ...stateFor("token-3", clock), telemetry: { token: "" } });
    await vi.advanceTimersByTimeAsync(12 * HOUR - 5 * MINUTE);
    expect(manager.getToken()).toBe("token-3");
    expect(manager.getTelemetryToken()).toBe("telemetry-1");
    expect(logger.lines.some((line) => /unexpected shape/.test(line.message))).toBe(true);
    manager.stop();
  });

  it("ignores a telemetry token that a response reports as already expired", async () => {
    const { manager, fetch, logger } = buildManager();
    fetch.respond({
      ...stateFor("token-2", NOW),
      telemetry: {
        token: "dead",
        expiresAt: new Date(NOW.getTime() - MINUTE).toISOString(),
        refreshAt: new Date(NOW.getTime() - 2 * MINUTE).toISOString(),
        scope: "telemetry:write",
      },
    });
    await manager.start();
    expect(manager.getToken()).toBe("token-2");
    expect(manager.getTelemetryToken()).toBeNull();
    expect(logger.lines.some((line) => /expired telemetry token/.test(line.message))).toBe(true);
    manager.stop();
  });

  it("says out loud that it has no telemetry token, and keeps refreshing without one", async () => {
    const { manager, fetch, logger } = buildManager();
    fetch.respond(stateFor("token-2", NOW));
    await manager.start();
    expect(manager.getToken()).toBe("token-2");
    expect(manager.getTelemetryToken()).toBeNull();
    expect(
      logger.lines.some((line) => line.level === "warn" && /no telemetry token/.test(line.message)),
    ).toBe(true);
    manager.stop();
  });

  it("loads both tokens from its file before the first refresh answers", async () => {
    const { manager, fetch, tokenFile } = buildManager();
    await writeFile(tokenFile, JSON.stringify(pairFor("persisted", "persisted-telemetry", NOW)), {
      mode: 0o600,
    });
    fetch.fail();
    await manager.start();
    expect(manager.getToken()).toBe("persisted");
    expect(manager.getTelemetryToken()).toBe("persisted-telemetry");
    manager.stop();
  });

  it("keeps the last telemetry token when the refresh is revoked, and never throws", async () => {
    const { manager, fetch } = buildManager();
    fetch.respond(pairFor("token-2", "telemetry-1", NOW));
    await manager.start();

    clock = new Date(NOW.getTime() + 12 * HOUR - 5 * MINUTE);
    fetch.respond({ error: "revoked" }, 401);
    fetch.respond({ error: "revoked" }, 401);
    await vi.advanceTimersByTimeAsync(12 * HOUR - 5 * MINUTE);
    await settle(() => fetch.calls.length === 3);
    expect(fetch.calls).toHaveLength(3);
    expect(manager.getToken()).toBe("token-2");
    expect(manager.getTelemetryToken()).toBe("telemetry-1");

    clock = new Date(clock.getTime() + 30_000);
    fetch.fail();
    await expect(manager.refreshNow()).resolves.toBeUndefined();
    expect(manager.getToken()).toBe("token-2");
    expect(manager.getTelemetryToken()).toBe("telemetry-1");
    manager.stop();
  });
});

describe("RetellClient token rotation", () => {
  const call = {
    call_id: "call_1",
    agent_id: "agent_1",
    call_type: "phone_call",
    direction: "inbound",
    from_number: "+15551234567",
    to_number: "+15550001000",
    call_status: "ongoing",
  };

  it("reads the newest token on every request", async () => {
    let token = "token-1";
    const seen: string[] = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("authorization") ?? "");
      return jsonResponse(call);
    }) as typeof fetch;
    const client = new RetellClient(() => token, fetchImpl, "https://gateway.test");
    await client.getCall("call_1");
    token = "token-2";
    await client.getCall("call_1");
    expect(seen).toEqual(["Bearer token-1", "Bearer token-2"]);
  });

  it("refreshes and retries once when the gateway refuses the token", async () => {
    let token = "stale-token";
    const seen: string[] = [];
    let refreshCalls = 0;
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("authorization") ?? "";
      seen.push(authorization);
      return authorization === "Bearer stale-token" ? jsonResponse({}, 401) : jsonResponse(call);
    }) as typeof fetch;
    const client = new RetellClient(() => token, fetchImpl, "https://gateway.test", {
      onUnauthorized: async () => {
        refreshCalls += 1;
        token = "fresh-token";
      },
    });
    await expect(client.getCall("call_1")).resolves.toMatchObject({ call_id: "call_1" });
    expect(refreshCalls).toBe(1);
    expect(seen).toEqual(["Bearer stale-token", "Bearer fresh-token"]);
  });

  it("refreshes once on a 403 as well as a 401", async () => {
    let token = "stale-token";
    let refreshCalls = 0;
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("authorization") ?? "";
      return authorization === "Bearer stale-token" ? jsonResponse({}, 403) : jsonResponse(call);
    }) as typeof fetch;
    const client = new RetellClient(() => token, fetchImpl, "https://gateway.test", {
      onUnauthorized: async () => {
        refreshCalls += 1;
        token = "fresh-token";
      },
    });
    await expect(client.getCall("call_1")).resolves.toMatchObject({ call_id: "call_1" });
    expect(refreshCalls).toBe(1);
  });

  it("does not retry a refusal when no refresh hook is configured", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return jsonResponse({}, 401);
    }) as typeof fetch;
    const client = new RetellClient("token", fetchImpl, "https://gateway.test");
    await expect(client.getCall("call_1")).rejects.toThrow("Retell call lookup failed");
    expect(calls).toBe(1);
  });

  it("gives up after one retry rather than looping on a refusal", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return jsonResponse({}, 401);
    }) as typeof fetch;
    const client = new RetellClient(() => "token", fetchImpl, "https://gateway.test", {
      onUnauthorized: async () => undefined,
    });
    await expect(client.getCall("call_1")).rejects.toThrow("Retell call lookup failed");
    expect(calls).toBe(2);
  });
});

describe("GatewayTokenManager boundaries", () => {
  it("treats a refresh without a telemetry token as valid and logs no shape warning", async () => {
    const { manager, fetch, logger } = buildManager();
    fetch.respond(stateFor("token-2", NOW));
    await manager.start();
    expect(manager.getTelemetryToken()).toBeNull();
    expect(logger.lines.some((line) => /unexpected shape/.test(line.message))).toBe(false);
    manager.stop();
  });

  it("persists nothing when the token file is empty", async () => {
    const { manager, fetch } = buildManager({ tokenFile: "" });
    const opened = tokenWrite.opened;
    fetch.respond(stateFor("token-2", NOW));
    await manager.start();
    expect(manager.getToken()).toBe("token-2");
    expect(tokenWrite.opened).toBe(opened);
    manager.stop();
  });
});
