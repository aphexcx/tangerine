import type { Attributes } from "@opentelemetry/api";
import {
  type AttributeKind,
  HASH_PATTERN,
  ID_PATTERN,
  MAX_STRING_LENGTH,
  MODEL_PATTERN,
} from "./catalog.js";

export function sanitizeModelAttributes(attributes: Attributes): Attributes {
  const result = { ...attributes };
  for (const key of ["model", "gen_ai.request.model"]) {
    const value = result[key];
    if (
      value !== undefined &&
      (typeof value !== "string" || shape({ kind: "model" }, value) === null)
    ) {
      delete result[key];
    }
  }
  return result;
}

function shapeOf(
  kind: AttributeKind,
  value: string | number | boolean,
): string | number | boolean | null {
  switch (kind.kind) {
    case "enum":
      return typeof value === "string" && kind.values.includes(value) ? value : null;
    case "bool":
      return typeof value === "boolean" ? value : null;
    case "count":
    case "duration":
    case "tokens": {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
      const max = kind.kind === "tokens" ? Number.MAX_SAFE_INTEGER : kind.max;
      return value <= max ? value : null;
    }
    case "model":
      return typeof value === "string" && MODEL_PATTERN.test(value) ? value : null;
    case "id":
      return typeof value === "string" && ID_PATTERN.test(value) ? value : null;
    case "hash":
      return typeof value === "string" && HASH_PATTERN.test(value) ? value : null;
  }
}

export function shape(
  kind: AttributeKind,
  value: string | number | boolean,
): string | number | boolean | null {
  const shaped = shapeOf(kind, value);
  if (typeof shaped === "string" && shaped.length > MAX_STRING_LENGTH) return null;
  return shaped;
}
