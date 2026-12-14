import type { Json } from "./server.js";

export const LINE_RESOURCE = "11111111-1111-4111-8111-111111111111";
export const OTHER_LINE_RESOURCE = "22222222-2222-4222-8222-222222222222";
const PREFIX = "/api/cell/lines";

type Reply = { status: number; body: Json };
type Scope = {
  orgId: unknown;
  propertyIds: unknown;
  scopes: unknown;
  idempotencyKey: unknown;
  keyId: unknown;
};

const ok = (body: Json): Reply => ({ status: 200, body });
const failed = (status: number, code: string): Reply => ({ status, body: { error: { code } } });

export function lineBridgeFixture(
  orgId: string,
  propertyId: string,
  bootstrapKeyId: string,
  scopedKeyId: string,
) {
  const lines = [
    { resourceId: LINE_RESOURCE, propertyId, phoneNumber: "+12025550115" },
    { resourceId: OTHER_LINE_RESOURCE, propertyId: null, phoneNumber: "+12025550116" },
  ];
  const runtime = { state: "unknown", line: null, unavailableDocuments: false };
  let version = 0;
  let draft: Json = null;
  let published: Json = null;
  let publishedRevision: Json = null;
  const replays = new Map<string, { raw: string; reply: Reply }>();
  const detail = () =>
    ok({
      resourceId: LINE_RESOURCE,
      version,
      draft,
      published,
      applied: null,
      appliedStatus: "unknown",
      runtime,
    });

  return (method: string, target: string, scope: Scope, raw: string): Reply => {
    const url = new URL(target, "https://fakes");
    const path = url.pathname.slice(PREFIX.length);
    if (scope.orgId !== orgId) return failed(404, "not_found");
    const unrestricted = scope.keyId === bootstrapKeyId && scope.propertyIds === null;
    const scoped =
      scope.keyId === scopedKeyId &&
      Array.isArray(scope.propertyIds) &&
      scope.propertyIds.length === 1 &&
      scope.propertyIds[0] === propertyId;
    if (
      (!unrestricted && !scoped) ||
      !Array.isArray(scope.scopes) ||
      scope.scopes.length !== 3 ||
      !["read", "write", "admin"].every((permission) =>
        (scope.scopes as unknown[]).includes(permission),
      )
    )
      return failed(403, "forbidden");
    const accessible = unrestricted
      ? lines
      : lines.filter((line) => line.propertyId === propertyId);
    if (method === "GET" && path === "") {
      const limit = Number(url.searchParams.get("limit"));
      const cursor = url.searchParams.get("cursor");
      const offset = cursor === null ? 0 : cursor === "next+page" ? 1 : -1;
      if (!Number.isInteger(limit) || limit < 1 || offset < 0)
        return failed(400, "invalid_request");
      return ok({
        lines: accessible.slice(offset, offset + limit),
        nextCursor: offset + limit < accessible.length ? "next+page" : null,
      });
    }
    const [, id, action, extra] = path.split("/");
    if (extra !== undefined || url.search || path === `/${id}/`)
      return failed(400, "invalid_request");
    if (id !== LINE_RESOURCE || !accessible.some((line) => line.resourceId === id))
      return failed(404, "not_found");
    if (method === "GET" && action === undefined) return detail();
    if (method === "GET" && action === "applied")
      return ok({
        resourceId: LINE_RESOURCE,
        publishedRevision,
        applied: null,
        appliedStatus: "unknown",
        runtime,
      });
    if ((method !== "PUT" || action !== "draft") && (method !== "POST" || action !== "publish"))
      return failed(400, "invalid_request");
    if (typeof scope.keyId !== "string" || typeof scope.idempotencyKey !== "string")
      return failed(400, "invalid_request");
    const key = JSON.stringify([scope.keyId, method, path, scope.idempotencyKey]);
    const prior = replays.get(key);
    if (prior) return prior.raw === raw ? prior.reply : failed(409, "conflict");
    let body: { expectedVersion?: unknown; line?: Json } | null;
    try {
      body = JSON.parse(raw);
    } catch {
      return failed(400, "invalid_request");
    }
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      typeof body.expectedVersion !== "number"
    )
      return failed(400, "invalid_request");
    if (body.expectedVersion !== version) return failed(409, "conflict");
    if (method === "PUT") {
      if (
        !body.line ||
        typeof body.line !== "object" ||
        Array.isArray(body.line) ||
        body.line.propertyId !== propertyId
      )
        return failed(422, "validation_failed");
      draft = body.line;
    } else {
      if (!draft || typeof draft !== "object" || Array.isArray(draft))
        return failed(409, "conflict");
      published = draft;
      publishedRevision = draft.revision ?? null;
    }
    version++;
    const reply = detail();
    replays.set(key, { raw, reply });
    return reply;
  };
}
