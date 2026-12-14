import { createHash } from "node:crypto";
import { z } from "@hono/zod-openapi";
import { and, eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { auditLog, serviceIssuances } from "../db/schema.js";
import type { Deps } from "../deps.js";
import { operationById } from "../operations/registry.js";
import { refuseUnhonoredKey, runOperation } from "../operations/run.js";
import type { Operation } from "../operations/types.js";
import type { Env } from "./app.js";
import { apiKeyAuth } from "./auth.js";
import { ApiError, forbidden, invalidInput } from "./errors.js";
import { managedWrite, withManagedWriteDeadline } from "./managed-write.js";
import { PropertyIdList } from "./schemas.js";

const createBody = z
  .object({
    name: z.string().trim().min(1),
    scopes: z
      .array(z.enum(["read", "write", "admin"]))
      .min(1)
      .optional(),
    expiresAt: z.string().datetime({ offset: true }).optional(),
    propertyIds: PropertyIdList.optional(),
  })
  .strict();

export function managedApiKeyRoutes(deps: Deps): Hono<Env> {
  const router = new Hono<Env>();
  const dispatched = new WeakSet<Request>();
  router.use("*", apiKeyAuth(deps.db, "managed-private"));
  router.use("*", async (c, next) => {
    let failure: unknown;
    try {
      await next();
    } catch (err) {
      failure = err;
    }
    const status = failure instanceof ApiError ? failure.status : failure ? 500 : c.res.status;
    if ((status < 400 && !failure) || dispatched.has(c.req.raw)) {
      if (failure) throw failure;
      return;
    }
    try {
      await deps.db.insert(auditLog).values({
        orgId: c.get("orgId"),
        surface: "http",
        principal: c.get("apiKeyId"),
        keyId: c.get("apiKeyId"),
        operationId: `apikey.${c.req.method === "GET" ? "list" : c.req.method === "POST" ? "create" : "revoke"}`,
        risk: "credential",
        targetIds: [],
        outcome: "error",
        statusCode: status,
        requestId: c.get("requestId") ?? null,
      });
    } catch {
      deps.log.error("managed API key rejection audit failed");
    }
    if (failure) throw failure;
  });

  async function execute(c: Context<Env>, id: string, input: unknown) {
    const original = operationById(id);
    if (!original) throw new Error(`missing operation ${id}`);
    refuseUnhonoredKey(original, c.req.header("idempotency-key"));
    if (c.get("propertyIds") !== null) throw forbidden("An organization-wide key is required");
    const op: Operation = {
      ...original,
      localOnly: false,
      scope: original.risk === "read" ? "read" : "write",
      run: async (ctx, input) => {
        if (id === "apikey.revoke") {
          const keyId = (input as { id: string }).id;
          const [serviceKey] = await ctx.db
            .select({ keyId: serviceIssuances.keyId })
            .from(serviceIssuances)
            .where(
              and(eq(serviceIssuances.orgId, ctx.actor.orgId), eq(serviceIssuances.keyId, keyId)),
            )
            .limit(1);
          if (serviceKey) throw forbidden("Managed service keys cannot be revoked here");
        }
        const result = await original.run(ctx, input);
        if (id !== "apikey.list") return result;
        const serviceKeys = await ctx.db
          .select({ keyId: serviceIssuances.keyId })
          .from(serviceIssuances)
          .where(eq(serviceIssuances.orgId, ctx.actor.orgId));
        const hidden = new Set(serviceKeys.map((key) => key.keyId));
        const list = result as { items: { id: string }[] };
        return { items: list.items.filter((key) => !hidden.has(key.id)) };
      },
    };
    const deadline = op.risk === "read" ? undefined : await managedWrite(c, deps, op);
    const parsed = op.input.safeParse(input);
    if (!parsed.success)
      throw new ApiError(422, "validation_error", "invalid input", parsed.error.issues);
    dispatched.add(c.req.raw);
    const result = await withManagedWriteDeadline(deadline, () =>
      runOperation(op, input, {
        db: deps.db,
        config: deps.config,
        log: deps.log,
        services: { triage: deps.triage, metrics: deps.metrics, pmsRegistry: deps.pmsRegistry },
        actor: {
          surface: "http",
          orgId: c.get("orgId"),
          keyId: c.get("apiKeyId"),
          scopes: c.get("scopes"),
          propertyIds: c.get("propertyIds"),
          requestId: c.get("requestId"),
          ip: c.req.header("x-forwarded-for") ?? undefined,
        },
        requestId: c.get("requestId"),
      }),
    );
    c.header("Cache-Control", "no-store");
    return c.json(result.body, id === "apikey.create" ? 201 : 200);
  }

  router.get("/api-keys", (c) => execute(c, "apikey.list", {}));
  router.post("/api-keys", async (c) => {
    const create = operationById("apikey.create");
    if (!create) throw new Error("missing operation apikey.create");
    refuseUnhonoredKey(create, c.req.header("idempotency-key"));
    const raw = await c.req.text();
    c.set("managedBodyHash", createHash("sha256").update(raw).digest("hex"));
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new ApiError(422, "validation_error", "invalid json");
    }
    const parsed = createBody.safeParse(value);
    if (!parsed.success) throw invalidInput("json", parsed.error.issues);
    const { expiresAt, propertyIds, ...input } = parsed.data;
    return execute(c, "apikey.create", {
      ...input,
      "expires-at": expiresAt,
      "property-ids": propertyIds,
    });
  });
  router.delete("/api-keys/:id", async (c) => {
    const raw = await c.req.text();
    c.set("managedBodyHash", createHash("sha256").update(raw).digest("hex"));
    return execute(c, "apikey.revoke", { id: c.req.param("id") });
  });
  return router;
}
