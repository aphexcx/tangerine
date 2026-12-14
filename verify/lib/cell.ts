import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { containerIp, type DockerResult, docker, dockerOk } from "./docker.js";

export const CLOCK_START = "2026-03-04 15:00:00";
export const CLOCK_START_MS = Date.UTC(2026, 2, 4, 15, 0, 0);

export const SECRETS = {
  modelKey: "verify-model-key",
  retellKey: "verify-retell-key",
  socketSecret: "verifysocketsecret0123456789abcdefghijklmn",
} as const;

export const FAKES_IN_NETWORK = "http://fakes:4010";

export const FAKES_CA = "/verify/fakes-ca.pem";

export type Harness = {
  runId: string;
  controlToken: string;
  image: string;
  fakesImage: string;
  network: string;
  fakesName: string;
  fakesUrl: string;
  faketimeDir: string;
  runDir: string;
  fakesTlsDir?: string;
  webhookNetwork?: string;
  managedNetwork?: { name: string; host: string };
};

export type ApiError = Error & { status: number; body: unknown };

export type McpRejection = {
  rpc: number;
  code: string | null;
  status: number | null;
  fields: string[] | null;
  keys?: string[];
  codes?: (string | null)[] | null;
  message?: string;
};

export const PUBLIC_HOST = "verify.invalid";
const masked = (text: string) =>
  text.replace(/(tg_live_|whsec_)[A-Za-z0-9_-]+/g, "$1<masked>").slice(0, 400);

export function sendCellRequest(
  url: string,
  method: string,
  headers: Record<string, string>,
  body?: string,
  signal?: AbortSignal,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      { method, headers: { host: PUBLIC_HOST, ...headers }, signal },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

export class Cell {
  readonly container: string;
  readonly dataDir: string;
  apiKey = "";
  orgId = "";
  propertyId = "";
  url = "";
  managedUrl = "";
  private startedReal = 0;
  evidenceLeak = false;

  constructor(
    readonly harness: Harness,
    readonly name: string,
    evidenceDir: string,
    readonly initialImage = harness.image,
    readonly receivesWebhooks = false,
    private readonly evidenceSecrets?: readonly string[],
  ) {
    this.container = `verify-core-${harness.runId}-${name}`;
    this.dataDir = join(evidenceDir, "data");
  }

  now(): number {
    return CLOCK_START_MS + (Date.now() - this.startedReal);
  }

  private clockEnv(): string[] {
    return [
      "-e",
      "LD_PRELOAD=/verify/faketime/libfaketime.so.1",
      "-e",
      `FAKETIME=@${CLOCK_START}`,
      "-e",
      "FAKETIME_DONT_FAKE_MONOTONIC=1",
      "-v",
      `${this.harness.faketimeDir}:/verify/faketime:ro`,
    ];
  }

  async cli(
    args: string[],
    input?: string,
    env: Readonly<Record<string, string>> = {},
  ): Promise<string> {
    const result = await this.cliResult(args, input, env);
    if (result.code !== 0)
      throw new Error(`docker run failed (${result.code}): ${result.stderr.trim().slice(0, 600)}`);
    return result.stdout;
  }

  cliResult(
    args: string[],
    input?: string,
    env: Readonly<Record<string, string>> = {},
  ): Promise<DockerResult> {
    return this.imageResult(["node", "dist/cli.js", ...args], input, env);
  }

  imageResult(
    [entrypoint, ...args]: [string, ...string[]],
    input?: string,
    env: Readonly<Record<string, string>> = {},
  ): Promise<DockerResult> {
    return docker(
      [
        "run",
        "--pull=never",
        "--label",
        `verify-run=${this.harness.runId}`,
        "--rm",
        "-i",
        "--network",
        "none",
        "-v",
        `${this.dataDir}:/data`,
        ...this.clockEnv(),
        ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
        "--entrypoint",
        entrypoint,
        this.initialImage,
        ...args,
      ],
      input === undefined ? {} : { input },
    );
  }

  async provision(): Promise<void> {
    mkdirSync(this.dataDir, { recursive: true });
    chmodSync(this.dataDir, 0o777);
    await this.cli(["migrate"]);
    this.orgId = (
      JSON.parse(
        await this.cli([
          "bootstrap",
          "--name",
          "Maple Court Homes",
          "--output-file",
          "/data/bootstrap.json",
        ]),
      ) as { orgId: string }
    ).orgId;
    const credential = await dockerOk([
      "run",
      "--pull=never",
      "--label",
      `verify-run=${this.harness.runId}`,
      "--rm",
      "--network",
      "none",
      "-v",
      `${this.dataDir}:/data`,
      "--entrypoint",
      "cat",
      this.initialImage,
      "/data/bootstrap.json",
    ]);
    this.apiKey = (JSON.parse(credential) as { apiKey: string }).apiKey;
    const property = JSON.parse(
      await this.cli([
        "property",
        "create",
        "--org",
        this.orgId,
        "--name",
        "Maple Court",
        "--address",
        "100 Example Street, Springfield",
        "--timezone",
        "America/New_York",
      ]),
    ) as { propertyId: string };
    this.propertyId = property.propertyId;
  }

  async start(env: Record<string, string>, image = this.initialImage): Promise<void> {
    const vars: Record<string, string> = {
      PUBLIC_BASE_URL: `https://${PUBLIC_HOST}`,
      ANTHROPIC_API_KEY: SECRETS.modelKey,
      ANTHROPIC_BASE_URL: FAKES_IN_NETWORK,
      TELEPHONY_PROVIDER: "retell",
      RETELL_API_KEY: SECRETS.retellKey,
      RETELL_BASE_URL: FAKES_IN_NETWORK,
      TELNYX_API_BASE_URL: FAKES_IN_NETWORK,
      SMTP_HOST: "fakes",
      SMTP_PORT: "2525",
      RETELL_WEBSOCKET_SECRET: SECRETS.socketSecret,
      WORKER_POLL_MS: "200",
      API_RATE_LIMIT_REQUESTS: "100000",
      ...env,
    };
    await docker(["rm", "-f", this.container]);
    await dockerOk([
      "create",
      "--pull=never",
      "--label",
      `verify-run=${this.harness.runId}`,
      "--name",
      this.container,
      "--network",
      this.harness.network,
      "-v",
      `${this.dataDir}:/data`,
      ...this.clockEnv(),
      ...(env.NODE_EXTRA_CA_CERTS === FAKES_CA
        ? ["-v", `${this.fakesCertificate()}:${FAKES_CA}:ro`]
        : []),
      ...Object.entries(vars).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      image,
    ]);
    if (this.receivesWebhooks) {
      if (!this.harness.webhookNetwork)
        throw new Error("this run did not create the webhook network");
      await dockerOk(["network", "connect", this.harness.webhookNetwork, this.container]);
    }
    if (vars.MANAGED_PRIVATE_HOST) {
      if (!this.harness.managedNetwork)
        throw new Error("this run did not create the managed network");
      await dockerOk([
        "network",
        "connect",
        "--ip6",
        vars.MANAGED_PRIVATE_HOST,
        this.harness.managedNetwork.name,
        this.container,
      ]);
      this.managedUrl = `http://[${vars.MANAGED_PRIVATE_HOST}]:${vars.MANAGED_PRIVATE_PORT}`;
    } else {
      this.managedUrl = "";
    }
    await dockerOk(["start", this.container]);
    this.startedReal = Date.now();
    this.url = `http://${await containerIp(this.container, this.harness.network)}:3000`;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        const ready = await fetch(`${this.url}/readyz`);
        await ready.body?.cancel();
        if (ready.status === 200) return;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`cell did not become ready: ${(await this.logs()).slice(-2000)}`);
  }

  private fakesCertificate(): string {
    if (!this.harness.fakesTlsDir) throw new Error("this run did not create the fakes certificate");
    return join(this.harness.fakesTlsDir, "cert.pem");
  }

  async api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await sendCellRequest(
      `${this.url}/v1${path}`,
      method,
      {
        authorization: `Bearer ${this.apiKey}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body === undefined ? undefined : JSON.stringify(body),
    );
    const text = response.text;
    const parsed = text ? (JSON.parse(text) as unknown) : null;
    if (response.status < 200 || response.status > 299) {
      const error = new Error(
        `${method} ${path} answered ${response.status}: ${masked(text)}`,
      ) as ApiError;
      error.status = response.status;
      error.body = parsed;
      throw error;
    }
    return parsed as T;
  }

  private async callTool<T>(tool: string, args: Record<string, unknown>, key: string) {
    const response = await sendCellRequest(
      `${this.url}/mcp`,
      "POST",
      {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: tool, arguments: args },
      }),
    );
    const reply = JSON.parse(response.text) as {
      result?: { structuredContent?: T; content?: { text: string }[]; isError?: boolean };
      error?: {
        code: number;
        message: string;
        data?: {
          code?: string;
          status?: number;
          issues?: { code?: string; path: (string | number)[]; keys?: string[] }[];
        };
      };
    };
    return { status: response.status, reply };
  }

  async mcpRejection(
    tool: string,
    args: Record<string, unknown>,
    key = this.apiKey,
    { message = false, codes = false }: { message?: boolean; codes?: boolean } = {},
  ): Promise<McpRejection> {
    const { status, reply } = await this.callTool(tool, args, key);
    if (status !== 200 || !reply.error)
      throw new Error(`MCP ${tool} was not rejected: ${status} ${masked(JSON.stringify(reply))}`);
    const keys = reply.error.data?.issues?.flatMap((issue) => issue.keys ?? []) ?? [];
    return {
      rpc: reply.error.code,
      code: reply.error.data?.code ?? null,
      status: reply.error.data?.status ?? null,
      fields: reply.error.data?.issues?.map((issue) => issue.path.join(".")) ?? null,
      ...(keys.length > 0 ? { keys } : {}),
      ...(codes
        ? { codes: reply.error.data?.issues?.map((issue) => issue.code ?? null) ?? null }
        : {}),
      ...(message || reply.error.data?.code === undefined ? { message: reply.error.message } : {}),
    };
  }

  async mcp<T = unknown>(
    tool: string,
    args: Record<string, unknown>,
    key = this.apiKey,
  ): Promise<T> {
    const { status, reply } = await this.callTool<T>(tool, args, key);
    if (status !== 200 || reply.error || !reply.result || reply.result.isError)
      throw new Error(`MCP ${tool} failed: ${masked(JSON.stringify(reply))}`);
    return (reply.result.structuredContent ??
      JSON.parse(reply.result.content?.[0]?.text ?? "null")) as T;
  }

  query<T>(sql: string, ...params: SQLInputValue[]): T[] {
    if (!this.url) throw new Error("cell.query needs a started cell");
    const db = new DatabaseSync(join(this.dataDir, "tangerine.db"), { readOnly: true });
    try {
      return db.prepare(sql).all(...params) as T[];
    } finally {
      db.close();
    }
  }

  async logs(): Promise<string> {
    const result = await docker(["logs", this.container]);
    return this.filterEvidence(result.stdout + result.stderr);
  }

  filterEvidence(text: string): string {
    if (!this.evidenceSecrets) return text;
    let safe = text
      .replace(/v1\.[a-f0-9-]{36}\.[A-Za-z0-9_=-]+\.[A-Za-z0-9_=-]+/g, "<redacted>")
      .replace(/\bc8c92c61-c05f-4a9a-a365-a9d25a606c91\.[A-Za-z0-9_-]{43}\b/g, "<redacted>")
      .replace(/(?:tg_live_|ml_live_|whsec_)[A-Za-z0-9_-]+/g, "<redacted>");
    for (const value of this.evidenceSecrets) {
      if (value) safe = safe.replaceAll(value, "<redacted>");
    }
    this.evidenceLeak ||= safe !== text;
    return safe;
  }

  async stop(evidenceDir: string): Promise<{ errorLines: string[]; exitCode: number }> {
    await docker(["stop", "-t", "15", this.container]);
    const state = await docker([
      "inspect",
      "-f",
      "{{.State.Status}} {{.State.ExitCode}}",
      this.container,
    ]);
    const exitCode =
      state.code === 0 && state.stdout.trim().startsWith("exited ")
        ? Number(state.stdout.trim().slice(7))
        : -1;
    const logs = await this.logs();
    writeFileSync(join(evidenceDir, "core.log"), logs);
    await docker(["rm", "-f", this.container]);
    const errorLines = logs.split("\n").filter((line) => /"level":(50|60)/.test(line));
    return { errorLines, exitCode };
  }
}
