import { Writable } from "node:stream";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizePhone } from "../../src/integrations/pms/phone.js";
import {
  type CanonicalRecord,
  type ConnectorContext,
  ConnectorError,
  MIRRORED_ENTITIES,
  type MirroredEntity,
  type PmsConnector,
  type PullMode,
  type PullPage,
  type SyncCursor,
} from "../../src/integrations/pms/types.js";
import type { Logger } from "../../src/logger.js";
import type { NeutralWorld } from "../fakes/world.js";

export type ConformanceFake = {
  requestCount(): number;
  pagesRequested(entity: MirroredEntity): number[];
  advanceClock(ms: number): void;
  modify(entity: MirroredEntity, externalId: string): void;
  remove(entity: MirroredEntity, externalId: string): void;
  fail(opts: {
    entity?: MirroredEntity;
    status: number;
    times?: number;
    retryAfter?: string;
    body?: unknown;
  }): void;
  delay(ms: number): void;
};

export type ConformanceTarget<C> = {
  connector: PmsConnector<C>;
  accountRef: string;
  credential: C;
  badCredential: C;
  fake: ConformanceFake;
  close(): Promise<void>;
};

export type ConformanceSpec<C> = {
  name: string;
  start(
    world: NeutralWorld,
    opts: { timeoutMs: number; pageSize?: number },
  ): Promise<ConformanceTarget<C>>;
  secrets(credential: C): string[];
};

const TIMEOUT_MS = 1_000;

function phone(i: number): string {
  return `+1843555${String(100 + (i % 100)).padStart(4, "0")}`;
}

export function conformanceWorld(size: number): NeutralWorld {
  const n = Array.from({ length: size }, (_, i) => i);
  return {
    properties: n.map((i) => ({
      name: `Conformance Court ${i}`,
      address: `${100 + i} Test Ave`,
      units: [`U${i}`],
    })),
    residents: n.map((i) => ({
      name: `Resident${i} Synthetic`,
      property: `Conformance Court ${i}`,
      unit: `U${i}`,
      phone: phone(i),
      email: `resident${i}@example.com`,
    })),
    openWorkOrders: n.map((i) => ({
      property: `Conformance Court ${i}`,
      unit: `U${i}`,
      title: `Fix item ${i}`,
      description: `Item ${i} is broken.`,
      priority: "routine",
    })),
  };
}

function context<C>(
  target: ConformanceTarget<C>,
  log: Logger,
  credential = target.credential,
): ConnectorContext<C> {
  return {
    accountRef: target.accountRef,
    credential,
    log,
    signal: new AbortController().signal,
  };
}

async function collect<C, E extends MirroredEntity>(
  target: ConformanceTarget<C>,
  entity: E,
  mode: PullMode,
  cursor: SyncCursor | null,
  log: Logger = pino({ level: "silent" }),
): Promise<PullPage<E>[]> {
  const pages: PullPage<E>[] = [];
  for await (const page of target.connector.pull(context(target, log), entity, mode, cursor)) {
    pages.push(page);
  }
  return pages;
}

const recordsOf = <E extends MirroredEntity>(pages: PullPage<E>[]) =>
  pages.flatMap((p) => p.records);

const byId = (records: CanonicalRecord[]) =>
  [...records].sort((a, b) => a.externalId.localeCompare(b.externalId));

async function rejection(promise: Promise<unknown>): Promise<ConnectorError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ConnectorError);
    return err as ConnectorError;
  }
  throw new Error("expected the call to fail");
}

export function describeConnectorConformance<C>(spec: ConformanceSpec<C>): void {
  const silent = pino({ level: "silent" });

  describe(`${spec.name} connector conformance`, () => {
    describe("with a small world", () => {
      let target: ConformanceTarget<C>;
      const world = conformanceWorld(3);
      beforeAll(async () => {
        target = await spec.start(world, { timeoutMs: TIMEOUT_MS });
      });
      afterAll(() => target.close());
      const mirrored = () => Object.keys(target.connector.capabilities.mirror) as MirroredEntity[];

      it("declares only known entities, and its write methods match its manifest", () => {
        const { mirror, write } = target.connector.capabilities;
        for (const entity of Object.keys(mirror)) expect(MIRRORED_ENTITIES).toContain(entity);
        const methods = target.connector as unknown as Record<string, unknown>;
        expect(typeof methods.createWorkOrder === "function").toBe(write.work_order !== undefined);
        expect(typeof methods.addWorkOrderNote === "function").toBe(
          write.work_order_note !== undefined,
        );
        for (const [entity, capability] of Object.entries(mirror)) {
          if (capability.feed.kind === "snapshot")
            expect(capability.deletes, entity).toBe("absence_in_snapshot");
        }
      });

      it("verify accepts a valid credential with one request", async () => {
        const before = target.fake.requestCount();
        await target.connector.verify(context(target, silent));
        expect(target.fake.requestCount() - before).toBe(1);
      });

      it("verify maps a rejected credential to auth without retrying", async () => {
        const before = target.fake.requestCount();
        const err = await rejection(
          target.connector.verify(context(target, silent, target.badCredential)),
        );
        expect(err.kind).toBe("auth");
        expect(target.fake.requestCount() - before).toBe(1);
      });

      it("waits out a 429 with Retry-After without failing", async () => {
        target.fake.fail({ status: 429, times: 2, retryAfter: "0.05" });
        const before = target.fake.requestCount();
        const started = performance.now();
        await target.connector.verify(context(target, silent));
        expect(target.fake.requestCount() - before).toBe(3);
        expect(performance.now() - started).toBeGreaterThanOrEqual(90);
      });

      it("classifies a 5xx as unavailable", async () => {
        target.fake.fail({ status: 503 });
        const before = target.fake.requestCount();
        const err = await rejection(target.connector.verify(context(target, silent)));
        expect(err.kind).toBe("unavailable");
        expect(target.fake.requestCount() - before).toBe(1);
      });

      it("classifies a timeout as unavailable", async () => {
        target.fake.delay(TIMEOUT_MS + 500);
        try {
          const err = await rejection(target.connector.verify(context(target, silent)));
          expect(err.kind).toBe("unavailable");
        } finally {
          target.fake.delay(0);
        }
      });

      it("pulls every declared entity, and two full pulls of an unchanged world agree", async () => {
        for (const entity of mirrored()) {
          const first = recordsOf(await collect(target, entity, "full", null));
          const second = recordsOf(await collect(target, entity, "full", null));
          expect(first.length, entity).toBeGreaterThan(0);
          expect(byId(second), entity).toEqual(byId(first));
          expect(new Set(first.map((r) => r.externalId)).size, entity).toBe(first.length);
        }
      });

      it("fails a response that does not match the wire format as invalid, without its content", async () => {
        for (const entity of mirrored()) {
          target.fake.fail({ entity, status: 200, body: { unexpected: "Resident0 Synthetic" } });
          const err = await rejection(collect(target, entity, "full", null));
          expect(err.kind, entity).toBe("invalid");
          expect(err.message).not.toContain("Resident0");
          target.fake.fail({ entity, status: 200, body: "<html>maintenance</html>" });
          expect((await rejection(collect(target, entity, "full", null))).kind, entity).toBe(
            "invalid",
          );
        }
      });

      it("keeps credentials, names, emails and phones out of logs and errors", async () => {
        let text = "";
        const sink = new Writable({
          write(chunk, _encoding, done) {
            text += String(chunk);
            done();
          },
        });
        const log = pino({ level: "trace", base: null, timestamp: false }, sink);
        const messages: string[] = [];
        await target.connector.verify(context(target, log));
        await target.connector
          .verify(context(target, log, target.badCredential))
          .catch((err: Error) => {
            messages.push(err.message);
          });
        for (const entity of mirrored()) {
          const pages = await collect(target, entity, "full", null, log);
          await collect(target, entity, "incremental", pages.at(-1)?.cursor ?? null, log);
          target.fake.fail({ entity, status: 500 });
          await collect(target, entity, "full", null, log).catch((err: Error) => {
            messages.push(err.message);
          });
        }
        const haystack = `${text}\n${messages.join("\n")}`;
        expect(text.length).toBeGreaterThan(0);
        const needles = [
          ...spec.secrets(target.credential),
          ...spec.secrets(target.badCredential),
          ...world.residents.flatMap((r) => [
            r.name,
            r.email ?? "",
            r.phone ?? "",
            (r.phone ?? "").slice(2),
          ]),
        ].filter((s) => s !== "");
        for (const needle of needles) expect(haystack).not.toContain(needle);
      });
    });

    describe("with a world large enough to force several pages", () => {
      let target: ConformanceTarget<C>;
      const world = conformanceWorld(250);
      beforeAll(async () => {
        target = await spec.start(world, { timeoutMs: TIMEOUT_MS });
      });
      afterAll(() => target.close());

      for (const entity of MIRRORED_ENTITIES) {
        it(`a full ${entity} pull visits every page in order and stops`, async (ctx) => {
          if (!target.connector.capabilities.mirror[entity]) ctx.skip();
          const before = target.fake.pagesRequested(entity).length;
          const records = recordsOf(await collect(target, entity, "full", null));
          const pages = target.fake.pagesRequested(entity).slice(before);
          expect(pages.length).toBeGreaterThan(1);
          expect(pages).toEqual(pages.map((_, i) => i + 1));
          expect(records).toHaveLength(250);
          expect(new Set(records.map((r) => r.externalId)).size).toBe(250);
        });
      }
    });

    describe("with a page size of one", () => {
      let target: ConformanceTarget<C>;
      beforeAll(async () => {
        target = await spec.start(conformanceWorld(3), { timeoutMs: TIMEOUT_MS, pageSize: 1 });
      });
      afterAll(() => target.close());

      for (const entity of MIRRORED_ENTITIES) {
        it(`a full ${entity} pull visits every page in order and stops`, async (ctx) => {
          if (!target.connector.capabilities.mirror[entity]) ctx.skip();
          const before = target.fake.pagesRequested(entity).length;
          const records = recordsOf(await collect(target, entity, "full", null));
          const pages = target.fake.pagesRequested(entity).slice(before);
          expect(pages).toEqual(pages.map((_, i) => i + 1));
          expect(pages.length).toBeGreaterThanOrEqual(3);
          expect(pages.length).toBeLessThanOrEqual(4);
          expect(records).toHaveLength(3);
        });
      }
    });

    for (const entity of MIRRORED_ENTITIES) {
      describe(`${entity} feed and deletes`, () => {
        let target: ConformanceTarget<C>;
        beforeAll(async () => {
          target = await spec.start(conformanceWorld(4), { timeoutMs: TIMEOUT_MS });
        });
        afterAll(() => target.close());
        const capability = () => target.connector.capabilities.mirror[entity];

        it("an incremental pull sees later changes, and anything it repeats is unchanged", async (ctx) => {
          if (capability()?.feed.kind !== "modified_since") ctx.skip();
          const initial = byId(recordsOf(await collect(target, entity, "full", null)));
          const [a, b] = initial;
          if (!a || !b) throw new Error("the world needs two records");
          target.fake.advanceClock(48 * 3600_000);
          target.fake.modify(entity, b.externalId);
          const full = await collect(target, entity, "full", null);
          const cursor = full.at(-1)?.cursor ?? null;
          expect(cursor).not.toBeNull();
          for (const page of full.slice(0, -1)) expect(page.cursor).toBeNull();
          const bAfterFull = recordsOf(full).find((r) => r.externalId === b.externalId);
          target.fake.advanceClock(3600_000);
          target.fake.modify(entity, a.externalId);
          const incremental = await collect(target, entity, "incremental", cursor);
          const seen = recordsOf(incremental);
          const ids = seen.map((r) => r.externalId);
          expect(new Set(ids).size).toBe(ids.length);
          expect(ids).toContain(a.externalId);
          expect(seen.find((r) => r.externalId === a.externalId)).not.toEqual(a);
          for (const record of seen) {
            if (record.externalId === a.externalId) continue;
            expect(record.externalId).toBe(b.externalId);
            expect(record).toEqual(bAfterFull);
          }
          expect(incremental.at(-1)?.cursor).not.toBeNull();
        });

        it("a snapshot feed has no cursor and an incremental pull is a full one", async (ctx) => {
          if (capability()?.feed.kind !== "snapshot") ctx.skip();
          const full = await collect(target, entity, "full", null);
          const incremental = await collect(target, entity, "incremental", null);
          for (const page of [...full, ...incremental]) expect(page.cursor).toBeNull();
          expect(byId(recordsOf(incremental))).toEqual(byId(recordsOf(full)));
        });

        it("a removed record is detected as the manifest declares", async (ctx) => {
          const declared = capability();
          if (!declared) ctx.skip();
          const before = await collect(target, entity, "full", null);
          const victim = byId(recordsOf(before)).at(-1);
          if (!victim) throw new Error("the world needs a record");
          target.fake.advanceClock(3600_000);
          target.fake.remove(entity, victim.externalId);
          if (declared?.deletes === "tombstone") {
            const incremental = await collect(
              target,
              entity,
              "incremental",
              before.at(-1)?.cursor ?? null,
            );
            expect(incremental.flatMap((p) => p.deleted)).toContain(victim.externalId);
          }
          const after = recordsOf(await collect(target, entity, "full", null));
          expect(after.map((r) => r.externalId)).not.toContain(victim.externalId);
          expect(after.length).toBe(recordsOf(before).length - 1);
        });
      });
    }

    describe("phones", () => {
      let target: ConformanceTarget<C>;
      const raw = ["not a phone", "555", "(843) 555-0121", "+1 843 555 0122 x7"];
      const world: NeutralWorld = {
        properties: [
          { name: "Phone Court", address: "1 Phone St", units: ["P1", "P2", "P3", "P4", "P5"] },
        ],
        residents: [
          ...raw.map((phone, i) => ({ name: `Caller${i} Synthetic`, unit: `P${i + 1}`, phone })),
          { name: "Nophone Synthetic", unit: "P5", phone: null },
        ],
        openWorkOrders: [],
      };
      beforeAll(async () => {
        target = await spec.start(world, { timeoutMs: TIMEOUT_MS });
      });
      afterAll(() => target.close());

      it("passes raw phones through, and a malformed phone does not fail the page", async (ctx) => {
        if (!target.connector.capabilities.mirror.resident) ctx.skip();
        const records = recordsOf(await collect(target, "resident", "full", null));
        expect(records).toHaveLength(5);
        raw.forEach((phone, i) => {
          const record = records.find((r) => r.name === `Caller${i} Synthetic`);
          expect(record?.phones.map((p) => p.raw)).toEqual([phone]);
        });
        expect(records.find((r) => r.name === "Nophone Synthetic")?.phones).toEqual([]);
        const normalized = records.flatMap((r) => r.phones.map((p) => normalizePhone(p.raw)));
        expect(normalized.filter((p) => p !== null).sort()).toEqual([
          "+18435550121",
          "+18435550122",
        ]);
      });
    });
  });
}
