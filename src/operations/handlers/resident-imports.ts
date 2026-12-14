import { createHash } from "node:crypto";
import { z } from "@hono/zod-openapi";
import { and, eq, inArray, or } from "drizzle-orm";
import {
  properties,
  residentImportRows,
  residentPhones,
  residents,
  units,
} from "../../db/schema.js";
import { ApiError, conflict } from "../../http/errors.js";
import { Phone } from "../../http/schemas.js";
import { type Event, rowState, transition } from "../resident-import-lifecycle.js";
import { type Actor, defineOperation, type Operation } from "../types.js";

const Params = z.object({ importId: z.uuid() });
const Row = z
  .object({
    rowKey: z.string().min(1).max(200),
    propertyId: z.uuid(),
    unitId: z.uuid(),
    name: z.string().trim().min(1).max(200),
    phone: Phone,
    email: z.email().nullable().optional(),
  })
  .strict();
const Body = z
  .object({ rows: z.array(Row).min(1).max(100) })
  .strict()
  .refine(({ rows }) => new Set(rows.map((row) => row.rowKey)).size === rows.length, {
    message: "row keys must be unique within a request",
  });
const Result = z.object({
  rowKey: z.string(),
  status: z.enum(["created", "matched", "failed"]),
  residentId: z.uuid().nullable(),
  error: z.string().nullable(),
  allowedEvents: z.array(z.enum(["retry", "replay"])),
  refusalReason: z
    .object({ code: z.enum(["write_unavailable", "import_redacted"]), message: z.string() })
    .nullable(),
});
const Results = z.object({ items: z.array(Result) });
const ImportResults = Results.extend({ redacted: z.boolean() });

function resultFor(
  row: {
    rowKey: string;
    status: string;
    residentId: string | null;
    error: string | null;
    requestHash: string;
  },
  actor: Actor,
  redacted: boolean,
) {
  const unavailable = actor.propertyIds !== null || !actor.scopes.includes("write");
  const refusalReason = unavailable
    ? {
        code: "write_unavailable",
        message: "An organization-wide key with write scope is required.",
      }
    : redacted
      ? { code: "import_redacted", message: "This import was redacted. Start a new import." }
      : null;
  return Result.parse({
    ...row,
    allowedEvents: refusalReason ? [] : [row.status === "failed" ? "retry" : "replay"],
    refusalReason,
  });
}

export const residentImportOperations: Operation[] = [
  defineOperation({
    id: "resident-import.rows",
    propertyScope: "refused",
    summary: "Import parsed resident rows",
    risk: "write",
    notIdempotent: "row-keys",
    redact: ["rows"],
    http: {
      method: "post",
      path: "/resident-imports/{importId}/rows",
      tags: ["residents"],
      params: Params,
      body: Body,
      description: "Import results",
      errors: [401, 409, 422],
    },
    output: Results,
    validate: Body,
    handler: async (ctx, input) => {
      const orgId = ctx.actor.orgId;
      const existing = await ctx.db
        .select()
        .from(residentImportRows)
        .where(
          and(eq(residentImportRows.orgId, orgId), eq(residentImportRows.importId, input.importId)),
        );
      if (existing.some((row) => row.requestHash === "redacted"))
        throw new ApiError(409, "import_redacted", "This import was redacted. Start a new import.");
      const known = new Map(existing.map((row) => [row.rowKey, row]));
      if (new Set([...known.keys(), ...input.rows.map((row) => row.rowKey)]).size > 1000)
        throw conflict("import exceeds 1000 rows");
      const items: z.infer<typeof Result>[] = [];
      for (const row of input.rows) {
        const hash = createHash("sha256")
          .update(
            JSON.stringify([row.propertyId, row.unitId, row.name, row.phone, row.email ?? null]),
          )
          .digest("hex");
        const previous = known.get(row.rowKey);
        if (previous && previous.requestHash !== hash)
          throw conflict("row key was already used for different data");
        if (previous && previous.status !== "failed") {
          items.push(resultFor(previous, ctx.actor, false));
          continue;
        }
        let status: "created" | "matched" | "failed" = "failed";
        let residentId: string | null = null;
        let error: string | null = null;
        const unit = await ctx.db
          .select({ id: units.id })
          .from(units)
          .innerJoin(properties, eq(units.propertyId, properties.id))
          .where(
            and(
              eq(units.id, row.unitId),
              eq(properties.id, row.propertyId),
              eq(properties.orgId, orgId),
            ),
          );
        if (!unit.length) {
          error = "property or unit not found in organization";
        } else {
          const phones = await ctx.db
            .select({ residentId: residentPhones.residentId })
            .from(residentPhones)
            .where(and(eq(residentPhones.orgId, orgId), eq(residentPhones.e164, row.phone)));
          const ids = [...new Set(phones.map((phone) => phone.residentId))];
          const matches = ids.length
            ? await ctx.db
                .select()
                .from(residents)
                .where(and(eq(residents.orgId, orgId), inArray(residents.id, ids)))
            : [];
          if (matches.length > 1) error = "phone matches multiple residents";
          else if (matches.length === 1) {
            const match = matches[0];
            if (
              !match ||
              match.unitId !== row.unitId ||
              match.name !== row.name ||
              (row.email != null && match.email !== row.email)
            )
              error = "phone matches a resident with conflicting details";
            else {
              status = "matched";
              residentId = match.id;
            }
          } else {
            const [created] = await ctx.db
              .insert(residents)
              .values({
                orgId,
                unitId: row.unitId,
                name: row.name,
                phone: row.phone,
                email: row.email ?? null,
              })
              .returning({ id: residents.id });
            if (!created) throw new Error("resident insert returned no row");
            status = "created";
            residentId = created.id;
          }
        }
        const result = { rowKey: row.rowKey, status, residentId, error };
        const from = previous ? rowState(previous.status, previous.requestHash) : "absent";
        const event: Event =
          status === "created"
            ? "recordCreated"
            : status === "matched"
              ? "recordMatched"
              : "recordFailed";
        const decision = transition(from, event);
        if (!decision.ok) throw conflict(decision.reason.message);
        const written = previous
          ? await ctx.db
              .update(residentImportRows)
              .set({ propertyId: row.propertyId, status, residentId, error })
              .where(
                and(
                  eq(residentImportRows.orgId, orgId),
                  eq(residentImportRows.importId, input.importId),
                  eq(residentImportRows.rowKey, row.rowKey),
                  eq(residentImportRows.status, previous.status),
                  eq(residentImportRows.requestHash, hash),
                ),
              )
              .returning({ rowKey: residentImportRows.rowKey })
          : await ctx.db
              .insert(residentImportRows)
              .values({
                orgId,
                importId: input.importId,
                propertyId: row.propertyId,
                requestHash: hash,
                ...result,
              })
              .onConflictDoNothing()
              .returning({ rowKey: residentImportRows.rowKey });
        if (!written.length) throw conflict("resident import row changed");
        ctx.residentImportTransitions.push({ id: input.importId, from, event, to: decision.to });
        items.push(resultFor({ ...result, requestHash: hash }, ctx.actor, false));
      }
      return { items };
    },
  }),
  defineOperation({
    id: "resident-import.get",
    propertyScope: "handler",
    summary: "Read durable resident import results",
    risk: "read",
    unpaginated: true,
    http: {
      method: "get",
      path: "/resident-imports/{importId}",
      tags: ["residents"],
      params: Params,
      description: "Import results",
      errors: [401, 422],
    },
    output: ImportResults,
    handler: async (ctx, input) => {
      const rows = await ctx.db
        .select()
        .from(residentImportRows)
        .where(
          and(
            eq(residentImportRows.orgId, ctx.actor.orgId),
            eq(residentImportRows.importId, input.importId),
            ctx.actor.propertyIds === null
              ? undefined
              : inArray(residentImportRows.propertyId, [...ctx.actor.propertyIds]),
            ctx.actor.propertyIds === null
              ? undefined
              : or(
                  eq(residentImportRows.requestHash, "redacted"),
                  inArray(
                    residentImportRows.residentId,
                    ctx.db
                      .select({ id: residents.id })
                      .from(residents)
                      .innerJoin(units, eq(residents.unitId, units.id))
                      .where(
                        and(
                          eq(residents.orgId, ctx.actor.orgId),
                          inArray(units.propertyId, [...ctx.actor.propertyIds]),
                        ),
                      ),
                  ),
                ),
          ),
        );
      const redacted = rows.some((row) => row.requestHash === "redacted");
      return {
        items: rows.map((row) => resultFor(row, ctx.actor, redacted)),
        redacted,
      };
    },
  }),
];
