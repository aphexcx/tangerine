import pino, { type DestinationStream, type Logger } from "pino";
import { safeError } from "./http/errors.js";

export type { Logger };

export function createLogger(
  level: string,
  pretty = false,
  destination?: DestinationStream,
): Logger {
  return pino(
    {
      level,
      base: { service: "tangerine" },
      // One place decides what an error may look like: a Drizzle message quotes the values a query
      // bound, so no call site may hand a raw error to the log.
      serializers: { err: safeError },
      redact: [
        "req.headers.authorization",
        "*.authToken",
        "*.apiKey",
        "*.credential",
        "*.credentials",
        "*.secret",
      ],
      ...(pretty ? { transport: { target: "pino-pretty", options: { colorize: true } } } : {}),
    },
    destination,
  );
}
