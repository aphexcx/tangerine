import assert from "node:assert/strict";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type Event = {
  id: string;
  seq: number;
  type: string;
  createdAt: string;
  data: Record<string, unknown>;
};
type Page = { items: Event[]; nextCursor: string | null };

export const apiEvents: Scenario = {
  name: "api-events",
  summary:
    "An operator reads the organization's event log through HTTP and MCP, oldest first with a cursor, and follows it from the image CLI: a replay prints history and remembers its cursor in a file, the next run resumes after it, a later --after wins over an older cursor file, and a follower started at the head prints the next event and exits; invalid paging is refused the same way on both transports, a property-scoped key is refused, and another tenant sees only its own events.",
  proves: ["api.event.list", "mcp.event.list", "cli.event.follow"],
  line: { kind: "legacy" },
  async run({ cell, world, observe }) {
    const home = world.propertyId;
    const other = JSON.parse(await cell.cli(["org", "create", "--name", "Birch Lane Rentals"])) as {
      orgId: string;
      apiKey: string;
    };
    const as = async (key: string, method: string, path: string, body?: unknown) => {
      const response = await fetch(`${cell.url}/v1${path}`, {
        method,
        headers: {
          host: PUBLIC_HOST,
          authorization: `Bearer ${key}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null };
    };
    const httpError = (reply: { status: number; body: unknown }) => {
      const error = (
        reply.body as {
          error?: { code: string; message: string; details?: { path: (string | number)[] }[] };
        } | null
      )?.error;
      return {
        status: reply.status,
        code: error?.code ?? null,
        message: error?.message ?? null,
        fields: error?.details?.map((d) => d.path.join(".")) ?? null,
      };
    };
    const key = async (name: string, scopes: string, propertyIds?: string) =>
      (
        JSON.parse(
          await cell.cli([
            "apikey",
            "create",
            "--org",
            world.orgId,
            "--name",
            name,
            "--scopes",
            scopes,
            ...(propertyIds ? ["--property-ids", propertyIds] : []),
          ]),
        ) as { apiKey: string }
      ).apiKey;
    const lead = (k: string, propertyId: string, name: string, phone: string) =>
      as(k, "POST", "/leads", { propertyId, name, phone }).then(
        (r) => (r.body as { id: string }).id,
      );

    const latestSeq = async () => {
      let after = "0";
      for (;;) {
        const page = await cell.api<Page>("GET", `/events?limit=200&after=${after}`);
        if (page.items.length === 0) return Number(after);
        after = page.nextCursor ?? after;
      }
    };
    const start = await latestSeq();
    const dana = await lead(cell.apiKey, home, "Dana Whitfield", "+15555550111");
    const eli = await lead(cell.apiKey, home, "Eli Navarro", "+15555550122");
    const fay = await lead(cell.apiKey, home, "Fay Okafor", "+15555550133");
    const foreignProperty = (
      (
        await as(other.apiKey, "POST", "/properties", {
          name: "Birch Lane",
          address: "5 Birch Lane, Springfield, IL 62701",
        })
      ).body as { id: string }
    ).id;
    await lead(other.apiKey, foreignProperty, "Gus Hale", "+15555550144");
    const names = new Map([
      [dana, "dana"],
      [eli, "eli"],
      [fay, "fay"],
    ]);
    const view = (e: Event) => [e.seq - start, e.type, names.get(String(e.data.leadId)) ?? "other"];

    const after = `after=${start}`;
    const listHttp = await cell.api<Page>("GET", `/events?${after}`);
    const listMcp = await cell.mcp<Page>("event_list", { after: start });
    assert.deepEqual(listHttp, listMcp);
    const firstPageHttp = await cell.api<Page>("GET", `/events?${after}&limit=2`);
    const firstPageMcp = await cell.mcp<Page>("event_list", { after: start, limit: 2 });
    assert.deepEqual(firstPageHttp, firstPageMcp);
    const nextPage = await cell.api<Page>(
      "GET",
      `/events?after=${firstPageHttp.nextCursor}&limit=2`,
    );
    const drained = await cell.mcp<Page>("event_list", { after: Number(nextPage.nextCursor) });
    const listed = {
      all: listHttp.items.map(view),
      allCursor: Number(listHttp.nextCursor) - start,
      firstPage: [firstPageHttp.items.map(view), Number(firstPageHttp.nextCursor) - start],
      nextPage: [nextPage.items.map(view), Number(nextPage.nextCursor) - start],
      drained: [drained.items.length, Number(drained.nextCursor) - start],
    };

    const refusals = {
      zeroHttp: httpError(await as(cell.apiKey, "GET", "/events?limit=0")),
      zeroMcp: await cell.mcpRejection("event_list", { limit: 0 }),
      tooManyHttp: httpError(await as(cell.apiKey, "GET", "/events?limit=201")),
      tooManyMcp: await cell.mcpRejection("event_list", { limit: 201 }),
      negativeHttp: httpError(await as(cell.apiKey, "GET", "/events?after=-1")),
      negativeMcp: await cell.mcpRejection("event_list", { after: -1 }),
    };
    const reader = await key("Event reader", "read");
    const scopedKey = await key("Maple Court desk", "read,write,admin", home);
    const access = {
      reader: [
        (await as(reader, "GET", `/events?${after}`)).body,
        await cell.mcp<Page>("event_list", { after: start }, reader),
      ].map((p) => (p as Page).items.length),
      scopedHttp: httpError(await as(scopedKey, "GET", "/events")),
      scopedMcp: await cell.mcpRejection("event_list", {}, scopedKey, { message: true }),
      foreign: ((await as(other.apiKey, "GET", "/events")).body as Page).items.map((e) => [
        e.type,
        names.has(String(e.data.leadId)),
      ]),
    };

    const follow = (args: string[]) =>
      Promise.race([
        cell.cliResult(["events", "follow", "--org", world.orgId, ...args]),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error(`events follow ${args.join(" ")} did not exit within 30 s`)),
            30_000,
          ).unref(),
        ),
      ]);
    const lines = (stdout: string) =>
      stdout
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => view(JSON.parse(line) as Event));
    const cursorFile = "/data/follow/cursor.json";
    const readCursor = async () => {
      const { stdout } = await cell.imageResult(["cat", cursorFile]);
      return stdout ? (JSON.parse(stdout) as { seq: number }).seq - start : null;
    };
    const replay = await follow([
      "--after",
      String(start),
      "--limit",
      "2",
      "--cursor-file",
      cursorFile,
    ]);
    const afterReplay = await readCursor();
    const resumed = await follow([
      "--after",
      String(start),
      "--limit",
      "1",
      "--cursor-file",
      cursorFile,
    ]);
    const afterResume = await readCursor();
    await cell.imageResult(["sh", "-c", `echo '{"seq":${start + 1}}' > /data/follow/behind.json`]);
    const aheadOfFile = await follow([
      "--after",
      String(start + 2),
      "--limit",
      "1",
      "--cursor-file",
      "/data/follow/behind.json",
    ]);
    const live = follow(["--after", String(await latestSeq()), "--limit", "1"]);
    live.catch(() => undefined);
    const hal = await lead(cell.apiKey, home, "Hal Ortiz", "+15555550155");
    names.set(hal, "hal");
    const liveResult = await live;
    const followed = {
      replay: [replay.code, lines(replay.stdout), afterReplay],
      resumed: [resumed.code, lines(resumed.stdout), afterResume],
      aheadOfFile: [aheadOfFile.code, lines(aheadOfFile.stdout)],
      live: [liveResult.code, lines(liveResult.stdout)],
      badCursor: await (async () => {
        await cell.imageResult([
          "sh",
          "-c",
          `mkdir -p /data/follow && echo '{"seq":-1}' > /data/follow/bad.json`,
        ]);
        const bad = await follow(["--limit", "1", "--cursor-file", "/data/follow/bad.json"]);
        return [bad.code, bad.stdout, bad.stderr.trim()];
      })(),
    };

    const invalidQuery = (field: string) => ({
      http: { status: 422, code: "validation_error", message: "invalid query", fields: [field] },
      mcp: { rpc: -32602, code: "validation_error", status: null, fields: [field] },
    });
    const pair = (name: string, expected: { http: unknown; mcp: unknown }) => ({
      [`${name}Http`]: expected.http,
      [`${name}Mcp`]: expected.mcp,
    });
    assert.deepEqual(listed, {
      all: [
        [1, "lead.created", "dana"],
        [2, "lead.created", "eli"],
        [3, "lead.created", "fay"],
      ],
      allCursor: 3,
      firstPage: [
        [
          [1, "lead.created", "dana"],
          [2, "lead.created", "eli"],
        ],
        2,
      ],
      nextPage: [[[3, "lead.created", "fay"]], 3],
      drained: [0, 3],
    });
    assert.deepEqual(refusals, {
      ...pair("zero", invalidQuery("limit")),
      ...pair("tooMany", invalidQuery("limit")),
      ...pair("negative", invalidQuery("after")),
    });
    const notAuthorized = "API key is not authorized for this property";
    assert.deepEqual(access, {
      reader: [3, 3],
      scopedHttp: { status: 403, code: "forbidden", message: notAuthorized, fields: null },
      scopedMcp: {
        rpc: -32000,
        code: "forbidden",
        status: 403,
        fields: null,
        message: `MCP error -32000: ${notAuthorized}`,
      },
      foreign: [["lead.created", false]],
    });
    assert.deepEqual(followed, {
      replay: [
        0,
        [
          [1, "lead.created", "dana"],
          [2, "lead.created", "eli"],
        ],
        2,
      ],
      resumed: [0, [[3, "lead.created", "fay"]], 3],
      aheadOfFile: [0, [[3, "lead.created", "fay"]]],
      live: [0, [[4, "lead.created", "hal"]]],
      badCursor: [1, "", 'error: --cursor-file /data/follow/bad.json has no usable "seq"'],
    });
    observe("events", { listed, refusals, access, followed });
  },
};
