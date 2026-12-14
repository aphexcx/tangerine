import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { upgradeWebSocket } from "@hono/node-server";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { and, eq, isNull, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { Tx } from "../../db/client.js";
import { auditLog, calls, widgetKeys } from "../../db/schema.js";
import type { Deps } from "../../deps.js";
import type { Env } from "../../http/app.js";
import { apiKeyAuth } from "../../http/auth.js";
import { configuredSession } from "../../lines/config.js";
import { isSuspended, SUSPENDED_TEXT_MESSAGE } from "../../service-state.js";
import { verifiedLookupAt } from "../context.js";
import { cutDbHistory, parseHistoryBoundary } from "../history-boundary.js";
import { ConversationHub } from "../hub.js";
import { TextConversationService } from "../service.js";
import { closeTextConversation } from "../store.js";
import { profileFor } from "../types.js";
import type { WidgetBranding } from "./keys.js";
import { RateLimiter } from "./rate-limit.js";
import {
  createWidgetKey,
  createWidgetSession,
  findWidgetKey,
  findWidgetSession,
  listWidgetKeys,
  revokeWidgetKey,
  touchWidgetSession,
  updateWidgetKey,
  widgetSessionAuthorization,
} from "./store.js";
import { WIDGET_SCRIPT } from "./widget.js";

const SESSION_TTL_MS = 8 * 60 * 60_000;
const KEY_HEADER = "x-tangerine-key";

const originSchema = z
  .string()
  .url()
  .transform((value) => new URL(value).origin)
  .refine(
    (value) => value.startsWith("https://") || value.startsWith("http://localhost"),
    "must be https or localhost",
  );

const brandingSchema = z
  .object({
    title: z.string().trim().min(1).max(80).optional(),
    welcomeMessage: z.string().trim().max(500).optional(),
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
    accentColor: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
    logoUrl: z.string().url().startsWith("https://").optional(),
    position: z.enum(["bottom-right", "bottom-left"]).optional(),
    launcherText: z.string().trim().max(40).optional(),
    fontSize: z.enum(["default", "large"]).optional(),
    darkMode: z.enum(["auto", "light", "dark"]).optional(),
    storage: z.enum(["memory", "session"]).optional(),
    legalLinks: z
      .object({
        privacy: z.string().url().startsWith("https://").optional(),
        terms: z.string().url().startsWith("https://").optional(),
      })
      .optional(),
  })
  .strict();

const createKeyBody = z.object({
  propertyId: z.uuid(),
  allowedOrigins: z.array(originSchema).min(1).max(20),
  branding: brandingSchema.default({}),
});
const updateKeyBody = z
  .object({
    allowedOrigins: z.array(originSchema).min(1).max(20).optional(),
    branding: brandingSchema.optional(),
    active: z.boolean().optional(),
  })
  .strict();
const messageBody = z.object({ text: z.string().trim().min(1).max(2000) });

function error(
  c: {
    json: (body: unknown, status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 503) => Response;
    header: (name: string, value: string) => void;
  },
  code: string,
  message: string,
  status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 503,
) {
  if (status === 429) c.header("Retry-After", "60");
  return c.json({ error: { code, message } }, status);
}

function ipv4ToInt(ip: string): number | null {
  if (isIP(ip) !== 4) return null;
  let value = 0;
  for (const part of ip.split(".")) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

function normalizeIp(ip: string): string {
  if (ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4) return ip.slice(7);
  return ip;
}

function ipv6ToBigInt(ip: string): bigint | null {
  if (isIP(ip) !== 6) return null;
  const [head = "", tail] = ip.split("::");
  const headParts = head ? head.split(":") : [];
  const tailParts = tail ? tail.split(":") : [];
  const missing = 8 - headParts.length - tailParts.length;
  if (missing < 0) return null;
  const parts = [...headParts, ...Array<string>(missing).fill("0"), ...tailParts];
  let value = 0n;
  for (const part of parts) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
    const group = Number.parseInt(part, 16);
    value = (value << 16n) | BigInt(group);
  }
  return value;
}

export function isTrustedProxy(rawIp: string, cidrs: string[]): boolean {
  const ip = normalizeIp(rawIp);
  for (const cidr of cidrs) {
    if (cidr === ip) return true;
    const [rawBase, bitsText] = cidr.split("/");
    const base = rawBase ? normalizeIp(rawBase) : undefined;
    if (!base || bitsText === undefined) continue;
    const bits = Number(bitsText);
    if (!Number.isInteger(bits) || bits < 0) continue;
    const address = ipv4ToInt(ip);
    const network = ipv4ToInt(base);
    if (address !== null && network !== null && bits <= 32) {
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      if ((address & mask) === (network & mask)) return true;
      continue;
    }
    const address6 = ipv6ToBigInt(ip);
    const network6 = ipv6ToBigInt(base);
    if (address6 !== null && network6 !== null && bits <= 128) {
      const mask = bits === 0 ? 0n : ((1n << 128n) - 1n) ^ ((1n << BigInt(128 - bits)) - 1n);
      if ((address6 & mask) === (network6 & mask)) return true;
    }
  }
  return false;
}

function clientIp(
  c: { req: { header: (name: string) => string | undefined }; env?: unknown },
  trustedCidrs: string,
): string {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  const peer = normalizeIp(env?.incoming?.socket?.remoteAddress ?? "unknown");
  const trusted = trustedCidrs
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (trusted.length === 0 || !isTrustedProxy(peer, trusted)) return peer;
  const forwarded = (c.req.header("x-forwarded-for") ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  for (let i = forwarded.length - 1; i >= 0; i -= 1) {
    const hop = forwarded[i];
    if (hop && !isTrustedProxy(hop, trusted)) return hop;
  }
  return peer;
}

function bearer(c: { req: { header: (name: string) => string | undefined } }): string | null {
  const value = c.req.header("authorization") ?? "";
  return value.startsWith("Bearer ") ? value.slice(7).trim() : null;
}

function requestOrigin(headers: Headers): string | undefined {
  const origin = headers.get("origin");
  if (origin) return origin;
  const referer = headers.get("referer");
  if (!referer) return undefined;
  try {
    return new URL(referer).origin;
  } catch {
    return undefined;
  }
}

type Authenticated = NonNullable<Awaited<ReturnType<typeof findWidgetSession>>>;

export function createWebChatAdapter(deps: Deps): {
  mount(app: OpenAPIHono<Env>): void;
  service: TextConversationService;
  hub: ConversationHub;
} {
  const log = deps.log.child({ module: "web-chat" });
  const hub = new ConversationHub();
  const service = new TextConversationService({
    db: deps.db,
    log,
    callStore: deps.callStore,
    voiceAgentFactory: deps.voiceAgentFactory,
    hub,
  });
  const limiter = new RateLimiter();

  async function keyFor(c: { req: { header: (name: string) => string | undefined } }) {
    const plaintext = c.req.header(KEY_HEADER)?.trim();
    if (!plaintext) return null;
    const key = await findWidgetKey(deps.db, plaintext);
    return key?.active && !key.revokedAt ? key : null;
  }

  function allowedOrigin(key: { allowedOrigins: string[] }, origin: string | undefined): boolean {
    return Boolean(origin?.length && key.allowedOrigins.includes(origin));
  }

  async function sessionFor(c: {
    req: { header: (name: string) => string | undefined; raw: { headers: Headers } };
  }): Promise<Authenticated | null> {
    const token = bearer(c);
    if (!token) return null;
    const session = await findWidgetSession(deps.db, token);
    if (!session) return null;
    try {
      await deps.callStore.assertSessionReady(session.call);
      if (configuredSession(session.call.sessionConfigSnapshot, session.call.propertyId)) {
        throw new Error("Configured lines are not available");
      }
    } catch (err) {
      log.error(
        {
          callId: session.call.id,
          channel: "web_chat",
          reason:
            err instanceof Error && err.message === "Session initialization incomplete"
              ? "initialization_incomplete"
              : "invalid_or_unavailable",
        },
        "session configuration unavailable",
      );
      throw err;
    }
    if (session.revokedAt || session.expiresAt.getTime() <= Date.now()) return null;
    if (!session.key.active || session.key.revokedAt) return null;
    if (session.call.status !== "in_progress" || session.call.channel === "voice") return null;
    const profile = profileFor(session.call.channel);
    if (
      profile.session.maxDurationMs > 0 &&
      Date.now() - session.call.startedAt.getTime() > profile.session.maxDurationMs
    ) {
      await service.stop(session.call.id);
      await closeTextConversation(deps.db, session.call.id);
      return null;
    }
    const origin = requestOrigin(c.req.raw.headers);
    if (!origin || origin !== session.origin) return null;
    return session;
  }

  async function bindSessionEpoch(session: Authenticated): Promise<string | null> {
    let epoch = session.call.identityEpoch;
    if (epoch === null) {
      epoch = randomUUID();
      const [updated] = await deps.db
        .update(calls)
        .set({ identityEpoch: epoch })
        .where(and(eq(calls.id, session.call.id), isNull(calls.identityEpoch)))
        .returning({ id: calls.id });
      if (!updated) return null;
    }
    if (!epoch) return null;
    try {
      await deps.callStore.runWithIdentityEpoch(
        session.call.id,
        epoch,
        () => undefined,
        session.call.sessionConfigSnapshot,
      );
      return epoch;
    } catch {
      return null;
    }
  }

  async function transcript(callId: string) {
    const call = await deps.callStore.findById(callId);
    if (!call) return [];
    await deps.callStore.assertSessionReady(call);
    const boundary = parseHistoryBoundary(call.historyBoundary);
    if (boundary.kind === "fresh") {
      if (call.lookupEvidence !== null) return [];
    } else if (boundary.kind === "db") {
      const resident = call.residentId ? { id: call.residentId } : null;
      const unit = call.unitId ? { id: call.unitId } : null;
      const verifiedAt = verifiedLookupAt(call.lookupEvidence, resident, unit);
      if (
        !resident ||
        !unit ||
        !verifiedAt ||
        !(await deps.callStore.authorizeIdentity(
          call.orgId,
          resident.id,
          unit.id,
          verifiedAt,
          call.pmsIdentityStamp,
          callId,
          call.lookupEvidence ?? undefined,
          call.historyBoundary ?? undefined,
        ))
      )
        return [];
    } else return [];
    const turns = await deps.callStore.listTurns(callId);
    return cutDbHistory(boundary, turns)
      .filter((turn) => turn.role === "caller" || turn.role === "agent")
      .map((turn) => ({
        id: turn.id,
        role: turn.role,
        content: turn.content,
        interrupted: turn.interrupted,
        createdAt: turn.createdAt.toISOString(),
      }));
  }

  function createAppRoutes(): Hono<Env> {
    const app = new Hono<Env>();

    app.use("*", async (c, next) => {
      const ip = clientIp(c, deps.config.TRUSTED_PROXY_CIDRS);
      if (!limiter.take(`ip:${ip}:requests`, 60, 60_000))
        return error(c, "rate_limited", "too many requests from this address", 429);
      const origin = requestOrigin(c.req.raw.headers);
      if (origin) {
        const key = await keyFor(c);
        if (key && !limiter.take(`key:${key.id}:requests`, 600, 60_000))
          return error(c, "rate_limited", "too many requests for this key", 429);
        const allowed =
          key !== null
            ? allowedOrigin(key, origin)
            : Boolean(
                await deps.db.query.widgetKeys.findFirst({
                  where: and(
                    eq(widgetKeys.active, true),
                    isNull(widgetKeys.revokedAt),
                    sql`exists (select 1 from json_each(${widgetKeys.allowedOrigins}) where json_each.value = ${origin})`,
                  ),
                }),
              );
        if (allowed) {
          c.header("Access-Control-Allow-Origin", origin);
          c.header("Vary", "Origin");
          c.header(
            "Access-Control-Allow-Headers",
            "authorization, content-type, last-event-id, x-tangerine-key",
          );
          c.header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
          c.header("Access-Control-Max-Age", "600");
        }
      }
      if (c.req.method === "OPTIONS") return c.body(null, 204);
      await next();
    });

    app.get("/v1/widget.js", (c) => {
      c.header("content-type", "application/javascript; charset=utf-8");
      c.header("cache-control", "public, max-age=300, must-revalidate");
      return c.body(WIDGET_SCRIPT);
    });

    app.get("/v1/config", async (c) => {
      const key = await keyFor(c);
      if (!key) return error(c, "unauthorized", "unknown widget key", 401);
      const origin = requestOrigin(c.req.raw.headers);
      if (!allowedOrigin(key, origin))
        return error(c, "forbidden_origin", "origin is not allowed", 403);
      const property = await deps.db.query.properties.findFirst({
        where: (table, { and, eq }) =>
          and(eq(table.id, key.propertyId), eq(table.orgId, key.orgId)),
      });
      return c.json({
        propertyName: property?.name ?? "Maintenance",
        branding: key.branding,
      });
    });

    app.post("/v1/sessions", async (c) => {
      const key = await keyFor(c);
      if (!key) return error(c, "unauthorized", "unknown widget key", 401);
      const origin = requestOrigin(c.req.raw.headers);
      if (!allowedOrigin(key, origin))
        return error(c, "forbidden_origin", "origin is not allowed", 403);
      const ip = clientIp(c, deps.config.TRUSTED_PROXY_CIDRS);
      if (!limiter.take(`ip:${ip}:sessions`, 20, 60 * 60_000))
        return error(c, "rate_limited", "too many sessions from this address", 429);
      if (!limiter.take(`key:${key.id}:sessions`, 1_000, 24 * 60 * 60_000))
        return error(c, "rate_limited", "too many sessions for this key", 429);
      if (isSuspended(deps.config))
        return error(c, "service_suspended", SUSPENDED_TEXT_MESSAGE, 503);

      const property = await deps.db.query.properties.findFirst({
        where: (table, { and, eq }) =>
          and(eq(table.id, key.propertyId), eq(table.orgId, key.orgId)),
      });
      if (!property) return error(c, "not_found", "property not found", 404);
      const call = await deps.callStore.createTextCall({
        orgId: key.orgId,
        propertyId: key.propertyId,
        provider: "web",
        providerCallId: randomUUID(),
        channel: "web_chat",
        fromNumber: null,
        toNumber: null,
        recognition: { tier: "anonymous", reason: "not_recognized" },
      });
      if (!call.identityEpoch) return error(c, "unavailable", "session unavailable", 503);
      try {
        await deps.callStore.runWithIdentityEpoch(
          call.id,
          call.identityEpoch,
          () => undefined,
          call.sessionConfigSnapshot,
        );
      } catch {
        return error(c, "unavailable", "session unavailable", 503);
      }
      const session = await createWidgetSession(deps.db, {
        callId: call.id,
        keyId: key.id,
        origin: origin ?? "",
        ttlMs: SESSION_TTL_MS,
      });
      log.info({ callId: call.id, keyId: key.id }, "widget session created");
      try {
        return await deps.callStore.runWithIdentityEpoch(call.id, call.identityEpoch, () =>
          c.json({
            sessionId: call.id,
            token: session.token,
            expiresAt: session.row.expiresAt.toISOString(),
          }),
        );
      } catch {
        return error(c, "unavailable", "session unavailable", 503);
      }
    });

    app.get("/v1/sessions/:id/transcript", async (c) => {
      const session = await sessionFor(c);
      if (!session || session.call.id !== c.req.param("id"))
        return error(c, "unauthorized", "invalid session", 401);
      const epoch = await bindSessionEpoch(session);
      if (!epoch) return error(c, "unauthorized", "invalid session", 401);
      await touchWidgetSession(deps.db, session.id);
      const turns = await transcript(session.call.id);
      try {
        return await deps.callStore.runWithIdentityEpoch(session.call.id, epoch, () =>
          c.json({ turns, status: session.call.status }),
        );
      } catch {
        return error(c, "unauthorized", "invalid session", 401);
      }
    });

    app.post("/v1/sessions/:id/messages", async (c) => {
      const session = await sessionFor(c);
      if (!session || session.call.id !== c.req.param("id"))
        return error(c, "unauthorized", "unknown session", 401);
      const epoch = await bindSessionEpoch(session);
      if (!epoch) return error(c, "conflict", "conversation is unavailable", 409);
      if (!limiter.take(`session:${session.callId}:messages`, 20, 60_000))
        return error(c, "rate_limited", "too many messages", 429);
      if (!limiter.take(`session:${session.callId}:daily`, 200, 24 * 60 * 60_000))
        return error(c, "rate_limited", "daily message limit reached", 429);
      if (!limiter.take(`property:${session.call.propertyId}:messages`, 1_000, 24 * 60 * 60_000))
        return error(c, "rate_limited", "daily property message limit reached", 429);
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return error(c, "validation_error", "invalid JSON", 422);
      }
      const parsed = messageBody.safeParse(body);
      if (!parsed.success) return error(c, "validation_error", "invalid message", 422);
      await touchWidgetSession(deps.db, session.id);
      try {
        await service.enqueue(session.call.id, parsed.data.text, epoch);
      } catch {
        return error(c, "conflict", "conversation is closed", 409);
      }
      return c.json({ accepted: true }, 202);
    });

    app.get("/v1/sessions/:id/events", async (c) => {
      const session = await sessionFor(c);
      if (!session || session.call.id !== c.req.param("id"))
        return error(c, "unauthorized", "unknown session", 401);
      const callId = session.call.id;
      const epoch = await bindSessionEpoch(session);
      if (!epoch) return error(c, "unauthorized", "unknown session", 401);
      const turns = await transcript(callId);
      return streamSSE(c, async (stream) => {
        const subscriberContext = new AsyncResource("widget-sse-subscriber");
        let unsubscribe: (() => void) | undefined;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        let finish: () => void = () => undefined;
        const done = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const close = () => {
          unsubscribe?.();
          unsubscribe = undefined;
          if (heartbeat) clearInterval(heartbeat);
          heartbeat = undefined;
          subscriberContext.emitDestroy();
          finish();
        };
        stream.onAbort(close);
        let outbound = Promise.resolve();
        const send = (data: string) => {
          outbound = outbound
            .then(async () => {
              await deps.callStore.runWithIdentityEpoch(callId, epoch, () => {
                void stream.write(data);
              });
            })
            .catch(close);
        };
        const last = hub.lastEventId(callId);
        send(
          `event: ready\ndata: ${JSON.stringify({ type: "ready", lastEventId: last, turns })}\n\n`,
        );
        unsubscribe = hub.subscribe(callId, last, (item) => {
          subscriberContext.runInAsyncScope(() => {
            send(
              `event: ${item.event.type}\nid: ${item.id}\ndata: ${JSON.stringify(item.event)}\n\n`,
            );
          });
        });
        heartbeat = setInterval(() => {
          void deps.callStore.runWithIdentityEpoch(callId, epoch, () => undefined).catch(close);
        }, 25_000);
        await done;
      });
    });

    app.post("/v1/sessions/:id/close", async (c) => {
      const session = await sessionFor(c);
      if (!session || session.call.id !== c.req.param("id"))
        return error(c, "unauthorized", "unknown session", 401);
      await service.stop(session.call.id);
      const closed = await closeTextConversation(deps.db, session.call.id);
      if (!closed) return error(c, "conflict", "conversation already closed", 409);
      hub.publish(session.call.id, { type: "closed" });
      return c.json({ closed: true });
    });

    app.get("/v1/sessions/:id/ws", async (c, next) => {
      const protocol = c.req.header("sec-websocket-protocol") ?? "";
      const token =
        protocol
          .split(",")
          .map((part) => part.trim())
          .find((part) => part.startsWith("tg-token."))
          ?.slice("tg-token.".length) ?? "";
      const session = token ? await findWidgetSession(deps.db, token) : null;
      if (
        !session ||
        session.revokedAt ||
        session.expiresAt.getTime() <= Date.now() ||
        !session.key.active ||
        session.key.revokedAt ||
        session.call.status !== "in_progress" ||
        session.call.id !== c.req.param("id") ||
        requestOrigin(c.req.raw.headers) !== session.origin
      )
        return c.text("Unauthorized", 401);
      const profile = profileFor(session.call.channel);
      if (
        profile.session.maxDurationMs > 0 &&
        Date.now() - session.call.startedAt.getTime() > profile.session.maxDurationMs
      ) {
        await service.stop(session.call.id);
        await closeTextConversation(deps.db, session.call.id);
        return c.text("Unauthorized", 401);
      }
      const callId = session.call.id;
      const epoch = await bindSessionEpoch(session);
      if (!epoch) return c.text("Unauthorized", 401);
      const subscriberContext = new AsyncResource("widget-socket-subscriber");
      let unsubscribe: (() => void) | null = null;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let socket: {
        send: (data: string) => void;
        close: (code?: number, reason?: string) => void;
      } | null = null;
      let outbound = Promise.resolve();
      let terminalSent = false;
      const closeSocket = (code?: number, reason?: string) => {
        const current = socket;
        socket = null;
        unsubscribe?.();
        unsubscribe = null;
        if (heartbeat) clearInterval(heartbeat);
        heartbeat = null;
        subscriberContext.emitDestroy();
        current?.close(code, reason);
      };
      const authorized = async (terminal = false) => {
        if (!socket) return false;
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          const status = await Promise.race([
            widgetSessionAuthorization(deps.db, session.id),
            new Promise<never>((_, reject) => {
              deadline = setTimeout(
                () => reject(new Error("authorization check timed out")),
                4_000,
              );
            }),
          ]);
          if (status === "unauthorized") {
            closeSocket(1008, "Session revoked");
            return false;
          }
          if (status === "completed" && !terminal) {
            if (!terminalSent) {
              await deps.callStore.runWithIdentityEpoch(callId, epoch, () => {
                socket?.send(JSON.stringify({ type: "closed" }));
              });
            }
            closeSocket();
            return false;
          }
          if (status === "active" && terminal) return false;
          await deps.callStore.runWithIdentityEpoch(callId, epoch, () => undefined);
          return socket !== null;
        } catch (err) {
          log.warn({ err, callId }, "widget session authorization check failed");
          closeSocket(1011, "Authorization unavailable");
          return false;
        } finally {
          if (deadline) clearTimeout(deadline);
        }
      };
      const send = (data: string, terminal = false) => {
        outbound = outbound
          .then(async () => {
            if ((await authorized(terminal)) && socket) {
              await deps.callStore.runWithIdentityEpoch(callId, epoch, () => {
                socket?.send(data);
                if (terminal) terminalSent = true;
              });
            }
          })
          .catch((err: unknown) => {
            log.warn({ err, callId }, "widget socket send failed");
            closeSocket(1011, "Socket error");
          });
        return outbound;
      };
      const handler = upgradeWebSocket(() => ({
        async onOpen(_event, ws) {
          socket = ws;
          heartbeat = setInterval(() => {
            void authorized().then((valid) => {
              if (valid) void send(JSON.stringify({ type: "ping" }));
            });
          }, 25_000);
          try {
            const turns = await transcript(callId);
            if (!socket) return;
            const last = hub.lastEventId(callId);
            await send(JSON.stringify({ type: "ready", lastEventId: last, turns }));
            if (!socket) return;
            unsubscribe = hub.subscribe(callId, last, (item) => {
              subscriberContext.runInAsyncScope(() => {
                void send(JSON.stringify(item), item.event.type === "closed");
              });
            });
          } catch (err) {
            log.warn({ err, callId }, "widget socket initialization failed");
            closeSocket(1011, "Socket error");
          }
        },
        async onMessage(event) {
          if (!(await authorized())) return;
          if (typeof event.data !== "string") return;
          try {
            const parsed = messageBody.safeParse(JSON.parse(event.data));
            if (!parsed.success) return;
            const profile = profileFor(session.call.channel);
            if (
              profile.session.maxDurationMs > 0 &&
              Date.now() - session.call.startedAt.getTime() > profile.session.maxDurationMs
            ) {
              await service.stop(callId);
              await closeTextConversation(deps.db, callId);
              await send(JSON.stringify({ type: "closed" }), true);
              closeSocket();
              return;
            }
            if (
              !limiter.take(`session:${callId}:messages`, 20, 60_000) ||
              !limiter.take(`session:${callId}:daily`, 200, 24 * 60 * 60_000)
            ) {
              await send(
                JSON.stringify({
                  type: "error",
                  code: "rate_limited",
                  message: "Too many messages. Try again in a minute.",
                }),
              );
              return;
            }
            void service.enqueue(callId, parsed.data.text, epoch).catch((err: unknown) => {
              log.warn({ err, callId }, "widget message was not accepted");
            });
          } catch {
            log.warn({ callId }, "ignored malformed widget frame");
          }
        },
        onClose() {
          closeSocket();
        },
      }));
      return handler(c, next);
    });

    app.get("/v1/demo", async (c) => {
      if (!deps.config.WIDGET_DEMO) return c.text("Not found", 404);
      const key = c.req.query("key") ?? "";
      return c.html(
        `<!doctype html><html><head><meta charset="utf-8"><title>Tangerine widget demo</title></head><body style="font-family:system-ui;padding:40px"><h1>Tangerine widget demo</h1><p>This page embeds the chat widget with the publishable key in the query.</p><script src="/widget/v1/widget.js" data-key="${key.replace(/[^A-Za-z0-9_-]/g, "")}"></script></body></html>`,
      );
    });

    return app;
  }

  function widgetAudit(c: Context<Env>, operationId: string) {
    return {
      orgId: c.get("orgId"),
      surface: "http",
      principal: c.get("apiKeyId"),
      keyId: c.get("apiKeyId"),
      operationId,
      risk: "credential",
      requestId: c.get("requestId") ?? null,
      ip: c.req.header("x-forwarded-for") ?? null,
    };
  }

  async function writeWidgetKey<T>(
    c: Context<Env>,
    operationId: string,
    statusCode: number,
    run: (tx: Tx) => Promise<{ value: T; id: string } | null>,
  ): Promise<T | null> {
    return deps.db.transaction(async (tx) => {
      const result = await run(tx);
      if (!result) return null;
      await tx.insert(auditLog).values({
        ...widgetAudit(c, operationId),
        targetIds: [result.id],
        outcome: "ok",
        statusCode,
      });
      return result.value;
    });
  }

  const admin = new Hono<Env>();
  admin.use("*", apiKeyAuth(deps.db));
  admin.use("*", async (c, next) => {
    const operationId = {
      GET: "widgetKey.list",
      POST: "widgetKey.create",
      PATCH: "widgetKey.update",
      DELETE: "widgetKey.revoke",
    }[c.req.method];
    if (!operationId) return next();

    if (!c.get("scopes").includes("admin") || c.get("propertyIds") !== null) {
      c.res = error(
        c,
        "scope_denied",
        "widget key administration requires an organization-wide admin key",
        403,
      );
    } else {
      await next();
    }

    const status = c.res.status;
    if (status < 400 && c.req.method !== "GET") return;
    const body =
      status >= 400
        ? ((await c.res
            .clone()
            .json()
            .catch(() => null)) as { error?: { code?: unknown } } | null)
        : null;
    const pathId = c.req.path.split("/").at(-1);
    const target = z.uuid().safeParse(pathId);
    try {
      await deps.db.insert(auditLog).values({
        ...widgetAudit(c, operationId),
        targetIds: target.success ? [target.data] : [],
        outcome: status < 400 ? "ok" : "error",
        statusCode: status,
        errorCode: typeof body?.error?.code === "string" ? body.error.code : null,
      });
    } catch {
      deps.log.error({ operationId }, "widget key audit failed");
    }
  });
  admin.post("/", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return error(c, "validation_error", "invalid JSON", 422);
    }
    const parsed = createKeyBody.safeParse(body);
    if (!parsed.success) return error(c, "validation_error", "invalid widget key", 422);
    const orgId = c.get("orgId");
    const property = await deps.db.query.properties.findFirst({
      where: (table, { and, eq }) =>
        and(eq(table.id, parsed.data.propertyId), eq(table.orgId, orgId)),
    });
    if (!property) return error(c, "not_found", "property not found", 404);
    const created = await writeWidgetKey(c, "widgetKey.create", 201, async (tx) => {
      const value = await createWidgetKey(tx, {
        orgId,
        propertyId: parsed.data.propertyId,
        allowedOrigins: parsed.data.allowedOrigins,
        branding: parsed.data.branding as WidgetBranding,
      });
      return { value, id: value.row.id };
    });
    if (!created) throw new Error("widget key create returned no row");
    return c.json(
      {
        id: created.row.id,
        key: created.key,
        prefix: created.row.prefix,
        propertyId: created.row.propertyId,
        allowedOrigins: created.row.allowedOrigins,
        branding: created.row.branding,
        active: created.row.active,
      },
      201,
    );
  });
  admin.get("/", async (c) => {
    const rows = await listWidgetKeys(deps.db, c.get("orgId"));
    return c.json({
      items: rows.map((row) => ({
        id: row.id,
        prefix: row.prefix,
        propertyId: row.propertyId,
        allowedOrigins: row.allowedOrigins,
        branding: row.branding,
        active: row.active,
        createdAt: row.createdAt.toISOString(),
        revokedAt: row.revokedAt?.toISOString() ?? null,
      })),
    });
  });
  admin.patch("/:id", async (c) => {
    const id = c.req.param("id");
    if (!z.uuid().safeParse(id).success) return error(c, "not_found", "widget key not found", 404);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return error(c, "validation_error", "invalid JSON", 422);
    }
    const parsed = updateKeyBody.safeParse(body);
    if (!parsed.success) return error(c, "validation_error", "invalid widget key", 422);
    const row = await writeWidgetKey(c, "widgetKey.update", 200, async (tx) => {
      const value = await updateWidgetKey(tx, {
        orgId: c.get("orgId"),
        id,
        ...(parsed.data.allowedOrigins !== undefined
          ? { allowedOrigins: parsed.data.allowedOrigins }
          : {}),
        ...(parsed.data.branding !== undefined
          ? { branding: parsed.data.branding as WidgetBranding }
          : {}),
        ...(parsed.data.active !== undefined ? { active: parsed.data.active } : {}),
      });
      return value ? { value, id } : null;
    });
    if (!row) return error(c, "not_found", "widget key not found", 404);
    return c.json({ id: row.id, active: row.active });
  });
  admin.delete("/:id", async (c) => {
    const id = c.req.param("id");
    if (!z.uuid().safeParse(id).success) return error(c, "not_found", "widget key not found", 404);
    const row = await writeWidgetKey(c, "widgetKey.revoke", 200, async (tx) => {
      const value = await revokeWidgetKey(tx, c.get("orgId"), id);
      return value ? { value, id } : null;
    });
    if (!row) return error(c, "not_found", "widget key not found", 404);
    return c.json({ id: row.id, revoked: true });
  });

  return {
    mount(app: OpenAPIHono<Env>) {
      app.route("/widget", createAppRoutes());
      app.route("/v1/widget-keys", admin);
    },
    service,
    hub,
  };
}
