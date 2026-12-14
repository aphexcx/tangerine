import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { eq, sql } from "drizzle-orm";
import pino from "pino";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.js";
import { apiKeys, auditLog, organizations, properties } from "../../src/db/schema.js";
import type { Deps } from "../../src/deps.js";
import { systemRoutes } from "../../src/http/routes/system.js";
import { OPERATIONS } from "../../src/operations/registry.js";
import { cliWords } from "../../src/operations/types.js";
import { ClaudeTriageRunner } from "../../src/triage/runner.js";
import { seedOrg, TEST_DATABASE_PATH, testDb, truncateAll } from "./db.js";

const { runMcpServer } = vi.hoisted(() => ({ runMcpServer: vi.fn(async () => {}) }));
vi.mock("../../src/mcp/index.js", () => ({ runMcpServer }));

const { db, sqlite } = testDb();
afterAll(() => sqlite.close());

const ENV = {
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://localhost:3000",
  TANGERINE_DB_PATH: TEST_DATABASE_PATH,
  ANTHROPIC_API_KEY: "test",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test",
};

beforeEach(async () => {
  await truncateAll(db);
  for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
});
afterEach(() => vi.unstubAllEnvs());

async function run(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const capture = (sink: string[]) =>
    ((chunk: string | Uint8Array) => {
      sink.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capture(out));
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(capture(err));
  try {
    const code = await main(argv);
    return { code, stdout: out.join(""), stderr: err.join("") };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

const phoneOf = async (propertyId: string) =>
  (await db.select().from(properties).where(eq(properties.id, propertyId)))[0]?.phoneNumber;

describe("property set-phone", () => {
  it("binds, refuses a number another property rings, scopes to the org, and clears", async () => {
    const a = await seedOrg(db, { phoneNumber: "+15550001000" });
    const b = await seedOrg(db, { phoneNumber: null, name: "Other" });

    const bound = await run([
      "property",
      "set-phone",
      "--org",
      b.orgId,
      "--property",
      b.propertyId,
      "--phone",
      "+15550002000",
    ]);
    expect(bound.code).toBe(0);
    expect(JSON.parse(bound.stdout)).toEqual({
      propertyId: b.propertyId,
      orgId: b.orgId,
      phoneNumber: "+15550002000",
    });
    expect(await phoneOf(b.propertyId)).toBe("+15550002000");

    const taken = await run([
      "property",
      "set-phone",
      "--org",
      a.orgId,
      "--property",
      a.propertyId,
      "--phone",
      "+15550002000",
    ]);
    expect(taken.code).toBe(4);
    expect(taken.stderr).toContain("already rings another property");
    expect(await phoneOf(a.propertyId)).toBe("+15550001000");

    const foreign = await run([
      "property",
      "set-phone",
      "--org",
      a.orgId,
      "--property",
      b.propertyId,
      "--phone",
      "+15550003000",
    ]);
    expect(foreign.code).toBe(3);
    expect(foreign.stderr).toContain("property not found");
    expect(await phoneOf(b.propertyId)).toBe("+15550002000");

    const invalid = await run([
      "property",
      "set-phone",
      "--org",
      b.orgId,
      "--property",
      b.propertyId,
      "--phone",
      "5550002000",
    ]);
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toContain("--phone");

    const cleared = await run([
      "property",
      "set-phone",
      "--org",
      b.orgId,
      "--property",
      b.propertyId,
      "--phone",
      "none",
    ]);
    expect(cleared.code).toBe(0);
    expect(JSON.parse(cleared.stdout).phoneNumber).toBeNull();
    expect(await phoneOf(b.propertyId)).toBeNull();
  });
});

describe("property create --phone", () => {
  const create = (orgId: string, name: string, phone: string) =>
    run([
      "property",
      "create",
      "--org",
      orgId,
      "--name",
      name,
      "--address",
      "7 Cedar St",
      "--phone",
      phone,
    ]);
  const setPhone = (orgId: string, propertyId: string, phone: string) =>
    run(["property", "set-phone", "--org", orgId, "--property", propertyId, "--phone", phone]);
  const propertiesOf = async (orgId: string) =>
    (await db.select().from(properties).where(eq(properties.orgId, orgId))).map((row) => row.name);

  it("binds the number through the same path as set-phone", async () => {
    const { orgId } = await seedOrg(db, { phoneNumber: null });

    const created = await create(orgId, "Cedar", "+15550004000");
    expect(created.code).toBe(0);
    const body = JSON.parse(created.stdout);
    expect(body).toMatchObject({ orgId, name: "Cedar", phoneNumber: "+15550004000" });
    expect(await phoneOf(body.propertyId)).toBe("+15550004000");
  });

  it("refuses a taken or malformed number exactly as set-phone does and leaves no property behind", async () => {
    const a = await seedOrg(db, { phoneNumber: "+15550001000" });
    const b = await seedOrg(db, { phoneNumber: null, name: "Other" });

    const takenBySetPhone = await setPhone(b.orgId, b.propertyId, "+15550001000");
    const takenByCreate = await create(b.orgId, "Cedar", "+15550001000");
    expect(takenBySetPhone.code).toBe(4);
    expect(takenByCreate).toEqual(takenBySetPhone);

    const malformedBySetPhone = await setPhone(b.orgId, b.propertyId, "555-0104");
    const malformedByCreate = await create(b.orgId, "Cedar", "555-0104");
    expect(malformedBySetPhone.code).toBe(2);
    expect(malformedByCreate).toEqual(malformedBySetPhone);

    expect(await propertiesOf(b.orgId)).toEqual(["Maple Court"]);
    expect(await phoneOf(a.propertyId)).toBe("+15550001000");
  });
});

describe("cli output streams", () => {
  it("prints only the result on stdout and sends verbose logs to stderr", async () => {
    const { orgId } = await seedOrg(db);
    const { stdout, stderr } = await promisify(execFile)(
      "node_modules/.bin/tsx",
      [
        "src/cli.ts",
        "property",
        "create",
        "--org",
        orgId,
        "--name",
        "Elm",
        "--address",
        "2 Elm St",
        "--verbose",
      ],
      { env: { ...process.env, ...ENV } },
    );
    expect(JSON.parse(stdout)).toMatchObject({ orgId, name: "Elm", address: "2 Elm St" });
    expect(stderr).toContain("property created");
  });

  it("runs when it is started through a symlink to its file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tangerine-cli-link-"));
    try {
      const link = join(dir, "tangerine.ts");
      symlinkSync(resolve("src/cli.ts"), link);
      const { stdout } = await promisify(execFile)("node_modules/.bin/tsx", [link, "schema"], {
        env: { ...process.env, ...ENV },
        maxBuffer: 16 * 1024 * 1024,
      });
      expect(JSON.parse(stdout)).toMatchObject({ schemaVersion: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prints a database error without the values the query bound", async () => {
    const { orgId } = await seedOrg(db);
    const result = await run([
      "property",
      "create",
      "--org",
      orgId,
      "--name",
      "Private Resident\u0000",
      "--address",
      "9 Hidden Lane",
    ]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("(22021)");
    expect(result.stderr).not.toContain("Private Resident");
    expect(result.stderr).not.toContain("9 Hidden Lane");
  });
});

describe("org create", () => {
  it("leaves no organization behind when its first key cannot be stored", async () => {
    await db.run(
      sql`create trigger refuse_api_key before insert on api_keys begin select raise(abort, 'key refused'); end`,
    );
    try {
      const created = await run(["org", "create", "--name", "Keyless"]);
      expect(created.code).not.toBe(0);
      expect(created.stderr).toContain('Failed query: insert into "api_keys"');
    } finally {
      await db.run(sql`drop trigger refuse_api_key`);
    }
    expect(await db.select().from(organizations).where(eq(organizations.name, "Keyless"))).toEqual(
      [],
    );
  });
});

describe("cli audit trail", () => {
  it("does not start standalone triage in a store with no organization", async () => {
    const model = vi
      .spyOn(ClaudeTriageRunner.prototype, "run")
      .mockRejectedValue(new Error("unexpected model invocation"));
    try {
      const reply = await run(["triage", "create", "--text", "Synthetic request"]);
      expect(model).not.toHaveBeenCalled();
      expect(reply.code).not.toBe(0);
      expect(reply.stderr).toContain("Select an organization before running this operation");
      expect(await db.select().from(auditLog)).not.toContainEqual(
        expect.objectContaining({ outcome: "pending" }),
      );
    } finally {
      model.mockRestore();
    }
  });

  it("lists tenant intents by default and filters each outcome without changing old rows", async () => {
    const a = await seedOrg(db);
    const b = await seedOrg(db, { phoneNumber: null });
    const base = {
      surface: "http",
      principal: "test",
      operationId: "triage.create",
      risk: "write",
    };
    const [ok, error] = await db
      .insert(auditLog)
      .values([
        { ...base, orgId: a.orgId, outcome: "ok", statusCode: 200 },
        {
          ...base,
          orgId: a.orgId,
          outcome: "error",
          statusCode: 422,
          errorCode: "validation_error",
        },
        { ...base, orgId: a.orgId, outcome: "pending" },
        { ...base, orgId: b.orgId, outcome: "pending" },
      ])
      .returning();
    if (!ok || !error) throw new Error("terminal audit rows not inserted");
    const args = ["audit", "list", "--org", a.orgId, "--operation", "triage.create"];
    const list = async (...flags: string[]) => {
      const reply = await run([...args, ...flags]);
      expect(reply.code).toBe(0);
      const body = JSON.parse(reply.stdout) as { items: { orgId: string; outcome: string }[] };
      expect(body.items.every(({ orgId }) => orgId === a.orgId)).toBe(true);
      return body.items;
    };
    expect((await list()).map(({ outcome }) => outcome).sort()).toEqual(["error", "ok", "pending"]);
    for (const row of [ok, error]) {
      expect(await list("--outcome", row.outcome)).toEqual([
        { ...row, createdAt: row.createdAt.toISOString() },
      ]);
    }
    expect((await list("--outcome", "pending")).map(({ outcome }) => outcome)).toEqual(["pending"]);
  });

  it.each([
    ["ANTHROPIC_API_KEY", "required when TANGERINE_LLM_PROVIDER=anthropic"],
    ["PUBLIC_BASE_URL", "Invalid input: expected string, received undefined"],
  ])(
    "refuses a missing %s in doctor without requiring it for other commands",
    async (key, reason) => {
      const { orgId } = await seedOrg(db);
      vi.stubEnv("TANGERINE_LLM_PROVIDER", "anthropic");
      vi.stubEnv(key, undefined);
      expect(await run(["doctor", "--org", orgId])).toEqual({
        code: 1,
        stdout: "",
        stderr: `error: Invalid configuration: ${key}: ${reason}\n`,
      });
      expect((await run(["events", "list", "--org", orgId])).code).toBe(0);
    },
  );

  it("reports deployment errors together before opening the database in doctor", async () => {
    vi.stubEnv("TANGERINE_DB_PATH", "");
    vi.stubEnv("PUBLIC_BASE_URL", undefined);
    const doctor = await run(["doctor"]);
    expect(doctor.code).toBe(1);
    expect(doctor.stdout).toBe("");
    expect(doctor.stderr).toContain("TANGERINE_DB_PATH:");
    expect(doctor.stderr).toContain("PUBLIC_BASE_URL:");
  });

  it("validates doctor startup configuration before looking up an explicit organization", async () => {
    vi.stubEnv("TANGERINE_DB_PATH", ":memory:");
    vi.stubEnv("PUBLIC_BASE_URL", undefined);
    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    try {
      const doctor = await run(["doctor", "--org", "00000000-0000-4000-8000-000000000000"]);
      expect(doctor).toEqual({
        code: 1,
        stdout: "",
        stderr:
          "error: Invalid configuration: PUBLIC_BASE_URL: Invalid input: expected string, received undefined\n",
      });
      expect(exec).not.toHaveBeenCalled();
    } finally {
      exec.mockRestore();
    }
  });

  it("asks the database in doctor the same question GET /readyz asks", async () => {
    const prepared = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      const routes = systemRoutes({ db, log: pino({ level: "silent" }) } as unknown as Deps);
      expect((await routes.request("/readyz")).status).toBe(200);
      const readiness = prepared.mock.calls.map(([query]) => query);
      expect(readiness).toHaveLength(1);
      prepared.mockClear();
      const doctor = await run(["doctor"]);
      expect(doctor.code).toBe(0);
      expect(JSON.parse(doctor.stdout)).toMatchObject({ database: "ok" });
      expect(prepared.mock.calls.map(([query]) => query)).toContain(readiness[0]);
    } finally {
      prepared.mockRestore();
    }
  });

  it("records a local CLI write as the operator, through the operation pipeline", async () => {
    const created = await run(["org", "create", "--name", "Audited"]);
    expect(created.code).toBe(0);
    const rows = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.operationId, "organization.create"));
    expect(rows).toEqual([
      expect.objectContaining({
        surface: "cli-local",
        principal: "operator",
        keyId: null,
        outcome: "ok",
      }),
    ]);
  });
});

describe("organization resolution", () => {
  const ambiguous = "more than one organization exists; pass --org <orgId>";
  const counts = async () => ({
    organizations: (await db.select().from(organizations)).length,
    apiKeys: (await db.select().from(apiKeys)).length,
    audit: (await db.select().from(auditLog)).length,
  });

  it("refuses every tenant command without --org once two organizations exist", async () => {
    runMcpServer.mockClear();
    await seedOrg(db, { name: "First" });
    await seedOrg(db, { name: "Second", phoneNumber: null });
    const before = await counts();
    const replies: Record<string, [number, boolean]> = {};
    const expected: Record<string, [number, boolean]> = {};
    const requiresOrgFlag = new Set([
      "property.create",
      "pms.connect",
      "pms.sync",
      "pms.rotate",
      "pms.disconnect",
    ]);
    for (const op of OPERATIONS) {
      const words = cliWords(op);
      if (!words || op.instanceWide) continue;
      const reply = await run([...words, ...(op.id === "pms.disconnect" ? ["--yes"] : [])]);
      replies[op.id] = [
        reply.code,
        requiresOrgFlag.has(op.id)
          ? reply.stderr.startsWith("error: --org: Invalid input")
          : reply.stderr.includes(ambiguous),
      ];
      expected[op.id] = [2, true];
    }
    expect(replies).toEqual(expected);
    expect(Object.keys(expected)).toEqual(
      expect.arrayContaining(["apikey.create", "property.list"]),
    );
    expect(await counts()).toEqual(before);
    const mcp = await run(["mcp"]);
    expect([mcp.code, mcp.stderr.includes(ambiguous)]).toEqual([2, true]);
    expect(runMcpServer).not.toHaveBeenCalled();
    const http = await run(["mcp", "--transport", "http"]);
    expect([http.code, http.stderr]).toEqual([0, ""]);
    expect(runMcpServer).toHaveBeenCalledWith(expect.objectContaining({ transport: "http" }));
  });

  it("keeps instance commands working and the single-organization default", async () => {
    const first = await seedOrg(db, { name: "First" });
    const listed = await run(["apikey", "list"]);
    expect(listed.code).toBe(0);
    expect(
      (JSON.parse(listed.stdout) as { items: { orgId: string }[] }).items.map((k) => k.orgId),
    ).toEqual([first.orgId]);
    await seedOrg(db, { name: "Second", phoneNumber: null });
    const doctor = await run(["doctor"]);
    expect(doctor.code).toBe(0);
    expect((JSON.parse(doctor.stdout) as { org: unknown }).org).toBeNull();
    const created = await run(["org", "create", "--name", "Third"]);
    expect(created.code).toBe(0);
    const scoped = await run([
      "apikey",
      "create",
      "--org",
      first.orgId,
      "--name",
      "Auditor",
      "--scopes",
      "read",
    ]);
    expect(scoped.code).toBe(0);
    const keys = await db.select().from(apiKeys).where(eq(apiKeys.name, "Auditor"));
    expect(keys.map((k) => k.orgId)).toEqual([first.orgId]);
  });
});

describe("an unknown --org", () => {
  it("preserves usage errors before checking organization existence", async () => {
    const unknown = "00000000-0000-4000-8000-000000000000";
    const metadata = [
      [["schema"], "error: schema does not take --org\n"],
      [["schema", "doctor"], "error: schema does not take --org\n"],
      [["version"], "error: version does not take --org\n"],
      [["pms", "disconnect"], "error: pms disconnect deletes the sealed credential; pass --yes\n"],
      [
        ["org", "set-caller-recognition", "--mode", "loud"],
        'error: --mode: Invalid option: expected one of "off"|"greet_first_name"\n',
      ],
    ] as const;
    for (const [argv, stderr] of metadata) {
      expect(await run([...argv, "--org", unknown])).toEqual({ code: 2, stdout: "", stderr });
    }
    const badUuid = await run([
      "property",
      "create",
      "--org",
      "not-a-uuid",
      "--name",
      "Annex",
      "--address",
      "1 Main St",
    ]);
    expect(badUuid).toEqual({ code: 2, stdout: "", stderr: "error: --org: Invalid UUID\n" });
  });

  it("is refused the same way by reads, a follow, writes and the MCP server", async () => {
    await seedOrg(db);
    const unknown = "00000000-0000-4000-8000-000000000000";
    const before = await db.select({ id: properties.id }).from(properties);
    const refusal = [3, "", `error: organization ${unknown} not found\n`];
    const commands = {
      doctor: ["doctor"],
      eventsList: ["events", "list"],
      workOrderList: ["work-order", "list"],
      follow: ["events", "follow", "--limit", "1"],
      setCallerRecognition: ["org", "set-caller-recognition", "--mode", "off"],
      propertyCreate: ["property", "create", "--name", "Annex", "--address", "1 Main St"],
      pmsConnect: ["pms", "connect", "--kind", "buildium", "--account", "acct"],
      mcp: ["mcp"],
    };
    const replies: Record<string, unknown[]> = {};
    for (const [name, argv] of Object.entries(commands)) {
      const reply = await run([...argv, "--org", unknown]);
      replies[name] = [reply.code, reply.stdout, reply.stderr];
    }
    expect(replies).toEqual(
      Object.fromEntries(Object.keys(commands).map((name) => [name, refusal])),
    );
    expect(await db.select({ id: properties.id }).from(properties)).toEqual(before);
    expect(runMcpServer).not.toHaveBeenCalled();
  });
});
