import assert from "node:assert/strict";
import type { Scenario } from "../lib/scenario.js";

type Organization = { id: string; name: string; callerRecognition: string };
type Property = { id: string; name: string; phoneNumber: string | null };

const BOUND = "+15550104242";
const UNKNOWN = "00000000-0000-4000-8000-0000000000aa";

export const cliOrganization: Scenario = {
  name: "cli-organization",
  summary:
    "The local operator creates an organization and its first key, turns caller recognition on and off, and binds, moves and clears the number that rings a property, including at creation, through the image CLI, with every refusal pinned.",
  proves: [
    "cli.organization.create",
    "cli.organization.set-caller-recognition",
    "cli.property.set-phone",
  ],
  line: { kind: "legacy" },
  async run({ cell, world, observe }) {
    const home = world.orgId;
    const run = async (args: string[]) => {
      const { code, stdout, stderr } = await cell.cliResult(args);
      return { code, stdout: stdout.trim() ? JSON.parse(stdout) : null, stderr: stderr.trim() };
    };
    const ok = (stdout: unknown) => ({ code: 0, stdout, stderr: "" });
    const usage = (message: string) => ({ code: 2, stdout: null, stderr: `error: ${message}` });
    const notFound = (what: string) => ({
      code: 3,
      stdout: null,
      stderr: `error: ${what} not found`,
    });
    const as = async <T>(key: string, method: string, path: string, body?: unknown) => {
      const response = await fetch(`${cell.url}/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${key}`,
          host: "verify.invalid",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as T };
    };

    const created = await run(["org", "create", "--name", "Birch Lane Rentals"]);
    assert.deepEqual([created.code, created.stderr], [0, ""]);
    const other = created.stdout as { orgId: string; apiKey: string };
    assert.deepEqual(Object.keys(other).sort(), ["apiKey", "orgId"]);
    const otherOrg = await as<Organization>(other.apiKey, "GET", "/organization");
    assert.deepEqual(
      [otherOrg.status, otherOrg.body.id, otherOrg.body.name, otherOrg.body.callerRecognition],
      [200, other.orgId, "Birch Lane Rentals", "off"],
    );
    const createRefusals = {
      blank: await run(["org", "create", "--name", "   "]),
      missing: await run(["org", "create"]),
    };
    assert.deepEqual(createRefusals, {
      blank: usage("--name: Too small: expected string to have >=1 characters"),
      missing: usage("--name: Invalid input: expected string, received undefined"),
    });
    const adminProbe = await as<{ error: { code: string; message: string } }>(
      other.apiKey,
      "DELETE",
      `/leads/${UNKNOWN}`,
    );
    assert.deepEqual(adminProbe, {
      status: 404,
      body: { error: { code: "not_found", message: "lead not found" } },
    });
    const organizations = cell
      .query<{ name: string }>("select name from organizations order by name")
      .map(({ name }) => name);
    assert.deepEqual(organizations, ["Birch Lane Rentals", "Maple Court Homes"]);

    const recognition = {
      on: await run(["org", "set-caller-recognition", "--org", home, "--mode", "greet_first_name"]),
      afterOn: (await cell.api<Organization>("GET", "/organization")).callerRecognition,
      otherAfterOn: (await as<Organization>(other.apiKey, "GET", "/organization")).body
        .callerRecognition,
      off: await run(["org", "set-caller-recognition", "--org", home, "--mode", "off"]),
      afterOff: (await cell.api<Organization>("GET", "/organization")).callerRecognition,
      ambiguous: await run(["org", "set-caller-recognition", "--mode", "off"]),
      badMode: await run(["org", "set-caller-recognition", "--org", home, "--mode", "loud"]),
      unknownOrg: await run(["org", "set-caller-recognition", "--org", UNKNOWN, "--mode", "off"]),
    };
    assert.deepEqual(recognition, {
      on: ok({ orgId: home, callerRecognition: "greet_first_name" }),
      afterOn: "greet_first_name",
      otherAfterOn: "off",
      off: ok({ orgId: home, callerRecognition: "off" }),
      afterOff: "off",
      ambiguous: usage("more than one organization exists; pass --org <orgId>"),
      badMode: usage('--mode: Invalid option: expected one of "off"|"greet_first_name"'),
      unknownOrg: notFound(`organization ${UNKNOWN}`),
    });

    const annex = await cell.api<Property>("POST", "/properties", {
      name: "Maple Court Annex",
      address: "102 Maple Street, Springfield, IL 62701",
    });
    const foreign = await as<Property>(other.apiKey, "POST", "/properties", {
      name: "Birch Lane",
      address: "5 Birch Lane, Springfield, IL 62701",
    });
    assert.equal(foreign.status, 201);
    const phoneOf = async (id: string) =>
      (await cell.api<Property>("GET", `/properties/${id}`)).phoneNumber;
    const setPhone = (property: string, phone: string, ...extra: string[]) =>
      run([
        "property",
        "set-phone",
        "--org",
        home,
        "--property",
        property,
        "--phone",
        phone,
        ...extra,
      ]);
    const phone = {
      dryRun: await setPhone(world.propertyId, BOUND, "--dry-run"),
      afterDryRun: await phoneOf(world.propertyId),
      bind: await setPhone(world.propertyId, BOUND),
      afterBind: await phoneOf(world.propertyId),
      clearDryRun: await setPhone(world.propertyId, "none", "--dry-run"),
      foreignDryRun: await setPhone(foreign.body.id, "+15550104343", "--dry-run"),
      taken: await setPhone(annex.id, BOUND),
      takenAcrossOrganizations: await run([
        "property",
        "set-phone",
        "--org",
        other.orgId,
        "--property",
        foreign.body.id,
        "--phone",
        BOUND,
      ]),
      annexAfterTaken: await phoneOf(annex.id),
      foreign: await setPhone(foreign.body.id, "+15550104343"),
      unknown: await setPhone(UNKNOWN, "+15550104343"),
      malformed: await setPhone(world.propertyId, "555-0104"),
      clear: await setPhone(world.propertyId, "none"),
      afterClear: await phoneOf(world.propertyId),
      move: await setPhone(annex.id, BOUND),
      annexAfterMove: await phoneOf(annex.id),
    };
    const bound = (propertyId: string, phoneNumber: string | null) =>
      ok({ orgId: home, propertyId, phoneNumber });
    assert.deepEqual(phone, {
      dryRun: ok({
        dryRun: true,
        operation: "property.set-phone",
        plan: { property: { id: world.propertyId }, from: null, to: BOUND },
      }),
      afterDryRun: null,
      bind: bound(world.propertyId, BOUND),
      afterBind: BOUND,
      clearDryRun: ok({
        dryRun: true,
        operation: "property.set-phone",
        plan: { property: { id: world.propertyId }, from: BOUND, to: null },
      }),
      foreignDryRun: notFound("property"),
      taken: { code: 4, stdout: null, stderr: `error: ${BOUND} already rings another property` },
      takenAcrossOrganizations: {
        code: 4,
        stdout: null,
        stderr: `error: ${BOUND} already rings another property`,
      },
      annexAfterTaken: null,
      foreign: notFound("property"),
      unknown: notFound("property"),
      malformed: usage("--phone: must be E.164, e.g. +15551234567"),
      clear: bound(world.propertyId, null),
      afterClear: null,
      move: bound(annex.id, BOUND),
      annexAfterMove: BOUND,
    });
    const foreignAfter = await as<Property>(other.apiKey, "GET", `/properties/${foreign.body.id}`);
    assert.deepEqual([foreignAfter.status, foreignAfter.body.phoneNumber], [200, null]);

    const createWithPhone = (phone: string) =>
      run([
        "property",
        "create",
        "--org",
        home,
        "--name",
        "Maple Court Rear",
        "--address",
        "104 Maple Street, Springfield, IL 62701",
        "--phone",
        phone,
      ]);
    const rearPhones = async () =>
      (await cell.api<{ items: Property[] }>("GET", "/properties?limit=100")).items
        .filter((property) => property.name === "Maple Court Rear")
        .map((property) => property.phoneNumber);
    const createPhone = {
      taken: await createWithPhone(BOUND),
      malformed: await createWithPhone("555-0104"),
      afterRefusals: await rearPhones(),
      bind: await createWithPhone("+15550104444"),
      afterBind: await rearPhones(),
    };
    const rearId = (createPhone.bind.stdout as { propertyId?: string } | null)?.propertyId;
    assert.deepEqual(createPhone, {
      taken: { code: 4, stdout: null, stderr: `error: ${BOUND} already rings another property` },
      malformed: usage("--phone: must be E.164, e.g. +15551234567"),
      afterRefusals: [],
      bind: ok({
        propertyId: rearId,
        orgId: home,
        name: "Maple Court Rear",
        phoneNumber: "+15550104444",
        emergencyContactPhone: null,
        timezone: "America/New_York",
      }),
      afterBind: ["+15550104444"],
    });
    observe("cli", {
      otherOrg: otherOrg.body,
      createRefusals,
      adminProbe,
      organizations,
      recognition,
      phone,
      createPhone,
    });
  },
};
