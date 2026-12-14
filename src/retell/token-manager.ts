import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Config, refreshesGatewayTokens } from "../config.js";
import type { Logger } from "../logger.js";

const REFRESH_TIMEOUT_MS = 10_000;
const SKEW_MARGIN_MS = 5 * 60_000;
const MIN_REFRESH_DELAY_MS = 30_000;
const BACKOFF_BASE_MS = 30_000;
const MIN_RETRY_DELAY_MS = 1_000;
const BACKOFF_MAX_MS = 30 * 60_000;
const WARN_FRACTION = 0.25;
const ERROR_FRACTION = 0.1;
const WARN_WITHIN_MS = 30 * 60_000;
const ERROR_WITHIN_MS = 5 * 60_000;
/** Node's setTimeout saturates near 24.8 days; cap a long-lived token's next refresh below it. */
const MAX_REFRESH_DELAY_MS = 20 * 24 * 60 * 60_000;

export interface GatewayTokenState {
  token: string;
  expiresAt: string;
  refreshAt: string;
}

export interface GatewayTokenPair extends GatewayTokenState {
  telemetry: GatewayTokenState | null;
}

export interface GatewayTokenManagerOptions {
  token: string;
  refreshUrl: string;
  tokenFile?: string;
  fetch?: typeof fetch;
  now?: () => Date;
  logger?: Logger;
}

function timestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = new Date(value).getTime();
  return Number.isNaN(parsed) ? null : parsed;
}

type TokenResponse = GatewayTokenState & { telemetry?: unknown };

function isTokenState(value: unknown): value is TokenResponse {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.token !== "string" || record.token.length === 0) return false;
  const expiresAt = timestamp(record.expiresAt);
  const refreshAt = timestamp(record.refreshAt);
  return expiresAt !== null && refreshAt !== null;
}

function isExpired(state: GatewayTokenState, now: Date): boolean {
  return new Date(state.expiresAt).getTime() <= now.getTime();
}

function telemetryState(value: unknown, source: string, logger?: Logger): GatewayTokenState | null {
  if (value === undefined || value === null) return null;
  if (!isTokenState(value)) {
    logger?.warn({ source }, "the telemetry token has an unexpected shape; keeping the one held");
    return null;
  }
  return { token: value.token, expiresAt: value.expiresAt, refreshAt: value.refreshAt };
}

export class GatewayTokenManager {
  private readonly initialToken: string;
  private readonly refreshUrl: string;
  private readonly tokenFile: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly logger: Logger | undefined;
  private state: GatewayTokenPair | null = null;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private stopped = false;
  private attempts = 0;
  private triedInitial = false;
  private retryAfter = 0;

  constructor(options: GatewayTokenManagerOptions) {
    this.initialToken = options.token;
    this.refreshUrl = options.refreshUrl;
    this.tokenFile = options.tokenFile || undefined;
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger;
  }

  getToken(): string {
    return this.state?.token ?? this.initialToken;
  }

  getTelemetryToken(): string | null {
    return this.state?.telemetry?.token ?? null;
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    await this.loadPersisted();
    await this.refresh();
  }

  refreshNow(): Promise<void> {
    if (this.now().getTime() < this.retryAfter) return Promise.resolve();
    return this.refresh();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async loadPersisted(): Promise<void> {
    if (!this.tokenFile) return;
    try {
      const raw = await readFile(this.tokenFile, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (isTokenState(parsed)) {
        const telemetry = telemetryState(parsed.telemetry, "gateway token file", this.logger);
        this.state = {
          token: parsed.token,
          expiresAt: parsed.expiresAt,
          refreshAt: parsed.refreshAt,
          telemetry,
        };
        if (isExpired(parsed, this.now())) {
          this.logger?.warn(
            { expiresAt: parsed.expiresAt },
            "the persisted gateway token has expired; renewing from it",
          );
        }
        return;
      }
      this.logger?.warn(
        { tokenFile: this.tokenFile },
        "gateway token file has an unexpected shape",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logger?.warn({ err: error }, "gateway token file unreadable; using the boot token");
      }
    }
  }

  private refresh(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.inFlight ??= this.runRefresh().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async runRefresh(): Promise<void> {
    let current = this.getToken();
    let response: Response;
    try {
      response = await this.requestRefresh(current);
    } catch (error) {
      this.onFailure(error, "gateway token refresh request failed");
      return;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const refused = response.status === 401 || response.status === 403;
      if (refused && this.state && current !== this.initialToken && !this.triedInitial) {
        this.triedInitial = true;
        current = this.initialToken;
        try {
          response = await this.requestRefresh(current);
        } catch (error) {
          this.onFailure(error, "gateway token refresh request failed");
          return;
        }
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        this.onFailure(
          new Error(`gateway token refresh returned ${response.status}`),
          "gateway token refresh refused",
        );
        return;
      }
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      this.onFailure(error, "gateway token refresh returned an unreadable body");
      return;
    }
    if (!isTokenState(body)) {
      this.onFailure(
        new Error("gateway token refresh returned an invalid shape"),
        "gateway token refresh returned an invalid shape",
      );
      return;
    }
    if (isExpired(body, this.now())) {
      this.onFailure(
        new Error("gateway token refresh returned a token that has already expired"),
        "gateway token refresh returned an already-expired token",
      );
      return;
    }

    this.attempts = 0;
    this.triedInitial = false;
    this.retryAfter = 0;
    const telemetry = this.adoptTelemetry(body);
    this.state = {
      token: body.token,
      expiresAt: body.expiresAt,
      refreshAt: body.refreshAt,
      telemetry,
    };
    const remainingMs = new Date(body.expiresAt).getTime() - this.now().getTime();
    this.logger?.info(
      { expiresAt: body.expiresAt, remainingSeconds: Math.floor(remainingMs / 1_000) },
      "gateway token refreshed",
    );
    const delayMs = this.nextRefreshDelay(this.state);
    await this.persist(this.state);
    this.scheduleIn(delayMs);
  }

  private adoptTelemetry(body: TokenResponse): GatewayTokenState | null {
    const next = telemetryState(body.telemetry, "gateway token refresh", this.logger);
    if (next !== null && isExpired(next, this.now())) {
      this.logger?.warn(
        "the gateway token refresh returned an expired telemetry token; keeping the one held",
      );
      return this.state?.telemetry ?? null;
    }
    const held = next ?? this.state?.telemetry ?? null;
    if (held === null) {
      this.logger?.warn(
        "the gateway token refresh returned no telemetry token; OTLP exports go without an Authorization header until one arrives",
      );
    }
    return held;
  }

  private requestRefresh(current: string): Promise<Response> {
    return this.fetchImpl(this.refreshUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${current}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
  }

  private onFailure(error: unknown, message: string): void {
    if (this.stopped) return;
    this.attempts += 1;
    const life = this.tokenLifeMs();
    const remainingMs = this.state
      ? new Date(this.state.expiresAt).getTime() - this.now().getTime()
      : null;
    const closeWithin = life > 0 ? ERROR_FRACTION * life : ERROR_WITHIN_MS;
    const warnWithin = life > 0 ? WARN_FRACTION * life : WARN_WITHIN_MS;
    const closeToExpiry = remainingMs !== null && remainingMs < closeWithin;
    const nearExpiry = remainingMs !== null && remainingMs < warnWithin;
    const detail = {
      err: error,
      attempt: this.attempts,
      ...(remainingMs === null
        ? {}
        : { remainingSeconds: Math.max(0, Math.floor(remainingMs / 1_000)) }),
    };
    if (remainingMs === null) {
      this.logger?.error(detail, `${message}; the token's expiry is unknown`);
    } else if (closeToExpiry) {
      this.logger?.error(detail, `${message}; the token is close to expiry`);
    } else if (nearExpiry) {
      this.logger?.warn(detail, `${message}; the token is approaching expiry`);
    } else {
      this.logger?.warn(detail, message);
    }
    let delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(this.attempts - 1, 10));
    if (remainingMs !== null && remainingMs > 0) {
      delay = Math.min(delay, Math.max(MIN_RETRY_DELAY_MS, remainingMs / 2));
    }
    this.retryAfter = this.now().getTime() + delay;
    this.scheduleIn(delay);
  }

  private nextRefreshDelay(state: GatewayTokenState): number {
    const now = this.now().getTime();
    const refreshAt = new Date(state.refreshAt).getTime();
    const expiresAt = new Date(state.expiresAt).getTime();
    const remaining = expiresAt - now;
    let delay = refreshAt < expiresAt ? refreshAt - now - SKEW_MARGIN_MS : -1;
    if (delay < 0) {
      delay = remaining > 0 ? remaining / 4 : MIN_REFRESH_DELAY_MS;
      this.logger?.warn(
        {
          refreshAt: state.refreshAt,
          expiresAt: state.expiresAt,
          remainingSeconds: Math.max(0, Math.floor(remaining / 1_000)),
        },
        "gateway token refresh is already due; clock skew or a short token life",
      );
    }
    const floor =
      remaining > 0 ? Math.min(MIN_REFRESH_DELAY_MS, remaining / 2) : MIN_REFRESH_DELAY_MS;
    return Math.max(floor, Math.min(delay, MAX_REFRESH_DELAY_MS));
  }

  private scheduleIn(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh();
    }, delayMs);
    this.timer.unref?.();
  }

  private tokenLifeMs(): number {
    if (!this.state) return 0;
    const life =
      2 * (new Date(this.state.expiresAt).getTime() - new Date(this.state.refreshAt).getTime());
    return Math.max(life, 0);
  }

  private async persist(state: GatewayTokenPair): Promise<void> {
    if (!this.tokenFile) return;
    // A rename is atomic: a reader (another process, or the next boot) never sees a partial file.
    // Concurrent refreshes are safe too, because every token the gateway mints is valid and the
    // last write wins. The random suffix keeps two processes on the same volume from sharing a
    // temp name; the fsync gets the bytes down before the rename, so an unclean shutdown leaves
    // yesterday's token rather than an empty file.
    const temp = `${this.tokenFile}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await mkdir(dirname(this.tokenFile), { recursive: true });
      const handle = await open(temp, "w", 0o600);
      try {
        await handle.writeFile(JSON.stringify(state), "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, this.tokenFile);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      this.logger?.warn(
        { err: error },
        "gateway token file write failed; keeping the token in memory",
      );
    }
  }
}

export function createGatewayTokenManager(input: {
  config: Config;
  log: Logger;
}): GatewayTokenManager | null {
  const { config } = input;
  if (!refreshesGatewayTokens(config)) return null;
  const tokenFile =
    config.RETELL_GATEWAY_TOKEN_FILE ||
    join(dirname(config.TANGERINE_DB_PATH), "gateway-token.json");
  return new GatewayTokenManager({
    token: config.RETELL_GATEWAY_TOKEN,
    refreshUrl: config.RETELL_GATEWAY_TOKEN_REFRESH_URL,
    tokenFile,
    logger: input.log.child({ module: "gateway-token" }),
  });
}
