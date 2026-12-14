import { pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { CallStore } from "../calls/store.js";
import { loadDatabasePath } from "../config.js";
import { createDb } from "../db/client.js";
import { triages, workOrders } from "../db/schema.js";
import { RetellClient } from "./client.js";

export async function checkCall(args: string[], env = process.env): Promise<void> {
  const [flag, id, ...extra] = args;
  if (flag !== "--call-id" || !id || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || extra.length)
    throw new Error("Usage: check-call.ts --call-id CALL_ID");
  if (!env.RETELL_API_KEY) throw new Error("RETELL_API_KEY is required");
  const remote = await new RetellClient(env.RETELL_API_KEY).getCall(id);
  const { db, sqlite } = createDb(loadDatabasePath(env));
  try {
    const store = new CallStore(db);
    const local = await store.findByProviderId("retell", id);
    if (!local) throw new Error("Call is not recorded in this database");
    const turns = await store.listTurns(local.id);
    const orders = await db
      .select({ id: workOrders.id })
      .from(workOrders)
      .where(eq(workOrders.callId, local.id));
    const results = await db
      .select({ id: triages.id })
      .from(triages)
      .where(eq(triages.callId, local.id));
    console.log(
      JSON.stringify(
        {
          callId: local.id,
          provider: "retell",
          providerCallId: id,
          propertyId: local.propertyId,
          remoteStatus: remote.call_status,
          localStatus: local.status,
          triageStatus: local.triageStatus,
          remoteSpokenTurns: remote.transcript_object?.length ?? null,
          localSpokenTurns: turns.filter((t) => t.role === "caller" || t.role === "agent").length,
          toolTurns: turns.filter((t) => t.role === "tool").length,
          workOrders: orders.map((o) => o.id),
          triages: results.map((t) => t.id),
        },
        null,
        2,
      ),
    );
  } finally {
    sqlite.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkCall(process.argv.slice(2)).catch(() => {
    console.error(
      "Read-only call check failed. Verify the call ID, API access and database configuration.",
    );
    process.exitCode = 1;
  });
}
