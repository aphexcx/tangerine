import assert from "node:assert/strict";
import { request } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { type Cell, PUBLIC_HOST } from "./cell.js";

export function parse<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error("PMS scenario received invalid JSON");
  }
}

export function check(actual: unknown, expected: unknown, message: string) {
  assert.ok(isDeepStrictEqual(actual, expected), message);
}

export type Reply = { status: number; body: unknown };
export const SEALING_KEY = Buffer.alloc(32, 249).toString("base64");

export function credentialMarkers(
  ...credentials: { accessKey: string; secret: string }[]
): string[] {
  const raw = [
    SEALING_KEY,
    ...credentials.flatMap(({ accessKey, secret }) => [
      accessKey,
      secret,
      `${accessKey}:${secret}`,
    ]),
  ];
  return raw.flatMap((value) => [
    value,
    Buffer.from(value).toString("base64"),
    Buffer.from(value).toString("base64url"),
  ]);
}

export function pmsClient(cell: Cell, credentials: readonly string[]) {
  return async (
    method: string,
    path: string,
    key: string,
    body?: unknown,
    deadline = AbortSignal.timeout(20_000),
  ): Promise<Reply> => {
    const { status, text, headers } = await new Promise<{
      status: number;
      text: string;
      headers: string[];
    }>((resolve, reject) => {
      const req = request(
        `${cell.url}${path}`,
        {
          method,
          signal: deadline,
          headers: {
            host: PUBLIC_HOST,
            authorization: `Bearer ${key}`,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
            ...(path === "/mcp" ? { accept: "application/json, text/event-stream" } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          res.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes <= 65_536) {
              chunks.push(chunk);
              return;
            }
            res.destroy(new Error("PMS response exceeded the byte limit"));
          });
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              text: Buffer.concat(chunks).toString("utf8"),
              headers: res.rawHeaders,
            }),
          );
          res.on("error", () => reject(new Error("PMS response stream failed")));
        },
      );
      req.on("error", () => reject(new Error("PMS request failed")));
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
    assert.ok(
      credentials.every(
        (value) => !text.includes(value) && headers.every((h) => !h.includes(value)),
      ),
      "PMS reply disclosed credential material",
    );
    return { status, body: text === "" ? null : parse(text) };
  };
}
