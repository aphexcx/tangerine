import assert from "node:assert/strict";
import { PUBLIC_HOST } from "../lib/cell.js";
import type { Scenario } from "../lib/scenario.js";

type Doc = {
  id: string;
  orgId: string;
  propertyId: string | null;
  title: string;
  kind: string;
  isPublic: boolean;
  content: string;
  createdAt: string;
  updatedAt: string;
};

type Summary = Omit<Doc, "content">;

type Hit = {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  documentKind: string;
  propertyId: string | null;
  content: string;
  rank: number;
};

type Collections = { collectionIds: string[]; alwaysIncludedCollectionIds: string[] };

const summary = ({ content: _content, ...rest }: Doc): Summary => rest;
const byTitle = <T extends { title: string }>(items: T[]) =>
  [...items].sort((a, b) => a.title.localeCompare(b.title));
const sortedCollections = (value: Collections): Collections => ({
  collectionIds: [...value.collectionIds].sort(),
  alwaysIncludedCollectionIds: [...value.alwaysIncludedCollectionIds].sort(),
});

export const apiDocuments: Scenario = {
  name: "api-documents",
  summary:
    "An operator creates, lists, searches, reads, replaces, publishes and deletes documents through HTTP and MCP; an idempotent create replays across transports, publishing feeds the property's selectable collections, replacing a document makes it private again and re-indexes it, a read-only key reads but cannot write, and another tenant can neither see nor change these documents on either transport.",
  proves: [
    "api.document.collections",
    "mcp.document.collections",
    "api.document.visibility",
    "mcp.document.visibility",
    "api.document.create",
    "mcp.document.create",
    "api.document.list",
    "mcp.document.list",
    "api.document.search",
    "mcp.document.search",
    "api.document.get",
    "mcp.document.get",
    "api.document.update",
    "mcp.document.update",
    "mcp.document.delete",
  ],
  line: { kind: "legacy" },
  async run({ cell, world, observe }) {
    const other = JSON.parse(await cell.cli(["org", "create", "--name", "Birch Lane Rentals"])) as {
      orgId: string;
      apiKey: string;
    };
    const as = async (
      key: string,
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      const response = await fetch(`${cell.url}/v1${path}`, {
        method,
        headers: {
          host: PUBLIC_HOST,
          authorization: `Bearer ${key}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null };
    };
    const httpError = (reply: { status: number; body: unknown }) => {
      const error = (
        reply.body as {
          error?: {
            code: string;
            message: string;
            details?: { code?: string; path: (string | number)[]; keys?: string[] }[];
          };
        } | null
      )?.error;
      return {
        status: reply.status,
        code: error?.code ?? null,
        message: error?.message ?? null,
        issues:
          error?.details?.map((d) => ({
            ...(d.code ? { code: d.code } : {}),
            path: d.path.join("."),
            ...(d.keys ? { keys: d.keys } : {}),
          })) ?? null,
      };
    };
    const stored = (orgId: string) =>
      cell
        .query<{
          id: string;
          property_id: string | null;
          title: string;
          kind: string;
          is_public: number;
          content: string;
          chunks: number;
        }>(
          "select d.id, d.property_id, d.title, d.kind, d.is_public, d.content, (select count(*) from document_chunks c where c.document_id = d.id) as chunks from documents d where d.org_id = ? order by d.title, d.id",
          orgId,
        )
        .map((row) => ({
          id: row.id,
          propertyId: row.property_id,
          title: row.title,
          kind: row.kind,
          isPublic: row.is_public === 1,
          content: row.content,
          chunks: row.chunks,
        }));
    const home = world.propertyId;
    const collectionsPath = `/properties/${home}/document-collections`;

    const birchProperty = (
      (
        await as(other.apiKey, "POST", "/properties", {
          name: "Birch Lane",
          address: "9 Birch Lane, Springfield, IL 62701",
        })
      ).body as { id: string }
    ).id;
    const birchNotice = (
      await as(other.apiKey, "POST", "/documents", {
        title: "Laundry room",
        kind: "policy",
        content:
          "The Birch Lane laundry room opens at six and closes at ten. Machines take quarters.",
      })
    ).body as Doc;
    await as(other.apiKey, "PUT", `/documents/${birchNotice.id}/visibility`, { isPublic: true });
    const seeded = stored(world.orgId);
    assert.deepEqual(
      seeded.map((row) => [row.title, row.propertyId, row.isPublic]),
      [
        ["Parking", home, false],
        ["Pet policy", home, false],
      ],
    );

    const laundryInput = {
      propertyId: home,
      title: "Laundry room",
      kind: "policy",
      content:
        "The Maple Court laundry room is in the basement. It opens at seven and closes at eleven. Machines take cards.",
    };
    const created = await as(cell.apiKey, "POST", "/documents", laundryInput, {
      "idempotency-key": "laundry-create",
    });
    assert.equal(created.status, 201);
    const laundry = created.body as Doc;
    assert.deepEqual(
      { ...laundry, id: "", createdAt: "", updatedAt: "" },
      {
        ...laundryInput,
        id: "",
        orgId: world.orgId,
        isPublic: false,
        createdAt: "",
        updatedAt: "",
      },
    );
    const replayHttp = await as(cell.apiKey, "POST", "/documents", laundryInput, {
      "idempotency-key": "laundry-create",
    });
    const replayMcp = await cell.mcp<Doc>("document_create", {
      ...laundryInput,
      idempotencyKey: "laundry-create",
    });
    assert.deepEqual(replayHttp, { status: 201, body: laundry });
    assert.deepEqual(replayMcp, laundry);
    const reusedHttp = httpError(
      await as(
        cell.apiKey,
        "POST",
        "/documents",
        { ...laundryInput, title: "Laundry" },
        { "idempotency-key": "laundry-create" },
      ),
    );
    const reusedMcp = await cell.mcpRejection(
      "document_create",
      { ...laundryInput, title: "Laundry", idempotencyKey: "laundry-create" },
      cell.apiKey,
      { message: true },
    );
    assert.deepEqual(reusedHttp, {
      status: 422,
      code: "idempotency_key_reused",
      message: "this idempotency key was used for a different request",
      issues: null,
    });
    assert.deepEqual(reusedMcp, {
      rpc: -32000,
      code: "idempotency_key_reused",
      status: 422,
      fields: null,
      message: "MCP error -32000: this idempotency key was used for a different request",
    });

    const office = await cell.mcp<Doc>("document_create", {
      title: "Office hours",
      content: "The leasing office is open from nine to five on weekdays and closed on Sundays.",
    });
    assert.deepEqual(
      { ...office, id: "", createdAt: "", updatedAt: "" },
      {
        id: "",
        orgId: world.orgId,
        propertyId: null,
        title: "Office hours",
        kind: "other",
        isPublic: false,
        content: "The leasing office is open from nine to five on weekdays and closed on Sundays.",
        createdAt: "",
        updatedAt: "",
      },
    );
    const missingTitleHttp = httpError(
      await as(cell.apiKey, "POST", "/documents", { content: "No title here." }),
    );
    const missingTitleMcp = await cell.mcpRejection("document_create", {
      content: "No title here.",
    });
    assert.deepEqual(missingTitleHttp, {
      status: 422,
      code: "validation_error",
      message: "invalid request body",
      issues: [{ code: "invalid_type", path: "title" }],
    });
    assert.deepEqual(missingTitleMcp, {
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: ["title"],
    });

    const foreignPropertyHttp = httpError(
      await as(other.apiKey, "POST", "/documents", laundryInput, {
        "idempotency-key": "laundry-create",
      }),
    );
    const foreignPropertyMcp = await cell.mcpRejection(
      "document_create",
      { ...laundryInput, idempotencyKey: "laundry-create" },
      other.apiKey,
      { message: true },
    );
    assert.deepEqual(foreignPropertyHttp, {
      status: 422,
      code: "validation_error",
      message: "property not found in this organization",
      issues: [{ path: "propertyId" }],
    });
    assert.deepEqual(foreignPropertyMcp, {
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: ["propertyId"],
      message: "MCP error -32602: property not found in this organization",
    });
    const birchLaundry = (
      await as(
        other.apiKey,
        "POST",
        "/documents",
        { ...laundryInput, propertyId: birchProperty },
        { "idempotency-key": "laundry-create" },
      )
    ).body as Doc;
    assert.notEqual(birchLaundry.id, laundry.id);
    assert.deepEqual([birchLaundry.orgId, birchLaundry.propertyId], [other.orgId, birchProperty]);

    const before = {
      http: (await cell.api<Collections>("GET", collectionsPath)) as Collections,
      mcp: await cell.mcp<Collections>("document_collections", { propertyId: home }),
    };
    assert.deepEqual(before, {
      http: { collectionIds: [], alwaysIncludedCollectionIds: [] },
      mcp: { collectionIds: [], alwaysIncludedCollectionIds: [] },
    });
    const publishedHttp = await cell.api("PUT", `/documents/${laundry.id}/visibility`, {
      isPublic: true,
    });
    const publishedMcp = await cell.mcp("document_visibility", { id: office.id, isPublic: true });
    assert.deepEqual(publishedHttp, { id: laundry.id, isPublic: true });
    assert.deepEqual(publishedMcp, { id: office.id, isPublic: true });
    const published = {
      http: sortedCollections(await cell.api<Collections>("GET", collectionsPath)),
      mcp: sortedCollections(
        await cell.mcp<Collections>("document_collections", { propertyId: home }),
      ),
    };
    const expectedPublished = sortedCollections({
      collectionIds: [laundry.id, office.id],
      alwaysIncludedCollectionIds: [office.id],
    });
    assert.deepEqual(published, { http: expectedPublished, mcp: expectedPublished });
    const birchCollections = {
      http: sortedCollections(
        (await as(other.apiKey, "GET", `/properties/${birchProperty}/document-collections`))
          .body as Collections,
      ),
      mcp: sortedCollections(
        await cell.mcp<Collections>(
          "document_collections",
          { propertyId: birchProperty },
          other.apiKey,
        ),
      ),
    };
    const birchExpected = {
      collectionIds: [birchNotice.id],
      alwaysIncludedCollectionIds: [birchNotice.id],
    };
    assert.deepEqual(birchCollections, { http: birchExpected, mcp: birchExpected });

    const strayHttp = httpError(
      await as(cell.apiKey, "PUT", `/documents/${laundry.id}/visibility`, {
        isPublic: false,
        propertyId: home,
      }),
    );
    const strayMcp = await cell.mcpRejection("document_visibility", {
      id: laundry.id,
      isPublic: false,
      propertyId: home,
    });
    const visibilityRetry = { id: laundry.id, isPublic: true, idempotencyKey: "visibility-retry" };
    const retriedMcp = [
      await cell.mcp("document_visibility", visibilityRetry),
      await cell.mcp("document_visibility", visibilityRetry),
    ];
    const strayKeyMcp = await cell.mcpRejection("document_visibility", {
      ...visibilityRetry,
      isPublic: false,
    });
    assert.deepEqual(strayHttp, {
      status: 422,
      code: "validation_error",
      message: "invalid request body",
      issues: [{ code: "unrecognized_keys", path: "", keys: ["propertyId"] }],
    });
    assert.deepEqual(strayMcp, {
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: [""],
      keys: ["propertyId"],
    });
    assert.deepEqual(retriedMcp, [
      { id: laundry.id, isPublic: true },
      { id: laundry.id, isPublic: true },
    ]);
    assert.deepEqual(strayKeyMcp, {
      rpc: -32000,
      code: "idempotency_key_reused",
      status: 422,
      fields: null,
    });

    const notFoundHttp = {
      status: 404,
      code: "not_found",
      message: "document not found",
      issues: null,
    };
    const notFoundMcp = {
      rpc: -32000,
      code: "not_found",
      status: 404,
      fields: null,
      message: "MCP error -32000: document not found",
    };
    const settled = stored(world.orgId);
    const foreign = {
      collectionsHttp: httpError(await as(other.apiKey, "GET", collectionsPath)),
      collectionsMcp: await cell.mcpRejection(
        "document_collections",
        { propertyId: home },
        other.apiKey,
        { message: true },
      ),
      visibilityHttp: httpError(
        await as(other.apiKey, "PUT", `/documents/${laundry.id}/visibility`, { isPublic: false }),
      ),
      visibilityMcp: await cell.mcpRejection(
        "document_visibility",
        { id: office.id, isPublic: false },
        other.apiKey,
        { message: true },
      ),
      getHttp: httpError(await as(other.apiKey, "GET", `/documents/${laundry.id}`)),
      getMcp: await cell.mcpRejection("document_get", { id: laundry.id }, other.apiKey, {
        message: true,
      }),
      updateHttp: httpError(
        await as(other.apiKey, "PUT", `/documents/${laundry.id}`, {
          ...laundryInput,
          propertyId: birchProperty,
        }),
      ),
      updateMcp: await cell.mcpRejection(
        "document_update",
        { id: office.id, title: "Office hours", content: "Closed." },
        other.apiKey,
        { message: true },
      ),
      deleteHttp: httpError(await as(other.apiKey, "DELETE", `/documents/${laundry.id}`)),
      deleteMcp: await cell.mcpRejection("document_delete", { id: office.id }, other.apiKey, {
        message: true,
      }),
    };
    assert.deepEqual(foreign, {
      collectionsHttp: {
        status: 404,
        code: "not_found",
        message: "property not found",
        issues: null,
      },
      collectionsMcp: {
        rpc: -32000,
        code: "not_found",
        status: 404,
        fields: null,
        message: "MCP error -32000: property not found",
      },
      visibilityHttp: notFoundHttp,
      visibilityMcp: notFoundMcp,
      getHttp: notFoundHttp,
      getMcp: notFoundMcp,
      updateHttp: notFoundHttp,
      updateMcp: notFoundMcp,
      deleteHttp: notFoundHttp,
      deleteMcp: notFoundMcp,
    });
    assert.deepEqual(stored(world.orgId), settled);

    const ours = byTitle(
      [...seeded.map(({ id }) => id), laundry.id, office.id].map((id) => ({
        id,
        title: settled.find((row) => row.id === id)?.title ?? "",
      })),
    );
    const listHttp = await cell.api<{ items: Summary[]; nextCursor: string | null }>(
      "GET",
      "/documents",
    );
    const listMcp = await cell.mcp<{ items: Summary[]; nextCursor: string | null }>(
      "document_list",
      {},
    );
    assert.deepEqual(
      byTitle(listHttp.items).map(({ id, title }) => ({ id, title })),
      ours,
    );
    assert.deepEqual(byTitle(listMcp.items), byTitle(listHttp.items));
    assert.equal(listHttp.nextCursor, null);
    assert.ok(listHttp.items.every((item) => !("content" in item)));
    const homeList = await cell.api<{ items: Summary[] }>("GET", `/documents?propertyId=${home}`);
    const homeListMcp = await cell.mcp<{ items: Summary[] }>("document_list", { propertyId: home });
    assert.deepEqual(
      byTitle(homeList.items).map((item) => item.title),
      ["Laundry room", "Parking", "Pet policy"],
    );
    assert.deepEqual(byTitle(homeListMcp.items), byTitle(homeList.items));
    const birchList = {
      http: ((await as(other.apiKey, "GET", "/documents")).body as { items: Summary[] }).items,
      mcp: (await cell.mcp<{ items: Summary[] }>("document_list", {}, other.apiKey)).items,
    };
    const birchIds = [birchLaundry.id, birchNotice.id].sort();
    assert.deepEqual(
      {
        http: birchList.http.map((item) => item.id).sort(),
        mcp: birchList.mcp.map((item) => item.id).sort(),
      },
      { http: birchIds, mcp: birchIds },
    );

    const search = async (query: string, propertyId?: string, key = cell.apiKey) => {
      const body = { query, ...(propertyId ? { propertyId } : {}) };
      const http = ((await as(key, "POST", "/documents/search", body)).body as { hits: Hit[] })
        .hits;
      const mcp = (await cell.mcp<{ hits: Hit[] }>("document_search", body, key)).hits;
      assert.deepEqual(mcp, http);
      assert.ok(http.every((hit) => typeof hit.rank === "number"));
      return http;
    };
    const laundryHits = await search("laundry");
    assert.deepEqual(
      laundryHits.map((hit) => [
        hit.documentId,
        hit.documentTitle,
        hit.documentKind,
        hit.propertyId,
        hit.content,
      ]),
      [[laundry.id, "Laundry room", "policy", home, laundryInput.content]],
    );
    const officeHits = await search("leasing office", home);
    assert.deepEqual(
      officeHits.map((hit) => [hit.documentId, hit.propertyId]),
      [[office.id, null]],
    );
    const birchHits = await search("laundry", undefined, other.apiKey);
    assert.deepEqual(birchHits.map((hit) => hit.documentId).sort(), birchIds);
    const readHttp = await cell.api<Doc>("GET", `/documents/${laundry.id}`);
    const readMcp = await cell.mcp<Doc>("document_get", { id: laundry.id });
    assert.deepEqual(readMcp, readHttp);
    assert.deepEqual(
      byTitle(listHttp.items).find((item) => item.id === laundry.id),
      { ...summary(laundry), isPublic: true, updatedAt: readHttp.updatedAt },
    );
    assert.deepEqual({ ...readHttp, updatedAt: "" }, { ...laundry, isPublic: true, updatedAt: "" });

    const reader = JSON.parse(
      await cell.cli([
        "apikey",
        "create",
        "--org",
        world.orgId,
        "--name",
        "Document auditor",
        "--scopes",
        "read",
      ]),
    ) as { apiKey: string };
    const readerList = await cell.mcp<{ items: Summary[] }>("document_list", {}, reader.apiKey);
    assert.deepEqual(byTitle(readerList.items), byTitle(listHttp.items));
    const quiet = { title: "Quiet hours", content: "Quiet hours start at ten." };
    const readOnly = {
      createHttp: httpError(await as(reader.apiKey, "POST", "/documents", quiet)),
      createMcp: await cell.mcpRejection("document_create", quiet, reader.apiKey, {
        message: true,
      }),
      updateHttp: httpError(
        await as(reader.apiKey, "PUT", `/documents/${laundry.id}`, laundryInput),
      ),
      updateMcp: await cell.mcpRejection(
        "document_update",
        { id: laundry.id, ...laundryInput },
        reader.apiKey,
        { message: true },
      ),
    };
    const denied = (op: string) => ({
      http: {
        status: 403,
        code: "scope_denied",
        message: `${op} requires the write scope; this key has read`,
        issues: null,
      },
      mcp: {
        rpc: -32000,
        code: "scope_denied",
        status: 403,
        fields: null,
        message: `MCP error -32000: ${op} requires the write scope; this key has read`,
      },
    });
    assert.deepEqual(readOnly, {
      createHttp: denied("document.create").http,
      createMcp: denied("document.create").mcp,
      updateHttp: denied("document.update").http,
      updateMcp: denied("document.update").mcp,
    });
    assert.deepEqual(stored(world.orgId), settled);

    const replacedInput = {
      propertyId: home,
      title: "Laundry room",
      kind: "policy",
      content:
        "The Maple Court laundry room is in the basement. It now opens at six and closes at midnight. Machines take cards and coins.",
    };
    const replaced = await cell.api<Doc>("PUT", `/documents/${laundry.id}`, replacedInput);
    assert.deepEqual(
      { ...replaced, updatedAt: "" },
      { ...laundry, ...replacedInput, isPublic: false, updatedAt: "" },
    );
    assert.ok(replaced.updatedAt > laundry.updatedAt);
    const officeInput = {
      title: "Office hours",
      kind: "policy",
      content:
        "The leasing office is open from eight to six on weekdays and ten to two on Saturdays.",
    };
    const officeReplaced = await cell.mcp<Doc>("document_update", {
      id: office.id,
      ...officeInput,
    });
    assert.deepEqual(
      { ...officeReplaced, updatedAt: "" },
      { ...office, ...officeInput, isPublic: false, updatedAt: "" },
    );
    const badPropertyHttp = httpError(
      await as(cell.apiKey, "PUT", `/documents/${office.id}`, {
        ...officeInput,
        propertyId: birchProperty,
      }),
    );
    const badPropertyMcp = await cell.mcpRejection(
      "document_update",
      { id: office.id, ...officeInput, propertyId: birchProperty },
      cell.apiKey,
      { message: true },
    );
    assert.deepEqual(badPropertyHttp, {
      status: 422,
      code: "validation_error",
      message: "property not found in this organization",
      issues: [{ path: "propertyId" }],
    });
    assert.deepEqual(badPropertyMcp, {
      rpc: -32602,
      code: "validation_error",
      status: null,
      fields: ["propertyId"],
      message: "MCP error -32602: property not found in this organization",
    });
    const afterReplace = {
      collections: await cell.mcp<Collections>("document_collections", { propertyId: home }),
      midnight: (await search("midnight")).map((hit) => [hit.documentId, hit.content]),
      eleven: await search("eleven"),
      saturdays: (await search("saturdays", home)).map((hit) => hit.documentId),
      sundays: await search("sundays"),
    };
    assert.deepEqual(afterReplace, {
      collections: { collectionIds: [], alwaysIncludedCollectionIds: [] },
      midnight: [[laundry.id, replacedInput.content]],
      eleven: [],
      saturdays: [office.id],
      sundays: [],
    });

    const removed = await cell.mcp("document_delete", { id: office.id });
    assert.equal(removed, null);
    const gone = {
      getHttp: httpError(await as(cell.apiKey, "GET", `/documents/${office.id}`)),
      getMcp: await cell.mcpRejection("document_get", { id: office.id }, cell.apiKey, {
        message: true,
      }),
      again: await cell.mcpRejection("document_delete", { id: office.id }, cell.apiKey, {
        message: true,
      }),
      search: await search("leasing office", home),
    };
    assert.deepEqual(gone, {
      getHttp: notFoundHttp,
      getMcp: notFoundMcp,
      again: notFoundMcp,
      search: [],
    });

    const final = stored(world.orgId);
    assert.deepEqual(
      final.map((row) => [row.title, row.propertyId, row.kind, row.isPublic, row.chunks > 0]),
      [
        ["Laundry room", home, "policy", false, true],
        ["Parking", home, "policy", false, true],
        ["Pet policy", home, "policy", false, true],
      ],
    );
    assert.equal(final.find((row) => row.id === laundry.id)?.content, replacedInput.content);
    assert.deepEqual(
      cell
        .query<{ n: number }>(
          "select count(*) as n from document_chunks where document_id = ?",
          office.id,
        )
        .map((row) => row.n),
      [0],
    );
    assert.deepEqual(
      stored(other.orgId).map((row) => [row.id, row.propertyId, row.isPublic, row.content]),
      [
        [birchLaundry.id, birchProperty, false, laundryInput.content],
        [birchNotice.id, null, true, birchNotice.content],
      ].sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
    );

    const names = new Map<string | null, string>([
      [laundry.id, "laundry"],
      [office.id, "office"],
      [birchLaundry.id, "birch-laundry"],
      [birchNotice.id, "birch-notice"],
      [home, "home"],
      [birchProperty, "birch"],
      [null, "none"],
      ...seeded.map(({ id, title }) => [id, title] as [string, string]),
    ]);
    const doc = ({ id, orgId, propertyId, createdAt: _c, updatedAt: _u, ...rest }: Doc) => ({
      id: names.get(id),
      org: orgId === world.orgId ? "home" : "birch",
      propertyId: names.get(propertyId),
      ...rest,
    });
    const hit = ({ chunkId: _c, rank: _r, documentId, propertyId, ...rest }: Hit) => ({
      documentId: names.get(documentId),
      propertyId: names.get(propertyId),
      ...rest,
    });
    observe("documents", {
      created: { laundry: doc(laundry), office: doc(office), birch: doc(birchLaundry) },
      read: doc(readHttp),
      replaced: { laundry: doc(replaced), office: doc(officeReplaced) },
      list: byTitle(listHttp.items).map(({ id, propertyId, title, kind, isPublic }) => ({
        id: names.get(id),
        propertyId: names.get(propertyId),
        title,
        kind,
        isPublic,
      })),
      search: {
        laundry: laundryHits.map(hit),
        office: officeHits.map(hit),
        birch: birchHits
          .map(hit)
          .sort((a, b) => String(a.documentId).localeCompare(String(b.documentId))),
      },
      rejections: {
        reusedHttp,
        reusedMcp,
        missingTitleHttp,
        missingTitleMcp,
        foreignPropertyHttp,
        foreignPropertyMcp,
        strayHttp,
        strayMcp,
        strayKeyMcp,
        readOnly,
        badPropertyHttp,
        badPropertyMcp,
      },
      foreign,
      gone,
    });
  },
};
