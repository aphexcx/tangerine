import { once } from "node:events";
import { z } from "@hono/zod-openapi";
import { followEvents, readCursorFile } from "../../events/follow.js";
import { eventToJson, latestEventSeq, listEvents } from "../../events/store.js";
import { EventList, EventListQuery } from "../../http/schemas.js";
import { defineOperation, type Operation } from "../types.js";

const FollowFlags = z.object({
  after: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).optional(),
  "cursor-file": z.string().trim().min(1).optional(),
});

export const eventOperations: Operation[] = [
  defineOperation({
    id: "event.list",
    propertyScope: "refused",
    summary: "List events after a cursor, oldest first",
    risk: "read",
    http: {
      method: "get",
      path: "/events",
      tags: ["events"],
      query: EventListQuery,
      description: "Events with a `seq` greater than `after`, oldest first",
      errors: [400, 401, 422],
    },
    cli: ["events", "list"],
    output: EventList,
    handler: async (ctx, input) => {
      const { items, nextCursor } = await listEvents(ctx.db, ctx.actor.orgId, {
        after: input.after,
        limit: input.limit,
      });
      return { items: items.map(eventToJson), nextCursor };
    },
  }),

  defineOperation({
    id: "event.follow",
    propertyScope: "refused",
    summary: "Print new events as they arrive, remembering the cursor in a file",
    risk: "read",
    mcp: false,
    localOnly: true,
    cli: ["events", "follow"],
    flags: FollowFlags,
    handler: async (ctx, input) => {
      const remembered = input["cursor-file"] ? readCursorFile(input["cursor-file"]) : null;
      const start =
        remembered !== null
          ? Math.max(remembered, input.after ?? 0)
          : (input.after ?? (await latestEventSeq(ctx.db, ctx.actor.orgId)));
      const controller = new AbortController();
      let interrupted = false;
      const stop = () => controller.abort();
      const interrupt = () => {
        interrupted = true;
        controller.abort();
      };
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", stop);
      try {
        const result = await followEvents({
          db: ctx.db,
          orgId: ctx.actor.orgId,
          after: start,
          limit: input.limit,
          cursorFile: input["cursor-file"],
          signal: controller.signal,
          write: async (event) => {
            if (!process.stdout.write(`${JSON.stringify(eventToJson(event))}\n`)) {
              await once(process.stdout, "drain");
            }
          },
        });
        return { cursor: result.cursor, followed: result.followed, interrupted };
      } finally {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", stop);
      }
    },
  }),
];
