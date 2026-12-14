import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createTcpServer } from "node:net";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import { createSecureContext, TLSSocket } from "node:tls";
import { bridgeClaims } from "./bridge-claims.js";
import { lineBridgeFixture } from "./line-bridge.js";
import { NUMBERS_PATH, numberFixture } from "./numbers.js";
import { OpeningSchedule, openingFixtures, openingRequest } from "./opening.js";
import { OtlpCapture } from "./otlp.js";
import { rentvineResponse } from "./rentvine.js";
import { reportFixture } from "./reports.js";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JournalEntry = {
  seq: number;
  service:
    | "anthropic"
    | "retell"
    | "telnyx"
    | "smtp"
    | "routing"
    | "webhook"
    | "control-plane"
    | "rentvine"
    | "unknown";
  method: string;
  path: string;
  outcome: "served" | "recorded" | "unexpected" | "abandoned";
  key?: string;
  detail?: Json;
};
export type FixtureEntry = {
  key: string;
  request: Json;
  response: { status: number; contentType: string; body: string };
};
export type FixtureFile = { scenario: string; entries: FixtureEntry[] };

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g;

export function canonicalize(body: Json): {
  text: string;
  key: string;
  values: Map<string, string>;
} {
  const values = new Map<string, string>();
  const ordinals = new Map<string, string>();
  const replace = (prefix: string) => (match: string) => {
    let ordinal = ordinals.get(match);
    if (!ordinal) {
      ordinal = `<${prefix}${ordinals.size + 1}>`;
      ordinals.set(match, ordinal);
      values.set(ordinal, match);
    }
    return ordinal;
  };
  const text = stableStringify(body)
    .replace(UUID, replace("id"))
    .replace(ISO_TIME, replace("time"));
  return { text, key: createHash("sha256").update(text).digest("hex").slice(0, 32), values };
}

export function stableStringify(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object")
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map(
          (k) =>
            `${JSON.stringify(k)}:${stableStringify((value as Record<string, Json>)[k] as Json)}`,
        )
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
}

function toOrdinals(text: string, values: Map<string, string>): string {
  let out = text;
  for (const [ordinal, value] of values) out = out.split(value).join(ordinal);
  return out;
}

function fromOrdinals(text: string, values: Map<string, string>): string {
  return text.replace(/<(?:id|time)\d+>/g, (ordinal) => values.get(ordinal) ?? ordinal);
}

function describeMiss(text: string, entries: FixtureEntry[]): Json {
  let best: { key: string; at: number } | null = null;
  for (const entry of entries) {
    const other = stableStringify(entry.request);
    let at = 0;
    while (at < text.length && at < other.length && text[at] === other[at]) at++;
    if (!best || at > best.at) best = { key: entry.key, at };
  }
  if (!best) return { nearest: null };
  const other = stableStringify(entries.find((e) => e.key === best.key)?.request ?? null);
  return {
    nearest: best.key,
    divergesAt: best.at,
    expected: other.slice(Math.max(0, best.at - 120), best.at + 240),
    received: text.slice(Math.max(0, best.at - 120), best.at + 240),
  };
}

const state = {
  journal: [] as JournalEntry[],
  scenario: null as string | null,
  mode: "replay" as "replay" | "record",
  fixtures: [] as FixtureEntry[],
  used: new Set<string>(),
  openings: [] as OpeningSchedule[],
  heldModelReplies: new Map<string, { release: AbortController; requested: boolean }>(),
  recorded: new Map<string, FixtureEntry>(),
  calls: new Map<string, Json>(),
  inflight: 0,
  spentUsd: 0,
  maxSpendUsd: 0,
  smsSeq: 0,
  modelRequests: 0,
  holdFirstModelResponseMs: 0,
  routingCheckNumber: null as string | null,
  lineBridge: null as ReturnType<typeof lineBridgeFixture> | null,
  reports: null as ReturnType<typeof reportFixture> | null,
  bridgeNonces: new Set<string>(),
  numbers: null as {
    fixture: ReturnType<typeof numberFixture>;
    orgId: string;
    validateClaims: ReturnType<typeof bridgeClaims>;
  } | null,
  rentvine: null as "current" | "lifecycle" | null,
  otlp: null as OtlpCapture | null,
};

function journal(entry: Omit<JournalEntry, "seq">): void {
  state.journal.push({ seq: state.journal.length + 1, ...entry });
}

const fixtureDir = process.env.VERIFY_FIXTURE_DIR ?? "/fixtures";
const fixturePath = (scenario: string) => join(fixtureDir, `${scenario}.json`);

function loadScenario(
  scenario: string,
  mode: "replay" | "record",
  maxSpendUsd: number,
  holdFirstModelResponseMs: number,
): void {
  if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(scenario)) throw new Error("invalid scenario name");
  state.scenario = scenario;
  state.mode = mode;
  state.used = new Set();
  state.openings = [];
  state.heldModelReplies.clear();
  state.recorded = new Map();
  state.journal = [];
  state.calls = new Map();
  state.spentUsd = 0;
  state.maxSpendUsd = maxSpendUsd;
  state.smsSeq = 0;
  state.modelRequests = 0;
  state.holdFirstModelResponseMs = holdFirstModelResponseMs;
  state.otlp = scenario === "otlp-operation" ? new OtlpCapture() : null;
  try {
    state.fixtures = (
      JSON.parse(readFileSync(fixturePath(scenario), "utf8")) as FixtureFile
    ).entries;
  } catch {
    state.fixtures = [];
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function send(res: ServerResponse, status: number, body: Json | string, type = "application/json") {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": type, "request-id": "req_verify" });
  res.end(text);
}

const PRICES: Record<string, [number, number, number, number]> = {
  "claude-sonnet-5-5": [3, 15, 3.75, 0.3],
  "claude-opus-5-5": [5, 25, 6.25, 0.5],
  "claude-haiku-5-5": [1, 5, 1.25, 0.1],
};

function usageCost(model: string, usage: Record<string, number | undefined>): number {
  const price = PRICES[model];
  if (!price) throw new Error(`no price for model ${model}`);
  return (
    ((usage.input_tokens ?? 0) * price[0] +
      (usage.output_tokens ?? 0) * price[1] +
      (usage.cache_creation_input_tokens ?? 0) * price[2] +
      (usage.cache_read_input_tokens ?? 0) * price[3]) /
    1_000_000
  );
}

function replyCost(model: string, reply: string, contentType: string): number {
  if (!contentType.includes("event-stream")) {
    const body = JSON.parse(reply) as { usage?: Record<string, number> };
    return body.usage ? usageCost(model, body.usage) : 0;
  }
  let usage: Record<string, number> = {};
  for (const line of reply.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const event = JSON.parse(line.slice(6)) as {
      type?: string;
      message?: { usage?: Record<string, number> };
      usage?: Record<string, number>;
    };
    if (event.type === "message_start" && event.message?.usage) usage = { ...event.message.usage };
    if (event.type === "message_delta" && event.usage) usage = { ...usage, ...event.usage };
  }
  return usageCost(model, usage);
}

function worstCase(model: string, raw: string, maxTokens: number): number {
  const price = PRICES[model];
  if (!price) throw new Error(`no price for model ${model}`);
  return ((raw.length / 3) * price[2] + maxTokens * price[1]) / 1_000_000;
}

async function anthropic(req: IncomingMessage, res: ServerResponse, raw: Buffer): Promise<void> {
  const body = JSON.parse(raw.toString("utf8")) as Record<string, Json>;
  const { text, key, values } = canonicalize(body);
  state.modelRequests += 1;
  if (state.modelRequests === 1 && state.holdFirstModelResponseMs > 0) {
    const released = await new Promise<boolean>((resolve) => {
      const abandon = () => {
        clearTimeout(timer);
        resolve(false);
      };
      const timer = setTimeout(() => {
        res.off("close", abandon);
        resolve(true);
      }, state.holdFirstModelResponseMs);
      res.once("close", abandon);
    });
    if (!released) {
      journal({
        service: "anthropic",
        method: "POST",
        path: "/v1/messages",
        outcome: "abandoned",
        key,
      });
      return;
    }
  }
  const known = state.fixtures.find((entry) => entry.key === key) ?? state.recorded.get(key);
  const opening = openingRequest(body);
  const schedule = opening
    ? state.openings.findLast((o) => o.callerText === opening.callerText)
    : undefined;
  if (opening && schedule) schedule.arrive(opening.kind);
  const deliver = async (entry: FixtureEntry) => {
    if (opening && schedule) {
      const abort = new AbortController();
      const closed = () => abort.abort();
      res.once("close", closed);
      if (res.destroyed || req.socket.destroyed) abort.abort();
      const ready = await schedule.ready(opening.kind, abort.signal);
      res.off("close", closed);
      if (!ready) return;
    }
    const held = state.heldModelReplies.get(key);
    if (held) {
      if (held.requested) throw new Error(`held model reply requested twice: ${key}`);
      held.requested = true;
      const closed = new AbortController();
      const abort = () => closed.abort();
      res.once("close", abort);
      const signal = AbortSignal.any([held.release.signal, closed.signal]);
      try {
        if (res.destroyed) abort();
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        if (closed.signal.aborted) return;
      } finally {
        res.off("close", abort);
      }
    }
    send(
      res,
      entry.response.status,
      fromOrdinals(entry.response.body, values),
      entry.response.contentType,
    );
  };
  if (known) {
    state.used.add(key);
    journal({ service: "anthropic", method: "POST", path: "/v1/messages", outcome: "served", key });
    await deliver(known);
    return;
  }
  const upstreamKey = process.env.VERIFY_RECORD_KEY;
  if (state.mode !== "record" || !upstreamKey) {
    journal({
      service: "anthropic",
      method: "POST",
      path: "/v1/messages",
      outcome: "unexpected",
      key,
      detail: describeMiss(text, state.fixtures),
    });
    send(res, 400, {
      type: "error",
      error: { type: "invalid_request_error", message: "verify: no fixture for this request" },
    });
    return;
  }
  const model = String(body.model);
  const reserve = worstCase(model, raw.toString("utf8"), Number(body.max_tokens ?? 4096));
  if (state.spentUsd + reserve > state.maxSpendUsd) {
    journal({
      service: "anthropic",
      method: "POST",
      path: "/v1/messages",
      outcome: "unexpected",
      key,
      detail: { refused: "spend cap", spentUsd: state.spentUsd },
    });
    send(res, 400, {
      type: "error",
      error: { type: "invalid_request_error", message: "verify: spend cap reached" },
    });
    return;
  }
  state.spentUsd += reserve;
  const upstream = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": String(req.headers["anthropic-version"] ?? "2023-06-01"),
      ...(req.headers["anthropic-beta"]
        ? { "anthropic-beta": String(req.headers["anthropic-beta"]) }
        : {}),
      "x-api-key": upstreamKey,
    },
    body: raw,
  });
  const reply = await upstream.text();
  const contentType = upstream.headers.get("content-type") ?? "application/json";
  const cost = replyCost(model, reply, contentType);
  state.spentUsd += cost - reserve;
  if (upstream.status !== 200) {
    journal({
      service: "anthropic",
      method: "POST",
      path: "/v1/messages",
      outcome: "unexpected",
      key,
      detail: { upstreamStatus: upstream.status },
    });
    send(res, upstream.status, reply, contentType);
    return;
  }
  const entry: FixtureEntry = {
    key,
    request: JSON.parse(text) as Json,
    response: { status: 200, contentType, body: toOrdinals(reply, values) },
  };
  state.recorded.set(key, entry);
  state.used.add(key);
  journal({
    service: "anthropic",
    method: "POST",
    path: "/v1/messages",
    outcome: "recorded",
    key,
    detail: { costUsd: Math.round(cost * 10000) / 10000 },
  });
  await deliver(entry);
}

function retell(req: IncomingMessage, res: ServerResponse, path: string): void {
  const expected = `Bearer ${process.env.VERIFY_RETELL_API_KEY ?? ""}`;
  const match = /^\/v2\/get-call\/([A-Za-z0-9_-]{1,128})$/.exec(path);
  const call = match?.[1] ? state.calls.get(match[1]) : undefined;
  if (req.method !== "GET" || !match || req.headers.authorization !== expected || !call) {
    journal({
      service: "retell",
      method: req.method ?? "",
      path: match ? "/v2/get-call/:id" : path,
      outcome: "unexpected",
    });
    send(res, 404, { error: "not found" });
    return;
  }
  journal({
    service: "retell",
    method: "GET",
    path: `/v2/get-call/${match[1]}`,
    outcome: "served",
  });
  send(res, 200, call);
}

function telnyx(req: IncomingMessage, res: ServerResponse, path: string, raw: Buffer): void {
  if (req.method !== "POST" || path !== "/v2/messages") {
    journal({ service: "telnyx", method: req.method ?? "", path, outcome: "unexpected" });
    send(res, 404, { errors: [{ detail: "not found" }] });
    return;
  }
  const body = JSON.parse(raw.toString("utf8")) as Record<string, Json>;
  state.smsSeq += 1;
  const id = `40000000-0000-4000-8000-${String(state.smsSeq).padStart(12, "0")}`;
  journal({
    service: "telnyx",
    method: "POST",
    path,
    outcome: "served",
    detail: { from: body.from ?? null, to: body.to ?? null, text: body.text ?? null },
  });
  send(res, 200, { data: { id, to: [{ phone_number: body.to ?? null, status: "queued" }] } });
}

async function control(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  raw: Buffer,
): Promise<void> {
  const token = process.env.VERIFY_CONTROL_TOKEN;
  if (!token || req.headers["x-verify-token"] !== token) {
    journal({ service: "unknown", method: req.method ?? "", path, outcome: "unexpected" });
    return send(res, 403, { error: "control token required" });
  }
  const body = raw.length ? (JSON.parse(raw.toString("utf8")) as Record<string, Json>) : {};
  if (req.method === "POST" && path === "/__verify/scenario") {
    loadScenario(
      String(body.scenario),
      body.mode === "record" ? "record" : "replay",
      Number(body.maxSpendUsd ?? 0),
      Number(body.holdFirstModelResponseMs ?? 0),
    );
    state.routingCheckNumber =
      typeof body.routingCheckNumber === "string" ? body.routingCheckNumber : null;
    state.lineBridge = null;
    state.reports = null;
    state.numbers = null;
    state.bridgeNonces.clear();
    state.rentvine =
      body.rentvine === "current" || body.rentvine === "lifecycle" ? body.rentvine : null;
    return send(res, 200, {
      scenario: state.scenario,
      mode: state.mode,
      fixtures: state.fixtures.length,
    });
  }
  if (req.method === "POST" && path === "/__verify/reports") {
    const { version, revision, clockOffsetMs } = body;
    if (
      state.reports ||
      typeof version !== "string" ||
      !version.trim() ||
      version.trim().length > 128 ||
      typeof revision !== "string" ||
      !revision.trim() ||
      revision.trim().length > 128 ||
      typeof clockOffsetMs !== "number" ||
      !Number.isSafeInteger(clockOffsetMs)
    )
      return send(res, 400, { error: "invalid reports setup" });
    state.reports = reportFixture(
      { version: version.trim(), revision: revision.trim(), clockOffsetMs },
      state.bridgeNonces,
    );
    return send(res, 200, { ready: true });
  }
  if (req.method === "PUT" && path === "/__verify/line-bridge") {
    const { orgId, propertyId, bootstrapKeyId, scopedKeyId } = body;
    if (
      typeof orgId !== "string" ||
      typeof propertyId !== "string" ||
      typeof bootstrapKeyId !== "string" ||
      typeof scopedKeyId !== "string" ||
      bootstrapKeyId === scopedKeyId
    )
      return send(res, 400, { error: "line fixture needs an organization, property and two keys" });
    state.lineBridge = lineBridgeFixture(orgId, propertyId, bootstrapKeyId, scopedKeyId);
    return send(res, 204, "");
  }
  if (req.method === "PUT" && path === "/__verify/number-bridge") {
    const { orgId, propertyId, clockOffsetMs } = body;
    if (
      state.numbers ||
      typeof orgId !== "string" ||
      typeof propertyId !== "string" ||
      typeof clockOffsetMs !== "number" ||
      !Number.isSafeInteger(clockOffsetMs)
    )
      return send(res, 400, { error: "invalid number fixture setup" });
    state.numbers = {
      fixture: numberFixture(propertyId),
      orgId,
      validateClaims: bridgeClaims(clockOffsetMs, state.bridgeNonces),
    };
    return send(res, 204, "");
  }
  if (req.method === "POST" && path === "/__verify/number-purchase-failed") {
    if (
      !state.numbers ||
      typeof body.operationId !== "string" ||
      !state.numbers.fixture.failPurchase(body.operationId)
    )
      return send(res, 409, { error: "number purchase is not admitted" });
    return send(res, 204, "");
  }
  if (req.method === "PUT" && path.startsWith("/__verify/calls/")) {
    state.calls.set(path.slice("/__verify/calls/".length), body as Json);
    return send(res, 204, "");
  }
  if (req.method === "POST" && path === "/__verify/opening") {
    const { callId, callerText, order } = body;
    if (
      typeof callId !== "string" ||
      typeof callerText !== "string" ||
      (order !== "router-first" && order !== "stream-first")
    )
      return send(res, 400, { error: "invalid opening schedule" });
    const entries = openingFixtures(state.fixtures, callerText);
    if (state.mode === "replay") {
      for (const kind of ["router", "hold"] as const) {
        if (!entries.some((e) => openingRequest(e.request)?.kind === kind))
          return send(res, 409, {
            error: `missing-opening-fixture: ${state.scenario} ${callId} ${order} lacks ${kind} reply`,
          });
      }
    }
    state.openings.push(new OpeningSchedule(callId, callerText, order));
    return send(res, 204, "");
  }
  if (req.method === "POST" && path === "/__verify/opening/decision") {
    const { callId, winner, routerOutcome } = body;
    if (
      typeof callId !== "string" ||
      (winner !== "router" && winner !== "stream") ||
      (routerOutcome !== null && typeof routerOutcome !== "string")
    )
      return send(res, 400, { error: "invalid opening decision" });
    const schedule = state.openings.findLast((o) => o.callId === callId);
    if (!schedule) return send(res, 409, { error: "opening decision has no schedule" });
    schedule.decide(winner, routerOutcome);
    return send(res, 204, "");
  }
  const heldKey = /^\/__verify\/held-model-reply\/([a-f0-9]{32})$/.exec(path)?.[1];
  if (heldKey) {
    const held = state.heldModelReplies.get(heldKey);
    if (req.method === "POST" && !held && state.fixtures.some(({ key }) => key === heldKey)) {
      state.heldModelReplies.set(heldKey, { release: new AbortController(), requested: false });
      return send(res, 204, "");
    }
    if (req.method === "PUT" && held && !held.release.signal.aborted) {
      held.release.abort();
      return send(res, 204, "");
    }
    return send(res, 409, { error: "invalid held model reply transition" });
  }
  if (req.method === "GET" && path === "/__verify/otlp" && state.otlp)
    return send(res, 200, state.otlp.observation() as Json);
  if (req.method === "GET" && path === "/__verify/state")
    return send(res, 200, {
      scenario: state.scenario,
      mode: state.mode,
      inflight: state.inflight,
      spentUsd: state.spentUsd,
      journal: state.journal as unknown as Json,
      unusedFixtures: state.fixtures.filter((e) => !state.used.has(e.key)).map((e) => e.key),
      openingProblems: state.openings.map((o) => o.problem()).filter((p) => p !== null),
      heldModelReplyProblems: [...state.heldModelReplies.entries()]
        .filter(([, held]) => !held.requested || !held.release.signal.aborted)
        .map(([key]) => `held model reply was not requested and released: ${key}`),
      openings: state.openings.map(({ callId, order, winner, routerOutcome }) => ({
        callId,
        order,
        winner,
        routerOutcome,
      })),
    });
  if (req.method === "POST" && path === "/__verify/flush") {
    if (state.mode !== "record" || !state.scenario)
      return send(res, 409, { error: "not recording" });
    const kept = state.fixtures.filter(
      (entry) => state.used.has(entry.key) && !state.recorded.has(entry.key),
    );
    const entries = [...kept, ...state.recorded.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
    const file: FixtureFile = { scenario: state.scenario, entries };
    mkdirSync(dirname(fixturePath(state.scenario)), { recursive: true });
    writeFileSync(fixturePath(state.scenario), `${JSON.stringify(file, null, 2)}\n`);
    return send(res, 200, {
      written: entries.length,
      recorded: state.recorded.size,
      spentUsd: state.spentUsd,
    });
  }
  send(res, 404, { error: "unknown control route" });
}

export function startFakes(
  port = Number(process.env.PORT ?? 4010),
  smtpPort = Number(process.env.SMTP_PORT ?? 2525),
) {
  if (process.env.VERIFY_FAKES_TLS === "1") {
    const key = readFileSync("/fakes-tls/key.pem");
    const cert = readFileSync("/fakes-tls/cert.pem");
    if (process.env.VERIFY_FAKES_RENTVINE === "1") {
      createHttpsServer({ key, cert }, (req, res) => {
        req.resume();
        if (!state.rentvine) return send(res, 404, { error: "Rentvine fixture is not enabled" });
        const method = req.method ?? "";
        const reply = rentvineResponse(
          method,
          req.headers.host,
          req.url ?? "",
          req.headers.authorization,
          state.rentvine === "lifecycle",
        );
        journal({
          service: "rentvine",
          method,
          path: reply.path,
          outcome: reply.unexpected ? "unexpected" : "served",
          key: reply.rotated ? `${reply.status}:rotated` : String(reply.status),
        });
        send(res, reply.status, reply.body);
      }).listen(443);
    }
    const secret = createHash("sha256")
      .update(process.env.VERIFY_CONTROL_TOKEN ?? "")
      .digest();
    createHttpsServer({ key, cert }, (req, res) => {
      const method = req.method ?? "";
      const path = req.url ?? "";
      const lineRequest =
        state.lineBridge &&
        /^\/api\/cell\/lines(?:[/?]|$)/.test(path) &&
        path !== "/api/cell/lines/routing-check"
          ? state.lineBridge
          : null;
      const reportRequest =
        (method === "GET" || method === "POST") &&
        (path === "/api/cell/reports" || path.startsWith("/api/cell/reports/"));
      const numberRequest = path === NUMBERS_PATH || path.startsWith(`${NUMBERS_PATH}/`);
      void readBody(req)
        .then((raw) => {
          if (method === "POST" && path.startsWith("/webhooks/")) {
            journal({
              service: "webhook",
              method,
              path,
              outcome: "served",
              detail: {
                signature: String(req.headers["x-tangerine-signature"] ?? ""),
                event: String(req.headers["x-tangerine-event"] ?? ""),
                delivery: String(req.headers["x-tangerine-delivery"] ?? ""),
                contentType: String(req.headers["content-type"] ?? ""),
                body: raw.toString("utf8"),
              },
            });
            return send(res, 200, { received: true });
          }
          const [version, id, payload, signature, extra] = String(
            req.headers["x-cell-assertion"] ?? "",
          ).split(".");
          if (
            version !== "v1" ||
            id !== "c8c92c61-c05f-4a9a-a365-a9d25a606c91" ||
            !payload ||
            !signature ||
            extra !== undefined
          )
            throw new Error("invalid assertion envelope");
          const expected = createHmac("sha256", secret).update(`v1.${id}.${payload}`).digest();
          const received = Buffer.from(signature, "base64url");
          if (received.length !== expected.length || !timingSafeEqual(received, expected))
            throw new Error("invalid assertion signature");
          const decoded = Buffer.from(payload, "base64url");
          const claims = JSON.parse(decoded.toString("utf8"));
          if (numberRequest) {
            if (
              !state.numbers ||
              raw.length > 4096 ||
              decoded.length > 32768 ||
              decoded.toString("base64url") !== payload ||
              received.toString("base64url") !== signature ||
              !claims ||
              Object.keys(claims).length !== 13 ||
              claims.aud !== "tangerine-control-plane-numbers-v1" ||
              (method !== "GET" && method !== "POST") ||
              claims.method !== method ||
              claims.path !== path ||
              path.length > 2048 ||
              claims.bodySha256 !== createHash("sha256").update(raw).digest("hex") ||
              claims.idempotencyKey !== (req.headers["idempotency-key"] ?? null) ||
              (claims.idempotencyKey !== null &&
                (typeof claims.idempotencyKey !== "string" ||
                  claims.idempotencyKey.length > 128)) ||
              typeof claims.keyId !== "string" ||
              !claims.keyId ||
              claims.keyId.length > 256 ||
              claims.orgId !== state.numbers.orgId ||
              claims.propertyIds !== null ||
              !Array.isArray(claims.scopes) ||
              claims.scopes.length !== 1 ||
              claims.scopes[0] !== "read"
            )
              throw new Error("unexpected number bridge assertion");
            const { requestId } = state.numbers.validateClaims(claims);
            const reply = state.numbers.fixture.handle(
              method,
              path,
              claims.keyId,
              claims.idempotencyKey,
              raw.toString("utf8"),
            );
            journal({
              service: "control-plane",
              method,
              path,
              outcome: "served",
              detail: {
                effect: reply.effect,
                keyId: claims.keyId,
                orgId: claims.orgId,
                scopes: claims.scopes,
                idempotencyKey: claims.idempotencyKey,
                bodyHash: claims.bodySha256,
                requestIdHash: createHash("sha256").update(requestId).digest("hex"),
              },
            });
            return send(res, reply.status, reply.body);
          }
          if (lineRequest) {
            if (
              claims.aud !== "tangerine-control-plane-lines-v1" ||
              claims.method !== method ||
              claims.path !== path ||
              claims.bodySha256 !== createHash("sha256").update(raw).digest("hex") ||
              claims.idempotencyKey !== (req.headers["idempotency-key"] ?? null)
            )
              throw new Error("unexpected line bridge assertion");
            const reply = lineRequest(method, path, claims, raw.toString("utf8"));
            journal({
              service: "control-plane",
              method,
              path,
              outcome: "served",
              detail: {
                keyId: claims.keyId,
                idempotencyKey:
                  typeof claims.idempotencyKey === "string" ? claims.idempotencyKey : null,
              },
            });
            return send(res, reply.status, reply.body);
          }
          if (reportRequest) {
            if (
              claims.aud !== "tangerine-control-plane-reports-v1" ||
              claims.method !== method ||
              claims.path !== path ||
              claims.bodySha256 !== createHash("sha256").update(raw).digest("hex")
            )
              throw new Error("unexpected report request");
            if (state.reports) {
              if (
                typeof claims.keyId !== "string" ||
                claims.idempotencyKey !== (req.headers["idempotency-key"] ?? null)
              )
                throw new Error("unexpected report replay identity");
              const reply = state.reports(
                method,
                path,
                claims.keyId,
                claims.idempotencyKey,
                raw.toString("utf8"),
                claims,
              );
              journal({
                service: "control-plane",
                method,
                path,
                outcome: "served",
                detail: {
                  kind: reply.kind,
                  inputHash: reply.inputHash ?? null,
                  keyId: claims.keyId,
                  orgId: claims.orgId,
                  scopes: claims.scopes,
                  propertyIds: claims.propertyIds,
                  requestIdHash: createHash("sha256")
                    .update(String(claims.requestId))
                    .digest("hex"),
                  idempotencyKey: claims.idempotencyKey,
                },
              });
              return send(res, reply.status, reply.body);
            }
            journal({
              service: "control-plane",
              method,
              path,
              outcome: "served",
              detail: {
                keyId: claims.keyId,
                orgId: claims.orgId,
                scopes: claims.scopes,
                propertyIds: claims.propertyIds,
              },
            });
            if (method === "GET")
              return send(res, 200, {
                number: path.split("/").at(-1) ?? "",
                status: "received",
                publicReply: null,
              });
            return send(res, 201, {
              number: "R-VERIFYREPORT",
              status: "received",
              message: "Report received",
            });
          }
          if (
            method !== "POST" ||
            path !== "/api/cell/lines/routing-check" ||
            claims.method !== method ||
            claims.path !== path ||
            claims.aud !== "tangerine-control-plane-lines-v1" ||
            claims.keyId !== "routing-runtime" ||
            typeof claims.orgId !== "string" ||
            claims.bodySha256 !== createHash("sha256").update(raw).digest("hex") ||
            !state.routingCheckNumber ||
            raw.toString("utf8") !== JSON.stringify({ number: state.routingCheckNumber })
          )
            throw new Error("unexpected routing check");
          journal({
            service: "routing",
            method,
            path,
            outcome: "served",
            detail: { number: state.routingCheckNumber, orgId: claims.orgId },
          });
          send(res, 200, { allowed: true });
        })
        .catch(() => {
          journal({
            service: reportRequest || lineRequest || numberRequest ? "control-plane" : "routing",
            method,
            path,
            outcome: "unexpected",
          });
          send(res, 401, {
            error: lineRequest ? "invalid line bridge request" : "invalid routing check",
          });
        });
    }).listen(4443);
  }
  const http = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fakes").pathname;
    const host = String(req.headers.host ?? "").split(":")[0] ?? "";
    const isModel = path === "/v1/messages" && req.method === "POST";
    if (isModel) state.inflight++;
    readBody(req)
      .then(async (raw) => {
        if (path.startsWith("/__verify/")) return control(req, res, path, raw);
        if (req.method === "POST" && state.otlp && (path === "/v1/logs" || path === "/v1/traces")) {
          try {
            state.otlp.receive(path, raw);
          } catch {
            journal({
              service: "unknown",
              method: "POST",
              path,
              outcome: "unexpected",
              detail: "invalid OTLP payload",
            });
            return send(res, 400, { error: "invalid OTLP payload" });
          }
          return send(res, 200, {});
        }
        if (isModel) return anthropic(req, res, raw);
        if (path.startsWith("/v2/get-call/")) return retell(req, res, path);
        if (host === "telnyx" || path === "/v2/messages") return telnyx(req, res, path, raw);
        journal({ service: "unknown", method: req.method ?? "", path, outcome: "unexpected" });
        send(res, 404, { error: "unexpected request" });
      })
      .catch((err: unknown) => {
        journal({
          service: "unknown",
          method: req.method ?? "",
          path,
          outcome: "unexpected",
          detail: String(err),
        });
        if (!res.headersSent) send(res, 500, { error: "fake failed" });
      })
      .finally(() => {
        if (isModel) state.inflight--;
      });
  });
  http.listen(port);
  const smtpTls =
    process.env.VERIFY_FAKES_TLS === "1"
      ? createSecureContext({
          key: readFileSync("/fakes-tls/key.pem"),
          cert: readFileSync("/fakes-tls/cert.pem"),
        })
      : null;
  const smtp = createTcpServer((socket) => {
    const session = (stream: Duplex, secure: boolean) => {
      const plaintextRefused = smtpTls !== null && !secure;
      let data = false;
      let message = "";
      let mailFrom: string | null = null;
      let rcptTo: string[] = [];
      const address = (line: string) => /<([^>]*)>/.exec(line)?.[1] ?? null;
      let buffer = "";
      const reply = (line: string) => stream.write(`${line}\r\n`);
      stream.on("error", (err: Error) =>
        journal({
          service: "smtp",
          method: secure ? "TLS" : "TCP",
          path: "/",
          outcome: "unexpected",
          detail: err.message,
        }),
      );
      const onData = (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let at = buffer.indexOf("\r\n");
        while (at >= 0) {
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          if (data) {
            if (line === ".") {
              data = false;
              const header = (name: string) =>
                new RegExp(`^${name}: (.*)$`, "im").exec(message)?.[1] ?? null;
              journal({
                service: "smtp",
                method: "DATA",
                path: "/",
                outcome: "served",
                detail: {
                  tls: secure,
                  mailFrom,
                  rcptTo,
                  from: header("From"),
                  to: header("To"),
                  subject: header("Subject"),
                },
              });
              mailFrom = null;
              rcptTo = [];
              reply("250 queued");
            } else message += `${line}\n`;
          } else {
            const verb = line.slice(0, 4).toUpperCase();
            if (verb === "EHLO" || verb === "HELO")
              reply(plaintextRefused ? "250-fakes\r\n250 STARTTLS" : "250 fakes");
            else if (plaintextRefused && line.toUpperCase() === "STARTTLS") {
              stream.off("data", onData);
              reply("220 ready");
              session(new TLSSocket(socket, { isServer: true, secureContext: smtpTls }), true);
              return;
            } else if (line.toUpperCase() === "STARTTLS") {
              journal({
                service: "smtp",
                method: "STARTTLS",
                path: "/",
                outcome: "unexpected",
                detail: secure ? "TLS already active" : "STARTTLS not offered",
              });
              reply("503 5.5.1 STARTTLS not available");
            } else if (verb === "QUIT") {
              reply("221 bye");
              stream.end();
            } else if (verb === "NOOP") reply("250 ok");
            else if (plaintextRefused) {
              journal({
                service: "smtp",
                method: verb,
                path: "/",
                outcome: "unexpected",
                detail: "command before STARTTLS",
              });
              reply("530 5.7.0 Must issue a STARTTLS command first");
            } else if (verb === "RSET") {
              mailFrom = null;
              rcptTo = [];
              reply("250 ok");
            } else if (verb === "MAIL") {
              mailFrom = address(line);
              rcptTo = [];
              reply("250 ok");
            } else if (verb === "RCPT") {
              rcptTo.push(address(line) ?? line);
              reply("250 ok");
            } else if (verb === "DATA") {
              data = true;
              message = "";
              reply("354 go");
            } else reply("250 ok");
          }
          at = buffer.indexOf("\r\n");
        }
      };
      stream.on("data", onData);
    };
    socket.write("220 fakes ESMTP\r\n");
    session(socket, false);
  });
  smtp.listen(smtpPort);
  return { http, smtp };
}

if (import.meta.url === `file://${process.argv[1]}`) startFakes();
