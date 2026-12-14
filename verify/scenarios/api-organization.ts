import assert from "node:assert/strict";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type Organization = {
  id: string;
  name: string;
  callerRecognition: string;
  recordingDisclosureEnabled: boolean;
  recordingDisclosureText: string | null;
  createdAt: string;
};

type OrganizationRow = {
  id: string;
  name: string;
  caller_recognition: string;
  recording_disclosure_enabled: number;
  recording_disclosure_text: string | null;
};

export const apiOrganization: Scenario = {
  name: "api-organization",
  summary:
    "An operator reads and updates organization settings through HTTP and MCP; each change is stored for that tenant only, and an empty update is rejected.",
  proves: [
    "api.organization.get",
    "mcp.organization.get",
    "api.organization.update",
    "mcp.organization.update",
  ],
  line: { kind: "legacy" },
  async run({ cell, world, observe }) {
    const other = JSON.parse(await cell.cli(["org", "create", "--name", "Birch Lane Rentals"])) as {
      orgId: string;
      apiKey: string;
    };
    const rows = () =>
      cell.query<OrganizationRow>(
        "select id, name, caller_recognition, recording_disclosure_enabled, recording_disclosure_text from organizations order by name",
      );
    const stored = (id: string) => {
      const row = rows().find((r) => r.id === id);
      assert.ok(row, `organization ${id} is stored`);
      return {
        id: row.id,
        name: row.name,
        callerRecognition: row.caller_recognition,
        recordingDisclosureEnabled: row.recording_disclosure_enabled === 1,
        recordingDisclosureText: row.recording_disclosure_text,
      };
    };
    const settings = ({ createdAt: _, ...rest }: Organization) => rest;
    const untouched = stored(other.orgId);

    const initial = await cell.api<Organization>("GET", "/organization");
    assert.deepEqual(settings(initial), stored(world.orgId));
    assert.deepEqual(await cell.mcp<Organization>("organization_get", {}), initial);

    const viaApi = await cell.api<Organization>("PATCH", "/organization", {
      name: "Renamed Holdings",
      callerRecognition: "greet_first_name",
      recordingDisclosureEnabled: true,
      recordingDisclosureText: "This call is recorded for quality.",
    });
    assert.deepEqual(settings(viaApi), stored(world.orgId));
    assert.equal(viaApi.name, initial.name);
    assert.deepEqual(await cell.mcp<Organization>("organization_get", {}), viaApi);

    const viaMcp = await cell.mcp<Organization>("organization_update", {
      recordingDisclosureEnabled: false,
      recordingDisclosureText: null,
    });
    assert.deepEqual(settings(viaMcp), stored(world.orgId));
    assert.deepEqual(await cell.api<Organization>("GET", "/organization"), viaMcp);

    const empty = await fetch(`${cell.url}/v1/organization`, {
      method: "PATCH",
      headers: {
        host: PUBLIC_HOST,
        authorization: `Bearer ${cell.apiKey}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    assert.equal(empty.status, 422);
    await empty.body?.cancel();
    const mcpEmpty = await cell.mcpRejection("organization_update", {});
    assert.deepEqual(mcpEmpty, {
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: [""],
    });
    assert.deepEqual(stored(world.orgId), settings(viaMcp));

    const otherView = await fetch(`${cell.url}/v1/organization`, {
      headers: { host: PUBLIC_HOST, authorization: `Bearer ${other.apiKey}` },
    });
    assert.equal(otherView.status, 200);
    const otherOrganization = (await otherView.json()) as Organization;
    assert.deepEqual(settings(otherOrganization), untouched);
    assert.deepEqual(stored(other.orgId), untouched);
    const otherMcp = await cell.mcp<Organization>("organization_get", {}, other.apiKey);
    assert.deepEqual(otherMcp, otherOrganization);
    assert.equal(rows().length, 2);

    const view = ({ id, ...rest }: ReturnType<typeof settings>) => ({
      tenant: id === world.orgId ? "operator" : id === other.orgId ? "other" : "unknown",
      ...rest,
    });
    observe("organization", {
      initial: view(settings(initial)),
      afterApi: view(settings(viaApi)),
      afterMcp: view(settings(viaMcp)),
      emptyUpdateStatus: empty.status,
      mcpEmptyUpdate: mcpEmpty,
      other: view(settings(otherOrganization)),
      otherMcp: view(settings(otherMcp)),
    });
  },
};
