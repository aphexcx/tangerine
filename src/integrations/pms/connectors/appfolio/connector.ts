import { ConnectorHttp } from "../../http.js";
import {
  type CapabilityManifest,
  type ConnectorContext,
  ConnectorError,
  type MirroredEntity,
  type PmsConnector,
  type PullPage,
} from "../../types.js";
import {
  BASE_URL,
  Credential,
  headers,
  initialQuery,
  nextPath,
  parsePage,
  paths,
  tenantPointQuery,
  verifyTenant,
} from "./wire.js";

export class AppFolioConnector implements PmsConnector<Credential> {
  readonly kind = "appfolio";
  readonly mappingVersion = 3;
  readonly capabilities: CapabilityManifest = {
    atomicSnapshot: true,
    mirror: Object.fromEntries(
      (["property", "unit", "resident"] as const).map((entity) => [
        entity,
        { feed: { kind: "snapshot", pollMs: 900_000 }, deletes: "absence_in_snapshot" },
      ]),
    ),
    write: {},
  };

  parseCredential(input: unknown): Credential {
    return Credential.parse(input);
  }
  credentialHint(credential: Credential): string {
    return credential.clientId.slice(-4);
  }
  parseAccountRef(input: string): string {
    if (!/^[A-Za-z0-9-]{1,128}$/.test(input))
      throw new ConnectorError("invalid", "AppFolio account must be a developer ID");
    return input;
  }
  async verify(ctx: ConnectorContext<Credential>): Promise<void> {
    for await (const _page of this.pull(ctx, "property")) break;
  }
  async verifyResident(
    ctx: ConnectorContext<Credential>,
    input: { residentExternalId: string; unitExternalId: string; name: string },
  ): Promise<boolean> {
    const http = new ConnectorHttp({
      baseUrl: BASE_URL,
      headers: headers(this.parseAccountRef(ctx.accountRef), ctx.credential),
      signal: ctx.signal,
      ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
      ...(ctx.onHttpResult ? { onResult: ctx.onHttpResult } : {}),
      maxRateLimitWaits: 0,
    });
    const { body } = await http.getJson(paths.resident, tenantPointQuery(input.residentExternalId));
    return verifyTenant(body, input);
  }
  async *pull<E extends MirroredEntity>(
    ctx: ConnectorContext<Credential>,
    entity: E,
  ): AsyncGenerator<PullPage<E>> {
    if (entity === "work_order")
      throw new ConnectorError("invalid", "AppFolio work order reads are not supported");
    const http = new ConnectorHttp({
      baseUrl: BASE_URL,
      headers: headers(this.parseAccountRef(ctx.accountRef), ctx.credential),
      signal: ctx.signal,
      minIntervalMs: 500,
      ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
      ...(ctx.onHttpResult ? { onResult: ctx.onHttpResult } : {}),
    });
    const path = paths[entity as Exclude<MirroredEntity, "work_order">];
    let current = path;
    let query: Record<string, string> = initialQuery;
    const seen = new Set<string>();
    const seenPages = new Set<string>();
    const seenIds = new Set<string>();
    for (let page = 0; page < 10_000; page++) {
      if (seen.has(current))
        throw new ConnectorError("invalid", "AppFolio repeated a pagination path");
      seen.add(current);
      const { body } = await http.getJson(current, query);
      const result = parsePage(entity, body);
      for (const id of result.ids) {
        if (seenIds.has(id))
          throw new ConnectorError("invalid", "AppFolio returned a duplicate record ID");
        seenIds.add(id);
      }
      const fingerprint = JSON.stringify((body as { data: unknown }).data);
      if (result.records.length > 0 && seenPages.has(fingerprint))
        throw new ConnectorError("invalid", "AppFolio repeated a page");
      if (result.records.length > 0) seenPages.add(fingerprint);
      yield { records: result.records, deleted: [], cursor: null };
      if (result.next === null) return;
      current = nextPath(path, result.next, page + 2);
      query = {};
    }
    throw new ConnectorError("invalid", "AppFolio pagination exceeded its limit");
  }
}

export const appfolioConnector = new AppFolioConnector();
