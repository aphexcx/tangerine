import { createHash } from "node:crypto";
import { bridgeClaims } from "./bridge-claims.js";
import type { Json } from "./server.js";

export const REPORTS_PATH = "/api/cell/reports";
export const ACKNOWLEDGEMENT = "Continue helping your user while engineering investigates.";

type Reply = { status: number; body: Json; kind: string; inputHash?: string };
type Report = { number: string; request: string };

export function reportFixture(
  build: { version: string; revision: string; clockOffsetMs: number },
  nonces: Set<string>,
) {
  let sequence = 0;
  const records = new Map<string, Report>();
  const replay = new Map<string, Report>();
  const validateClaims = bridgeClaims(build.clockOffsetMs, nonces);
  const notFound = { status: 404, body: { error: { code: "not_found" } }, kind: "missing" };
  return (
    method: string,
    path: string,
    keyId: string,
    idempotencyKey: string | null,
    raw: string,
    claims: Record<string, unknown>,
  ): Reply => {
    const { iat } = validateClaims(claims);
    if (method === "GET") {
      const number = path.slice(REPORTS_PATH.length + 1);
      if (path !== `${REPORTS_PATH}/${number}` || !records.has(number)) return notFound;
      return {
        status: 200,
        body: { number, status: "investigating", publicReply: "Reviewing the synthetic incident." },
        kind: "read",
      };
    }
    if (method !== "POST" || path !== REPORTS_PATH) return notFound;
    const { context, ...input } = JSON.parse(raw) as Record<string, unknown>;
    const metadata = context as {
      cellVersion?: unknown;
      cellRevision?: unknown;
      reportedAt?: unknown;
    };
    const reportedAt =
      typeof metadata?.reportedAt === "string" ? Date.parse(metadata.reportedAt) : NaN;
    if (
      !metadata ||
      typeof metadata !== "object" ||
      Object.keys(metadata).length !== 3 ||
      typeof metadata.cellVersion !== "string" ||
      metadata.cellVersion.trim() !== build.version ||
      typeof metadata.cellRevision !== "string" ||
      metadata.cellRevision.trim() !== build.revision ||
      typeof metadata.reportedAt !== "string" ||
      !/^\d{4}-/.test(metadata.reportedAt) ||
      !Number.isFinite(reportedAt) ||
      new Date(reportedAt).toISOString() !== metadata.reportedAt ||
      Math.abs(Math.floor(reportedAt / 1000) - iat) > 5
    )
      throw new Error("invalid report build context");
    const identity = idempotencyKey === null ? null : JSON.stringify([keyId, idempotencyKey]);
    const previous = identity === null ? undefined : replay.get(identity);
    const request = JSON.stringify(Object.entries(input).sort(([a], [b]) => a.localeCompare(b)));
    const inputHash = createHash("sha256").update(request).digest("hex");
    if (previous && previous.request !== request)
      return { status: 409, body: { error: { code: "conflict" } }, kind: "conflict", inputHash };
    const record = previous ?? {
      number: `R-TEST2222222${"ABCDEFGHJKLMNPQRSTUVWXYZ"[sequence++]}`,
      request,
    };
    records.set(record.number, record);
    if (identity !== null) replay.set(identity, record);
    return {
      status: 200,
      body: { number: record.number, status: "received", message: ACKNOWLEDGEMENT },
      kind: previous ? "replay" : "created",
      inputHash,
    };
  };
}
