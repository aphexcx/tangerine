import { OpenAPIHono } from "@hono/zod-openapi";
import { sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import type { Deps } from "../../deps.js";
import { bridgeConfigured } from "../../operations/control-plane-bridge.js";
import { buildInfo } from "../../version.js";
import type { Env } from "../app.js";

const SCALAR_CDN =
  "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.25.0/dist/browser/standalone.js";
const SCALAR_INTEGRITY = "sha384-aYYa3Qxeo6+Z48D3AmUywxDcZRSrJHutGAgpJiBtkiofix52Px1F0p8tFptEbnNX";

const DOCS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Tangerine API</title>
  </head>
  <body>
    <script id="api-reference" data-url="/openapi.json"></script>
    <script src="${SCALAR_CDN}" integrity="${SCALAR_INTEGRITY}" crossorigin="anonymous"></script>
  </body>
</html>
`;

export async function databaseReady(db: Db): Promise<{ ok: true } | { ok: false; error: unknown }> {
  try {
    await db.get(sql`select 1`);
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

export function systemRoutes(deps: Deps): OpenAPIHono<Env> {
  const log = deps.log.child({ module: "http.system" });
  const router = new OpenAPIHono<Env>();

  router.get("/healthz", (c) => c.json({ status: "ok" }, 200));

  router.get("/readyz", async (c) => {
    const probe = await databaseReady(deps.db);
    if (probe.ok) return c.json({ status: "ok" }, 200);
    log.warn({ err: probe.error }, "readiness check failed: database unreachable");
    return c.json({ status: "degraded" }, 503);
  });

  router.get("/version", (c) => c.json(buildInfo(deps.config), 200));

  router.get("/metrics", async (c) => {
    const prometheus = deps.telemetry?.prometheus;
    if (!prometheus) return c.notFound();
    const { body, contentType } = await prometheus.scrape();
    return c.body(body, 200, { "content-type": contentType });
  });

  router.get("/docs", (c) => c.html(DOCS_HTML));
  router.get("/llms.txt", (c) =>
    c.text(
      `# Tangerine API\n\nUse the API and MCP with an API key. See openapi.json for the routes available here.\n\n## Leads\n\nUse /v1/leads and /v1/leads/{id} or the lead_list, lead_get, lead_create, lead_update, lead_add_note and lead_delete MCP tools. Read scope lists and reads, write scope creates, updates and adds notes, and admin scope deletes.\n\n## Engineering reports\n\nWhen an error or surprising behavior cannot be resolved, use reports_create or POST /v1/reports. Include request IDs and omit personal data, transcripts, request bodies and secrets. Continue helping the user while engineering investigates; use reports_get to check status. Without the control plane, report issues at https://github.com/madebywelch/tangerine/issues.\n${bridgeConfigured(deps.config) ? "\n## Line setup\n\nList lines with GET /v1/lines or lines_list, then read a line with GET /v1/lines/{id} or lines_get. Save a complete draft with PUT /v1/lines/{id}/draft or lines_save_draft. Publish with POST /v1/lines/{id}/publish or lines_publish. Writes require the current expectedVersion and a unique Idempotency-Key (idempotencyKey in MCP). Publish is acceptance, not proof of application. Check GET /v1/lines/{id}/applied or lines_get_applied afterward. Read scope is required to read; admin scope is required to write. Property-restricted keys cannot see unbound lines.\n" : ""}`,
    ),
  );

  return router;
}
