import { serve, type WebSocketServerLike } from "@hono/node-server";
import { multistream } from "pino";
import twilio from "twilio";
import { WebSocketServer } from "ws";
import { createModelProvider } from "./agent/providers.js";
import { ClaudeVoiceAgentFactory } from "./agent/voice-agent.js";
import { startCallReaper } from "./calls/reaper.js";
import { CallStore } from "./calls/store.js";
import { startTextCloser } from "./channels/closer.js";
import { createTextChannelAdapters } from "./channels/index.js";
import { loadConfig } from "./config.js";
import { createDb } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import {
  checkpointDeferringBusy,
  closeAfterFinalCheckpoint,
  startWalCheckpoint,
} from "./db/sqlite.js";
import type { Deps } from "./deps.js";
import { createApp } from "./http/app.js";
import { verifyLiveResident } from "./integrations/pms/live-identity.js";
import { createConnectorRegistry } from "./integrations/pms/registry.js";
import { startPmsSyncWorker } from "./integrations/pms/sync.js";
import { startLeadSummaryWorker } from "./leads/worker.js";
import { createLogger } from "./logger.js";
import { createMetrics } from "./metrics.js";
import { startNotificationWorker } from "./notifications/worker.js";
import { createGatewayTokenManager, type GatewayTokenManager } from "./retell/token-manager.js";
import { SHUTDOWN_TIMEOUT_MS, shutdownGracefully } from "./shutdown.js";
import { loadTelemetryConfig, startTelemetry } from "./telemetry/index.js";
import { telemetryOptions } from "./telemetry/options.js";
import { configureUsage } from "./telemetry/usage.js";
import { createTelephonyAdapters } from "./telephony/index.js";
import { ClaudeTriageRunner } from "./triage/runner.js";
import { startTriageWorker } from "./triage/worker.js";
import { buildInfo } from "./version.js";
import { publicOnlyFetch } from "./webhooks/url-policy.js";
import { startWebhookWorker } from "./webhooks/worker.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const telemetryConfig = loadTelemetryConfig();
  let gatewayTokens: GatewayTokenManager | null = null;
  const telemetry = startTelemetry(
    telemetryConfig,
    buildInfo(config),
    null,
    telemetryOptions(config, () => gatewayTokens?.getTelemetryToken() ?? null),
  );
  const log = createLogger(
    config.LOG_LEVEL,
    config.LOG_PRETTY,
    telemetry.logSink
      ? multistream([{ stream: process.stdout }, { stream: telemetry.logSink }])
      : undefined,
  );
  configureUsage({
    salt: telemetryConfig.salt,
    enabled: telemetry.enabled || telemetry.prometheus !== null,
    logger: log,
  });
  for (const warning of telemetry.warnings) log.warn({ warning }, "telemetry configuration");
  if (telemetry.enabled) log.info({ endpoint: "configured" }, "telemetry export enabled");
  gatewayTokens = createGatewayTokenManager({ config, log });
  if (gatewayTokens) void gatewayTokens.start();
  const { db, sqlite, checkpoint } = createDb(config.TANGERINE_DB_PATH);
  const checkpointMs = config.TANGERINE_CHECKPOINT_INTERVAL_SECONDS * 1000;
  const truncateWal = checkpointDeferringBusy(checkpoint, log);
  const stopCheckpoint = checkpointMs > 0 ? startWalCheckpoint(truncateWal, checkpointMs) : null;

  try {
    await runMigrations({ db, sqlite });
    log.info("migrations applied");
  } catch (err) {
    log.fatal({ err }, "migrations failed");
    sqlite.close();
    process.exit(1);
  }

  const metrics = createMetrics();
  const provider = createModelProvider(config);
  const pmsRegistry = createConnectorRegistry();
  const callStore = new CallStore(
    db,
    metrics,
    (input) =>
      verifyLiveResident(
        { db, registry: pmsRegistry, keyring: config.PMS_CREDENTIAL_KEYS, log },
        input,
      ),
    log,
  );
  const deps: Deps = {
    config,
    log,
    db,
    metrics,
    telemetry,
    twilio:
      config.TELEPHONY_PROVIDER === "retell"
        ? null
        : twilio(config.TWILIO_ACCOUNT_SID, config.TWILIO_AUTH_TOKEN),
    callStore,
    voiceAgentFactory: new ClaudeVoiceAgentFactory({
      provider,
      db,
      callStore,
      model: config.VOICE_MODEL,
      metrics,
    }),
    triage: new ClaudeTriageRunner({ provider, db, model: config.TRIAGE_MODEL, log }),
    pmsRegistry,
    liveCallSessions: () => adapters.reduce((total, adapter) => total + adapter.liveSessions(), 0),
  };

  const app = createApp(deps);
  const adapters = createTelephonyAdapters(deps, db, gatewayTokens);
  for (const adapter of adapters) adapter.mount(app);
  const textAdapters = createTextChannelAdapters(deps);
  for (const adapter of textAdapters) adapter.mount(app);

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1_048_576 });
  // ws types `options.noServer` as `boolean | undefined`; node-server's structural type omits the
  // explicit undefined. Under exactOptionalPropertyTypes that is the only difference.
  const websocketServer = wss as WebSocketServerLike;
  const server = serve(
    { fetch: app.fetch, port: config.PORT, websocket: { server: websocketServer } },
    (info) => {
      log.info(
        {
          port: info.port,
          env: config.NODE_ENV,
          publicBaseUrl: config.PUBLIC_BASE_URL,
          serviceState: config.SERVICE_STATE,
          retellBindings: config.RETELL_BINDINGS.length,
        },
        "http server listening",
      );
    },
  );
  const privateServer = config.MANAGED_PRIVATE_HOST
    ? serve(
        {
          fetch: createApp(deps, "managed-private").fetch,
          hostname: config.MANAGED_PRIVATE_HOST,
          port: config.MANAGED_PRIVATE_PORT,
        },
        (info) => {
          log.info({ port: info.port }, "managed private server listening");
        },
      )
    : undefined;

  if (config.TELEPHONY_PROVIDER !== "twilio" && config.RETELL_BINDINGS.length === 0) {
    log.warn("no Retell number is bound to this cell yet; calls cannot be routed to it");
  }

  const workers = new AbortController();
  const workerDone = Promise.all([
    startTriageWorker(deps, { pollMs: config.WORKER_POLL_MS, signal: workers.signal }),
    startLeadSummaryWorker(db, log, { pollMs: config.WORKER_POLL_MS, signal: workers.signal }),
    startNotificationWorker(deps, { pollMs: config.WORKER_POLL_MS, signal: workers.signal }),
    startWebhookWorker(deps, {
      pollMs: config.WORKER_POLL_MS,
      signal: workers.signal,
      fetchImpl: publicOnlyFetch(),
    }),
    startCallReaper(deps, { signal: workers.signal }),
    startPmsSyncWorker(
      { db, log, metrics, registry: pmsRegistry, keyring: config.PMS_CREDENTIAL_KEYS },
      { pollMs: config.WORKER_POLL_MS, signal: workers.signal },
    ),
    ...adapters.map((adapter) => adapter.run(workers.signal)),
    ...textAdapters.map((adapter) => adapter.run(workers.signal)),
    startTextCloser(deps, { pollMs: config.WORKER_POLL_MS, signal: workers.signal }),
  ]);

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, "shutdown started");
    const forceExit = setTimeout(() => {
      log.error({ timeoutMs: SHUTDOWN_TIMEOUT_MS }, "shutdown timed out, exiting");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    shutdownGracefully({
      workers,
      workerDone,
      server,
      ...(privateServer ? { privateServer } : {}),
      wss,
      drainRelay: () =>
        Promise.all([
          ...adapters.map((adapter) => adapter.drain()),
          ...textAdapters.map((adapter) => adapter.drain()),
        ]).then(() => undefined),
      flushTelemetry: () => telemetry.shutdown(),
      stopTokenRefresh: () => gatewayTokens?.stop(),
      // Closing the handle last: stop the timer, fold the WAL back into the file so the next
      // start does not replay it, then close. Under Litestream the interval is 0 and this is
      // skipped: truncating would prune frames it has not copied yet.
      sqlite: {
        close: closeAfterFinalCheckpoint({
          stopCheckpoint,
          finalCheckpoint: checkpointMs > 0 ? truncateWal : null,
          close: () => sqlite.close(),
        }),
      },
    })
      .then(() => {
        log.info("shutdown complete");
        process.exit(0);
      })
      .catch((err: unknown) => {
        log.error({ err }, "shutdown failed");
        process.exit(1);
      });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  process.on("unhandledRejection", (reason) => {
    log.fatal({ err: reason }, "unhandled rejection");
    process.exit(1);
  });
  process.on("uncaughtException", (err) => {
    log.fatal({ err }, "uncaught exception");
    process.exit(1);
  });
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
