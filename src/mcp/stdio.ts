import { createInterface } from "node:readline";
import type { Actor } from "../operations/types.js";
import { error, INTERNAL_ERROR, PARSE_ERROR } from "./protocol.js";
import type { McpHandler } from "./server.js";

export async function runStdio(
  handler: McpHandler,
  actor: Actor,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    const message = line.trim();
    if (message.length === 0) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      write(output, error(null, PARSE_ERROR, "parse error"));
      continue;
    }

    const response = await handler
      .handle(parsed, actor)
      .catch(() => error(null, INTERNAL_ERROR, "internal error"));
    if (response !== null) write(output, response);
  }
}

function write(output: NodeJS.WritableStream, value: unknown): void {
  output.write(`${JSON.stringify(value)}\n`);
}
