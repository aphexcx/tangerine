import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

export const operationAudit: Scenario = {
  name: "operation-audit",
  summary:
    "The local audit trail distinguishes a confirmed widget key write, a rejected triage and an unresolved report.",
  proves: ["cli.audit.list"],
  line: { kind: "legacy" },
  env: {
    WEB_CHAT_ENABLED: "true",
    CONTROL_PLANE_BRIDGE_URL: "https://127.0.0.1:1/api/cell/lines",
    CONTROL_PLANE_BRIDGE_CREDENTIAL: `${randomUUID()}.${randomBytes(32).toString("base64url")}`,
  },
  async run({ cell, world, observe }) {
    const { id } = await cell.api<{ id: string }>("POST", "/widget-keys", {
      propertyId: world.propertyId,
      allowedOrigins: ["https://homes.example.com"],
      branding: {},
    });
    const post = (path: string, body: unknown) =>
      fetch(`${cell.url}/v1/${path}`, {
        method: "POST",
        headers: {
          host: PUBLIC_HOST,
          authorization: `Bearer ${cell.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const rejected = await post("triage", {
      propertyId: "00000000-0000-4000-8000-000000000001",
      text: "Synthetic request: faulty heater",
    });
    assert.equal(rejected.status, 422);
    await rejected.body?.cancel();
    const unresolved = await post("reports", {
      summary: "Synthetic rejection check",
      description: "The report receiver is unavailable",
      operation: "audit_list",
      requestIds: ["synthetic"],
      expected: "Success",
      actual: "Unavailable",
      severity: "degraded",
    });
    assert.equal(unresolved.status, 503);
    await unresolved.body?.cancel();
    const list = async (operation: string, ...filters: string[]) => {
      const reply = await cell.cli([
        "audit",
        "list",
        "--org",
        world.orgId,
        "--operation",
        operation,
        ...filters,
      ]);
      const { items } = JSON.parse(reply) as {
        items: Array<{
          orgId: string;
          outcome: string;
          statusCode: number | null;
          errorCode: string | null;
          targetIds: string[];
          detail: unknown;
        }>;
      };
      return items;
    };
    const success = await list("widgetKey.create", "--outcome", "ok");
    const failure = await list("triage.create");
    const pending = await list("reports.create", "--outcome", "pending");
    const allReports = await list("reports.create");
    assert.equal(success.length, 1);
    assert.equal(failure.length, 1);
    assert.deepEqual(success[0]?.targetIds, [id]);
    assert.deepEqual(failure[0]?.targetIds, ["00000000-0000-4000-8000-000000000001"]);
    assert.equal(pending.length, 1);
    assert.deepEqual(pending, allReports);
    const receipt = [...success, ...failure, ...pending].map(
      ({ orgId, outcome, statusCode, errorCode, detail }) => ({
        tenantMatches: orgId === world.orgId,
        outcome,
        statusCode,
        errorCode,
        detail,
      }),
    );
    assert.deepEqual(receipt, [
      { tenantMatches: true, outcome: "ok", statusCode: 201, errorCode: null, detail: null },
      {
        tenantMatches: true,
        outcome: "error",
        statusCode: 422,
        errorCode: "validation_error",
        detail: null,
      },
      { tenantMatches: true, outcome: "pending", statusCode: null, errorCode: null, detail: null },
    ]);
    assert.equal(
      cell.query<{ count: number }>("select count(*) as count from triages")[0]?.count,
      0,
    );
    observe("audit", receipt);
  },
};
