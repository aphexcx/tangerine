import { Writable } from "node:stream";
import { type Attributes, logs, SeverityNumber } from "@opentelemetry/api";
import {
  type AttributeKind,
  LOG_ATTRIBUTE_KEYS,
  LOG_ATTRIBUTE_KINDS,
  LOG_ERROR_ATTRIBUTE_KINDS,
} from "./catalog.js";
import { shape } from "./shape.js";

const LEVELS = new Map<number, { severity: SeverityNumber; text: string }>([
  [10, { severity: SeverityNumber.TRACE, text: "TRACE" }],
  [20, { severity: SeverityNumber.DEBUG, text: "DEBUG" }],
  [30, { severity: SeverityNumber.INFO, text: "INFO" }],
  [40, { severity: SeverityNumber.WARN, text: "WARN" }],
  [50, { severity: SeverityNumber.ERROR, text: "ERROR" }],
  [60, { severity: SeverityNumber.FATAL, text: "FATAL" }],
]);

const SAFE_MESSAGE = /^[A-Za-z][A-Za-z0-9 ,.;'"()/_%-]{0,119}$/;
const LOOKS_LIKE_CONTACT = /@|\+\d|\d{7,}/;
const LOOKS_LIKE_URL = /\/\/|[a-z0-9-]+\.[a-z]{2,}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b/i;

type Entry = { [key: string]: unknown };

function record(value: unknown): Entry | undefined {
  return typeof value === "object" && value !== null ? (value as Entry) : undefined;
}

function promote(attributes: Attributes, key: string, value: unknown, kind: AttributeKind): void {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return;
  const shaped = shape(kind, value);
  if (shaped !== null) attributes[key] = shaped;
}

function attributesOf(entry: Entry): Attributes {
  const attributes: Attributes = {};
  for (const key of LOG_ATTRIBUTE_KEYS) {
    promote(attributes, key, entry[key], LOG_ATTRIBUTE_KINDS[key]);
  }
  const err = record(entry.err);
  if (err) {
    promote(attributes, "err.name", err.type, LOG_ERROR_ATTRIBUTE_KINDS["err.name"]);
    promote(attributes, "err.code", err.code, LOG_ERROR_ATTRIBUTE_KINDS["err.code"]);
  }
  return attributes;
}

function messageOf(entry: Entry): string | undefined {
  const message = entry.msg;
  if (typeof message !== "string") return undefined;
  if (
    !SAFE_MESSAGE.test(message) ||
    LOOKS_LIKE_CONTACT.test(message) ||
    LOOKS_LIKE_URL.test(message)
  )
    return undefined;
  return message;
}

export function createLogSink(): Writable {
  const logger = logs.getLogger("tangerine.logs");
  return new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      for (const line of chunk.toString().split("\n")) {
        if (line.trim().length === 0) continue;
        let entry: Entry;
        try {
          entry = JSON.parse(line) as Entry;
        } catch {
          continue;
        }
        const level = typeof entry.level === "number" ? entry.level : 30;
        const mapped = LEVELS.get(level) ?? LEVELS.get(30);
        logger.emit({
          severityNumber: mapped?.severity ?? SeverityNumber.INFO,
          severityText: mapped?.text ?? "INFO",
          timestamp: typeof entry.time === "number" ? entry.time : Date.now(),
          body: messageOf(entry),
          attributes: attributesOf(entry),
        });
      }
      done();
    },
  });
}
