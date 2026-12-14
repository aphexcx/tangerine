import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { connect } from "node:net";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

const MIB2 = 2_097_152;
const KIB64 = 65_536;
const KIB256 = 262_144;
const ORIGIN = "https://maple-court.example.com";
const { publicKey } = generateKeyPairSync("ed25519");

type Body =
  | { kind: "declared"; length: number }
  | { kind: "full"; bytes: Buffer }
  | { kind: "chunked"; total: number }
  | { kind: "streamed"; bytes: Buffer }
  | { kind: "stalled" };

type Reply = {
  status: number;
  connection: string | null;
  body: unknown;
  closed: boolean;
  ms: number;
};

function exchange(
  base: string,
  path: string,
  headers: Record<string, string>,
  body: Body,
): Promise<Reply> {
  const { hostname, port } = new URL(base);
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), hostname);
    const received: Buffer[] = [];
    let settled = false;
    let parsed: Omit<Reply, "closed" | "ms"> | null = null;
    const finish = (closed: boolean) => {
      if (settled || !parsed) return;
      settled = true;
      clearTimeout(deadline);
      socket.destroy();
      resolve({ ...parsed, closed, ms: Date.now() - started });
    };
    const deadline = setTimeout(() => {
      if (parsed) return finish(false);
      settled = true;
      socket.destroy();
      reject(new Error(`POST ${path} got no reply within 20 s`));
    }, 20_000);
    const tryParse = () => {
      const all = Buffer.concat(received);
      const split = all.indexOf("\r\n\r\n");
      if (split < 0) return;
      const head = all.subarray(0, split).toString("latin1").split("\r\n");
      const fields = new Map(
        head.slice(1).map((line) => {
          const at = line.indexOf(":");
          return [line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim()] as const;
        }),
      );
      const rest = all.subarray(split + 4);
      let text: string;
      if (fields.get("transfer-encoding") === "chunked") {
        if (!rest.includes("0\r\n\r\n")) return;
        const parts: Buffer[] = [];
        for (let at = 0; ; ) {
          const end = rest.indexOf("\r\n", at);
          const size = Number.parseInt(rest.subarray(at, end).toString("latin1"), 16);
          if (end < 0 || Number.isNaN(size)) return;
          if (size === 0) break;
          parts.push(rest.subarray(end + 2, end + 2 + size));
          at = end + 2 + size + 2;
        }
        text = Buffer.concat(parts).toString("utf8");
      } else {
        const length = Number(fields.get("content-length") ?? "0");
        if (rest.length < length) return;
        text = rest.subarray(0, length).toString("utf8");
      }
      let value: unknown = text;
      try {
        value = JSON.parse(text);
      } catch {}
      parsed = {
        status: Number(head[0]?.split(" ")[1]),
        connection: fields.get("connection") ?? null,
        body: value,
      };
      setTimeout(() => finish(false), 1_500);
    };
    socket.on("data", (chunk: Buffer) => {
      received.push(chunk);
      if (!parsed) tryParse();
    });
    socket.on("close", () => {
      parsed ??= { status: 0, connection: null, body: null };
      finish(true);
    });
    socket.on("error", () => undefined);
    socket.on("connect", () => {
      const lines = [`POST ${path} HTTP/1.1`, `host: ${PUBLIC_HOST}`];
      for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
      if (body.kind === "declared") lines.push(`content-length: ${body.length}`);
      if (body.kind === "full") lines.push(`content-length: ${body.bytes.length}`);
      if (body.kind === "chunked" || body.kind === "stalled" || body.kind === "streamed")
        lines.push("transfer-encoding: chunked");
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (body.kind === "full") socket.write(body.bytes);
      if (body.kind === "stalled") socket.write("1\r\n{\r\n");
      if (body.kind === "chunked") {
        const piece = Buffer.alloc(65_536, 0x20);
        for (let sent = 0; sent < body.total; sent += piece.length) {
          const size = Math.min(piece.length, body.total - sent);
          socket.write(`${size.toString(16)}\r\n`);
          socket.write(piece.subarray(0, size));
          socket.write("\r\n");
        }
      }
      if (body.kind === "streamed") {
        for (let at = 0; at < body.bytes.length; at += 65_536) {
          const piece = body.bytes.subarray(at, at + 65_536);
          socket.write(`${piece.length.toString(16)}\r\n`);
          socket.write(piece);
          socket.write("\r\n");
        }
        socket.write("0\r\n\r\n");
      }
    });
  });
}

const padded = (value: unknown, bytes: number) => {
  const json = JSON.stringify(value);
  const length = Buffer.byteLength(json);
  assert.ok(length <= bytes, `payload is ${length} bytes, over ${bytes}`);
  return Buffer.from(json + " ".repeat(bytes - length));
};

export const httpBodyLimits: Scenario = {
  name: "http-body-limits",
  summary:
    "Each HTTP route that takes a body refuses one byte over its limit (2 MiB on /v1, /mcp and the Retell webhook, 64 KiB on web chat, 256 KiB on Telnyx and Twilio) with 413 payload_too_large and a closed connection, before any key or signature check and whether the length is declared or streamed; a body of exactly the limit is accepted, a chunked body stalled for 10 s gets 408, and documents take a 500-character title and 500,000 characters of content over HTTP and MCP but not one more.",
  proves: [
    "http.body-limit.api",
    "http.body-limit.retell-webhook",
    "http.body-limit.web-chat",
    "http.body-limit.telnyx",
    "http.body-limit.twilio",
    "http.body-timeout",
    "api.document.maxima",
    "mcp.document.maxima",
  ],
  line: { kind: "legacy" },
  env: {
    WEB_CHAT_ENABLED: "true",
    SMS_ENABLED: "true",
    TELNYX_API_KEY: "verify-telnyx",
    TELNYX_PUBLIC_KEY: publicKey
      .export({ format: "der", type: "spki" })
      .subarray(-32)
      .toString("base64"),
  },
  async run({ cell, world, observe }) {
    const home = world.propertyId;
    const send = (path: string, headers: Record<string, string>, body: Body) =>
      exchange(cell.url, path, headers, body);
    const json = { "content-type": "application/json" };
    const keyed = { ...json, authorization: `Bearer ${cell.apiKey}` };
    const mcpHeaders = { ...keyed, accept: "application/json, text/event-stream" };
    const document = (title: string, content: string) => ({
      propertyId: home,
      title,
      kind: "other",
      content,
    });
    const rpc = (args: unknown) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "document_create", arguments: args },
    });
    const refused = (reply: Reply) => [reply.status, reply.connection, reply.closed, reply.body];
    const answered = (reply: Reply) => [reply.status, reply.body];
    const tooLarge = (bytes: number) => [
      413,
      "close",
      true,
      { error: { code: "payload_too_large", message: `request body exceeds ${bytes} bytes` } },
    ];
    const full = (title: string) => document(title, "x".repeat(500_000));
    const create = async (
      path: string,
      headers: Record<string, string>,
      value: unknown,
      kind: "full" | "streamed",
    ) => {
      const reply = await send(path, headers, { kind, bytes: padded(value, MIB2) });
      const body = reply.body as {
        id?: unknown;
        result?: { structuredContent?: { id?: unknown } };
      } | null;
      return [
        reply.status,
        typeof (body?.result ? body.result.structuredContent?.id : body?.id),
        reply.closed,
      ];
    };
    const form = { "content-type": "application/x-www-form-urlencoded" };

    const { key: widgetKey } = await cell.api<{ key: string }>("POST", "/widget-keys", {
      propertyId: home,
      allowedOrigins: [ORIGIN],
      branding: { title: "Maple Court maintenance" },
    });

    const over = {
      api: refused(await send("/v1/documents", json, { kind: "declared", length: MIB2 + 1 })),
      apiChunked: refused(await send("/v1/documents", json, { kind: "chunked", total: MIB2 + 1 })),
      mcp: refused(await send("/mcp", json, { kind: "declared", length: MIB2 + 1 })),
      mcpChunked: refused(await send("/mcp", json, { kind: "chunked", total: MIB2 + 1 })),
      retell: refused(await send("/retell/webhook", json, { kind: "declared", length: MIB2 + 1 })),
      widget: refused(
        await send("/widget/v1/sessions", json, { kind: "declared", length: KIB64 + 1 }),
      ),
      telnyx: refused(
        await send("/sms/telnyx/webhook", json, { kind: "declared", length: KIB256 + 1 }),
      ),
      twilio: refused(await send("/twilio/voice", form, { kind: "declared", length: KIB256 + 1 })),
    };
    assert.deepEqual(over, {
      api: tooLarge(MIB2),
      apiChunked: tooLarge(MIB2),
      mcp: tooLarge(MIB2),
      mcpChunked: tooLarge(MIB2),
      retell: tooLarge(MIB2),
      widget: tooLarge(KIB64),
      telnyx: tooLarge(KIB256),
      twilio: tooLarge(KIB256),
    });

    const widgetSession = await send(
      "/widget/v1/sessions",
      { ...json, origin: ORIGIN, "x-tangerine-key": widgetKey },
      { kind: "full", bytes: padded({}, KIB64) },
    );
    const atLimit = {
      apiNoKey: answered(
        await send("/v1/documents", json, {
          kind: "full",
          bytes: padded(full("At limit no key"), MIB2),
        }),
      ),
      api: await create("/v1/documents", keyed, full("At limit HTTP"), "full"),
      apiStreamed: await create("/v1/documents", keyed, full("At limit HTTP streamed"), "streamed"),
      mcp: await create("/mcp", mcpHeaders, rpc(full("At limit MCP")), "full"),
      mcpStreamed: await create("/mcp", mcpHeaders, rpc(full("At limit MCP streamed")), "streamed"),
      retell: answered(
        await send("/retell/webhook", json, {
          kind: "full",
          bytes: padded({ event: "call_started" }, MIB2),
        }),
      ),
      widget: [widgetSession.status, Object.keys(widgetSession.body as object).sort()],
      telnyx: answered(
        await send("/sms/telnyx/webhook", json, { kind: "full", bytes: padded({}, KIB256) }),
      ),
      twilio: answered(
        await send("/twilio/voice", form, { kind: "full", bytes: Buffer.alloc(KIB256, 0x61) }),
      ),
      stored: cell
        .query<{ title: string; length: number }>(
          "select title, length(content) as length from documents where title like 'At limit%' order by title",
        )
        .map((row) => [row.title, row.length]),
    };
    assert.deepEqual(atLimit, {
      apiNoKey: [401, { error: { code: "unauthorized", message: "missing or invalid API key" } }],
      api: [201, "string", false],
      apiStreamed: [201, "string", false],
      mcp: [200, "string", false],
      mcpStreamed: [200, "string", false],
      retell: [401, "Unauthorized"],
      widget: [200, ["expiresAt", "sessionId", "token"]],
      telnyx: [401, { error: { code: "invalid_signature", message: "invalid signature" } }],
      twilio: [404, { error: { code: "not_found", message: "route not found" } }],
      stored: [
        ["At limit HTTP", 500_000],
        ["At limit HTTP streamed", 500_000],
        ["At limit MCP", 500_000],
        ["At limit MCP streamed", 500_000],
      ],
    });

    const stalled = {
      api: await send("/v1/documents", json, { kind: "stalled" }).then((r) => [
        ...refused(r),
        r.ms >= 9_500 && r.ms < 12_000,
      ]),
      mcp: await send("/mcp", json, { kind: "stalled" }).then((r) => [
        ...refused(r),
        r.ms >= 9_500 && r.ms < 12_000,
      ]),
    };
    const timedOut = [
      408,
      "close",
      true,
      { error: { code: "request_timeout", message: "request body timeout" } },
      true,
    ];
    assert.deepEqual(stalled, { api: timedOut, mcp: timedOut });

    const post = async (body: unknown) => {
      const response = await fetch(`${cell.url}/v1/documents`, {
        method: "POST",
        headers: { host: PUBLIC_HOST, ...keyed },
        body: JSON.stringify(body),
      });
      const reply = (await response.json()) as {
        id?: unknown;
        error?: { code: string; message: string; details?: { code: string; path: string[] }[] };
      };
      return reply.error
        ? [
            response.status,
            reply.error.code,
            reply.error.details?.map((issue) => [issue.path.join("."), issue.code]),
          ]
        : [response.status, typeof reply.id];
    };
    const mcpCreate = async (args: Record<string, unknown>) =>
      typeof (await cell.mcp<{ id: unknown }>("document_create", args)).id;
    const mcpRefused = (args: Record<string, unknown>) =>
      cell.mcpRejection("document_create", args, cell.apiKey, { message: true, codes: true });
    const maxima = {
      httpTitle500: await post(document("t".repeat(500), "ok")),
      httpTitle501: await post(document("t".repeat(501), "ok")),
      httpContent500001: await post(document("Too long", "x".repeat(500_001))),
      mcpTitle500: await mcpCreate(document("t".repeat(500), "ok")),
      mcpTitle501: await mcpRefused(document("t".repeat(501), "ok")),
      mcpContent500000: await mcpCreate(document("Full", "x".repeat(500_000))),
      mcpContent500001: await mcpRefused(document("Too long", "x".repeat(500_001))),
    };
    const invalidParams = (field: string) => ({
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: [field],
      codes: ["too_big"],
      message: "MCP error -32602: invalid params",
    });
    assert.deepEqual(maxima, {
      httpTitle500: [201, "string"],
      httpTitle501: [422, "validation_error", [["title", "too_big"]]],
      httpContent500001: [422, "validation_error", [["content", "too_big"]]],
      mcpTitle500: "string",
      mcpTitle501: invalidParams("title"),
      mcpContent500000: "string",
      mcpContent500001: invalidParams("content"),
    });
    observe("limits", { over, atLimit, stalled, maxima });
  },
};
