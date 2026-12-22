// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * endpoint-family proof that row level security (ADR 0061) holds
 * for EVERY tenant-facing read path of Search, not just the search query:
 *
 *   search (dense / fts-only / hybrid), documents, collections (stats),
 *   summary, folders, nav units/outline, assets, revisions and the MCP
 *   `search` / `get_asset` tools.
 *
 * Tenant A seeds data through the real write paths as a throwaway
 * NON-privileged role (superusers and BYPASSRLS roles skip the policies, so
 * a privileged connection would prove nothing). Tenant B then reads every
 * family and must see nothing. The final block re-runs the key reads through
 * a client whose application-level tenant predicate has been REMOVED by a
 * monkeypatched query builder (tenant equality turned into an always-true
 * `$n IS NOT NULL`, `buildAccessSql` stubbed to empty) — the rows must STILL
 * be invisible, which is only possible if the database policy, not the
 * application SQL, is doing the isolating.
 *
 * Self-skips when TEST_POSTGRES_URL is unset.
 */

import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { pino } from "pino";
import express from "express";
import sharp from "sharp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AccessScope } from "../src/access-scope.js";
import { accessScopeFromPrincipal } from "../src/access-scope.js";
import type { RequestPrincipal } from "../src/request-principal.js";
import { collectionTableName } from "../src/collection-ddl.js";
import {
  createPostgresClient,
  type PostgresClient,
} from "../src/postgres-client.js";
import { createAssetStore, type AssetStore } from "../src/asset-store.js";
import {
  createRevisionStore,
  type RevisionStore,
} from "../src/revision-store.js";
import { runMigrations } from "../src/migrations.js";
import { createMcpHandlers } from "../src/handlers/mcp.js";

const CONNECTION = process.env.TEST_POSTGRES_URL;
const describeIfPg = CONNECTION ? describe : describe.skip;

const suffix = randomBytes(4).toString("hex");
const probeRole = `rls_fam_${suffix}`;
const probePassword = randomBytes(12).toString("hex");
/**
 * A dedicated fresh database: the shared test DB carries tables owned by the
 * admin role, which the probe role could not migrate — and RLS only bites on
 * tables the CONNECTING role owns (FORCE RLS), so a clean database where the
 * probe role creates every object is the only non-vacuous setup.
 */
const dbName = `rlsfam_${suffix}`;
const collection = `rlsfam${suffix}`;
const tenantA = `fam-a-${suffix}`;
const tenantB = `fam-b-${suffix}`;
/** Unique synthetic marker word; every seeded chunk contains it. */
const MARKER = `quarzmarker${suffix}`;
const VECTOR_SIZE = 8;
const QUERY_VECTOR = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8];
const DOC_A = "/akte-a/dok-1";
const DOC_A2 = "/akte-a/ordner-x/dok-2";
const ASSET_ID = `asset-${suffix}`;

const logger = pino({ level: "silent" });

function serviceScope(tenantId: string): AccessScope {
  return accessScopeFromPrincipal({
    userId: undefined,
    userGroups: [],
    tenantId,
    source: "service",
  });
}
// The asserted end-user path is covered by the MCP tests below, where the
// principal is a real user — no separate userScope helper is needed here.

type ToolResult = {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  isError?: boolean;
};
function textOf(result: ToolResult): string {
  const part = result.content.find((c) => c.type === "text");
  return part?.text ?? "";
}

describeIfPg("tenant isolation per endpoint family through RLS", () => {
  let admin: Pool;
  let probePool: Pool;
  let probeUrl = "";
  let pg: PostgresClient;
  let assets: AssetStore;
  let revisions: RevisionStore;
  let revisionId = "";

  beforeAll(async () => {
    admin = new Pool({ connectionString: CONNECTION, max: 2 });
    // afterAll force-terminates every backend on the probe database; a FATAL
    // 57P01 can still be in flight while pool.end() closes the socket, and
    // pg-pool re-emits it on the pool. Without a pool-level 'error' listener
    // that surfaces as an uncaught exception and fails the whole run even
    // though every test passed (seen on main CI for v0.38.0 in the mirror
    // extract test). Swallow it here: during teardown a terminated probe
    // connection is expected, not a failure.
    admin.on("error", () => undefined);
    // Throwaway owner role: no superuser, no BYPASSRLS — otherwise the
    // policies are skipped and the whole proof would be vacuous.
    await admin.query(`CREATE ROLE ${probeRole} LOGIN PASSWORD '${probePassword}'`);
    // Own database, owned by the probe role: on the shared test DB the
    // existing tables belong to the admin role and the probe could neither
    // migrate them nor be subject to FORCE RLS on them. In a fresh database
    // the probe role creates (and owns) every object itself.
    await admin.query(`CREATE DATABASE ${dbName} OWNER ${probeRole}`);
    // pgvector is NOT a trusted extension (its control file lacks the flag),
    // so only the superuser can install it — into the new database, before
    // the probe role migrates. `CREATE EXTENSION IF NOT EXISTS` in the
    // migration is then a permission-free no-op.
    const dbAdmin = new Pool({
      connectionString: (() => {
        const u = new URL(CONNECTION as string);
        u.pathname = `/${dbName}`;
        return u.toString();
      })(),
      max: 1,
    });
    await dbAdmin.query(`CREATE EXTENSION IF NOT EXISTS vector`);
    await dbAdmin.end();
    const url = new URL(CONNECTION as string);
    url.pathname = `/${dbName}`;
    url.username = probeRole;
    url.password = probePassword;
    probeUrl = url.toString();
    probePool = new Pool({ connectionString: probeUrl, max: 6 });
    // The pool afterAll terminates; the listener on `admin` does not cover it.
    probePool.on("error", () => undefined);

    // Full schema as the probe role: the tables it creates are owned by it,
    // so FORCE ROW LEVEL SECURITY applies to this connection for real.
    await runMigrations(probePool, logger, {
      ddlConfig: {
        vecType: "vector",
        cosineOps: "vector_cosine_ops",
        hnswM: 16,
        efConstruction: 128,
      },
    });

    pg = createPostgresClient({
      connectionString: probeUrl,
      logger,
      statementTimeoutMs: 0,
      statsFlushIntervalMs: 3_600_000,
    });
    const ensured = await pg.ensureCollection(collection, VECTOR_SIZE);
    expect(ensured.ok).toBe(true);

    assets = createAssetStore(probePool, { backend: "postgres" });
    await assets.ensureSchema();
    revisions = createRevisionStore(probePool);
    await revisions.ensureSchema();

    // ── Seed as tenant A through the real write paths ──
    const points = [
      {
        tenantId: tenantA,
        reference: `${DOC_A}_chunk_0`,
        baseRef: DOC_A,
        content: `${MARKER} geheimer Inhalt aus Akte A Kapitel eins`,
        prefix: "Zusammenfassung: geheime Akte A",
        title: "Dokument A",
        metadata: {},
        // parent_ref binds the chunk to its root document — the asset row ACL
        // (legacy branch) resolves get_asset through `chunk->>'parent_ref'`,
        // so the MCP control for tenant A needs it on the chunked rows.
        chunk: { chunk_index: 0, chunk_total: 2, chunk_size: 200, parent_ref: DOC_A },
        vector: [0.11, 0.21, 0.31, 0.41, 0.51, 0.61, 0.71, 0.81],
      },
      {
        tenantId: tenantA,
        reference: `${DOC_A}_chunk_1`,
        baseRef: DOC_A,
        content: `${MARKER} geheimer Inhalt aus Akte A Kapitel zwei`,
        metadata: {},
        chunk: { chunk_index: 1, chunk_total: 2, chunk_size: 200, parent_ref: DOC_A },
        vector: [0.12, 0.22, 0.32, 0.42, 0.52, 0.62, 0.72, 0.82],
      },
      {
        tenantId: tenantA,
        reference: `${DOC_A2}_chunk_0`,
        baseRef: DOC_A2,
        content: `${MARKER} zweite geheime Akte im Unterordner`,
        metadata: {},
        chunk: { chunk_index: 0, chunk_total: 1, chunk_size: 200, parent_ref: DOC_A2 },
        vector: [0.13, 0.23, 0.33, 0.43, 0.53, 0.63, 0.73, 0.83],
      },
    ];
    for (const point of points) {
      const r = await pg.upsert(point, collection);
      expect(r.ok).toBe(true);
    }

    // Turn chunk 0 of DOC_A into a section unit so the nav family
    // (outline/document units) has a non-vacuous control for tenant A.
    const navSeed = await pg.withTenantClient(
      serviceScope(tenantA),
      async (client) =>
        client.query(
          `UPDATE "${collectionTableName(collection)}"
              SET unit_id = $3, unit_type = 'section', section_id = 'sec-1',
                  section_path = ARRAY['Kapitel 1'], page_start = 1, page_end = 1
            WHERE base_ref = $1 AND reference = $2`,
          [DOC_A, `${DOC_A}_chunk_0`, `unit-${suffix}`],
        ),
    );
    expect(navSeed.ok).toBe(true);

    // Asset family: a real decodable PNG bound to no revision (legacy path).
    const png = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .png()
      .toBuffer();
    const put = await assets.put(
      {
        tenantId: tenantA,
        collection,
        assetId: ASSET_ID,
        kind: "figure",
        documentReference: DOC_A,
        revisionId: null,
        figureId: "fig-1",
        page: 1,
        bbox: [0, 0, 1, 1],
        mimeType: "image/png",
        data: png,
      },
      serviceScope(tenantA),
    );
    expect(put.ok).toBe(true);

    // Revision family: an open staging revision of tenant A.
    const rev = await revisions.createRevision({
      tenantId: tenantA,
      collection,
      reference: DOC_A,
      ttlMs: 600_000,
    });
    expect(rev.ok).toBe(true);
    if (rev.ok) revisionId = rev.result.revision.revisionId;
  }, 120_000);

  afterAll(async () => {
    await pg?.close().catch(() => undefined);
    await probePool?.end().catch(() => undefined);
    if (admin) {
      // The whole proof lives in its own database — dropping it removes the
      // collection table, every vs_* table and all seeded rows at once.
      await admin
        .query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`,
        )
        .catch(() => undefined);
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS ${probeRole}`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  }, 60_000);

  // ─── Control: tenant A sees its own data (the proof is non-vacuous) ───

  it("control: tenant A reads back every seeded family", async () => {
    const scope = serviceScope(tenantA);
    const search = await pg.search(MARKER, QUERY_VECTOR, 10, collection, scope);
    expect(search.ok).toBe(true);
    if (!search.ok) return;
    expect(search.result.length).toBeGreaterThanOrEqual(3);

    const docs = await pg.listDocuments(collection, scope);
    expect(docs.ok && docs.result.total).toBe(2);

    const stats = await pg.getCollectionStats(collection, scope);
    expect(stats.ok && stats.result.totalDocs).toBe(2);
    expect(stats.ok && stats.result.totalChunks).toBe(3);

    const summary = await pg.getSummary(collection, scope, DOC_A);
    expect(summary.ok && summary.result).not.toBeNull();

    const folders = await pg.listFolders(collection, scope);
    expect(folders.ok && folders.result.folders.length).toBeGreaterThan(0);

    const units = await pg.getDocumentUnits(collection, scope, DOC_A);
    expect(units.ok && units.result.units.length).toBeGreaterThan(0);

    const asset = await assets.get(
      { tenantId: tenantA, collection },
      ASSET_ID,
      "thumb",
      scope,
    );
    expect(asset.ok && asset.result).not.toBeNull();

    const state = await revisions.getRevisionState(
      { tenantId: tenantA, collection },
      revisionId,
    );
    expect(state.ok).toBe(true);
  });

  // ─── Family: search (dense / fts-only / hybrid) ───

  it("search family: tenant B gets zero hits in every mode", async () => {
    const search = pg.search.bind(pg);
    const scope = serviceScope(tenantB);
    const modes: Array<[string, Promise<Awaited<ReturnType<PostgresClient["search"]>>>]> = [
      ["dense", search(MARKER, QUERY_VECTOR, 50, collection, scope, undefined, false)],
      [
        "fts-only",
        search(
          MARKER,
          QUERY_VECTOR,
          50,
          collection,
          scope,
          undefined,
          true,
          false,
          0,
          4,
          undefined,
          undefined,
          undefined,
          true,
        ),
      ],
      ["hybrid", search(MARKER, QUERY_VECTOR, 50, collection, scope, undefined, true)],
    ];
    for (const [mode, promise] of modes) {
      const res = await promise;
      expect(res.ok, mode).toBe(true);
      if (!res.ok) continue;
      expect(res.result.length, mode).toBe(0);
    }
  });

  // ─── Family: documents ───

  it("documents family: tenant B sees no documents, text or units", async () => {
    const scope = serviceScope(tenantB);
    const doc = await pg.getDocument(collection, scope, DOC_A);
    expect(doc.ok && doc.result).toBeNull();

    const list = await pg.listDocuments(collection, scope);
    expect(list.ok && list.result.documents.length).toBe(0);
    expect(list.ok && list.result.total).toBe(0);

    const byPrefix = await pg.getDocumentsByPrefix(collection, scope, {
      pathPrefix: "/akte-a",
    });
    expect(byPrefix.ok && byPrefix.result.documents.length).toBe(0);
    expect(byPrefix.ok && byPrefix.result.total).toBe(0);

    const text = await pg.getDocumentText(collection, DOC_A, scope);
    expect(text.ok && text.result.content).toBe("");

    const units = await pg.getDocumentUnits(collection, scope, DOC_A);
    expect(units.ok && units.result.units.length).toBe(0);

    const outline = await pg.getOutline(collection, scope, DOC_A);
    expect(outline.ok && outline.result.entries.length).toBe(0);
    expect(outline.ok && outline.result.total).toBe(0);
  });

  // ─── Family: collections (registry visible, counts protected) ───

  it("collections family: tenant B sees zero counts (registry listing is tenant-neutral by design)", async () => {
    const scope = serviceScope(tenantB);
    const stats = await pg.getCollectionStats(collection, scope);
    expect(stats.ok && stats.result.totalDocs).toBe(0);
    expect(stats.ok && stats.result.totalChunks).toBe(0);

    const overview = await pg.getCollectionOverview(collection, scope);
    expect(overview.ok && overview.result.documents).toBe(0);
    expect(overview.ok && overview.result.chunks).toBe(0);

    // The vs_collection_config registry is tenant-neutral (Assumption, logged):
    // B may see the collection NAME, but every per-collection count is 0.
    const listed = await pg.listCollections(scope);
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const entry = listed.result.find((c) => c.collection === collection);
    expect(entry?.totalDocs).toBe(0);
    expect(entry?.totalChunks).toBe(0);
  });

  // ─── Family: summary ───

  it("summary family: tenant B sees no summaries", async () => {
    const scope = serviceScope(tenantB);
    const one = await pg.getSummary(collection, scope, DOC_A);
    expect(one.ok && one.result).toBeNull();

    const all = await pg.getSummaries(collection, scope);
    expect(all.ok && all.result.summaries.length).toBe(0);
    expect(all.ok && all.result.total).toBe(0);

    const missing = await pg.listDocumentsMissingSummary(collection, scope);
    expect(missing.ok && missing.result.length).toBe(0);
  });

  // ─── Family: folders ───

  it("folders family: tenant B sees an empty folder tree", async () => {
    const scope = serviceScope(tenantB);
    const folders = await pg.listFolders(collection, scope, { pathPrefix: "/akte-a" });
    expect(folders.ok && folders.result.folders.length).toBe(0);
    expect(folders.ok && folders.result.files).toBe(0);

    const found = await pg.findFolders(collection, scope, "ordner");
    expect(found.ok && found.result.matches.length).toBe(0);
  });

  // ─── Family: assets ───

  it("assets family: tenant B cannot read A's asset bytes or metadata", async () => {
    const scope = serviceScope(tenantB);
    const get = await assets.get(
      { tenantId: tenantB, collection },
      ASSET_ID,
      "thumb",
      scope,
    );
    expect(get.ok && get.result).toBeNull();

    const meta = await assets.getMeta({ tenantId: tenantB, collection }, ASSET_ID, scope);
    expect(meta.ok && meta.result).toBeNull();
  });

  // ─── Family: revisions ───

  it("revisions family: tenant B cannot see A's revision state", async () => {
    const state = await revisions.getRevisionState(
      { tenantId: tenantB, collection },
      revisionId,
    );
    expect(state.ok).toBe(false);
    if (state.ok) return;
    expect(state.error.code).toBe("REVISION_NOT_FOUND");
  });

  // ─── Family: MCP search / get_asset ───

  describe("MCP tools (real postgres + asset store, probe role)", () => {
    // The MCP session is principal-bound (principalFingerprint check), so
    // each tenant needs its own client connection — switching the principal
    // mid-session is rejected by design.
    async function connectAs(principal: RequestPrincipal): Promise<{ client: Client; close: () => Promise<void> }> {
      const handlers = createMcpHandlers({
        embeddingClient: {
          embed: async () => ({ ok: true, result: { vector: Array(VECTOR_SIZE).fill(0.1) } }),
        },
        postgresClient: pg,
        sparseClient: null,
        queryCache: null,
        logger,
        assetStore: assets,
        renderCache: null,
        transactionConfig: {
          enforcement: "off",
          secret: "x".repeat(32),
          issuer: "o",
          audience: "vectorsearch",
          clockToleranceSeconds: 0,
          maxTtlSeconds: 300,
        },
        authzEnforcement: "off",
      } as never);
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as typeof req & { principal: RequestPrincipal }).principal = principal;
        next();
      });
      app.post("/mcp", handlers.post);
      app.get("/mcp", handlers.get);
      app.delete("/mcp", handlers.delete);
      const server = await new Promise<Server>((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
      });
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const client = new Client(
        { name: "rls-families-test", version: "1" },
        { capabilities: {} },
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)),
      );
      return {
        client,
        close: async () => {
          await client.close().catch(() => undefined);
          handlers.close();
          await new Promise<void>((resolve, reject) =>
            server.close((e) => (e ? reject(e) : resolve())),
          ).catch(() => undefined);
        },
      };
    }

    it("MCP search: tenant B's user gets zero results for A's marker", async () => {
      const conn = await connectAs({
        userId: "b-user",
        userGroups: [],
        tenantId: tenantB,
        source: "asserted",
      });
      try {
        const res = (await conn.client.callTool({
          name: "search",
          arguments: { query: MARKER, collection, limit: 10 },
        })) as ToolResult;
        const payload = JSON.parse(textOf(res)) as { results: unknown[]; count: number };
        expect(payload.results.length).toBe(0);
        expect(payload.count).toBe(0);

        const img = (await conn.client.callTool({
          name: "get_asset",
          arguments: { asset_id: ASSET_ID, collection, variant: "thumb" },
        })) as ToolResult;
        expect(img.content.some((c) => c.type === "image")).toBe(false);
        expect(textOf(img)).toContain("No authorized image asset found");
      } finally {
        await conn.close();
      }
    });

    it("MCP control: tenant A's user sees the marker and the image", async () => {
      const conn = await connectAs({
        userId: "a-user",
        userGroups: [],
        tenantId: tenantA,
        source: "asserted",
      });
      try {
        const res = (await conn.client.callTool({
          name: "search",
          arguments: { query: MARKER, collection, limit: 10 },
        })) as ToolResult;
        const payload = JSON.parse(textOf(res)) as { results: unknown[]; count: number };
        expect(payload.count).toBeGreaterThanOrEqual(1);

        const img = (await conn.client.callTool({
          name: "get_asset",
          arguments: { asset_id: ASSET_ID, collection, variant: "thumb" },
        })) as ToolResult;
        expect(img.isError).toBeFalsy();
        expect(img.content.some((c) => c.type === "image")).toBe(true);
      } finally {
        await conn.close();
      }
    });
  });

  // ─── The decisive block: application predicate REMOVED via monkeypatch ───

  describe("with the application tenant predicate removed (monkeypatched query builder)", () => {
    let patchedPg: PostgresClient;
    let patchedAssets: AssetStore;
    let neutralized = 0;

    beforeAll(async () => {
      // Fresh module graph so ONLY this block sees the patched builder;
      // the describes above keep the real one.
      vi.resetModules();
      vi.doMock("../src/query-builder.js", async (importOriginal) => {
        const orig = (await importOriginal()) as typeof import("../src/query-builder.js");
        // Turn every emitted `tenant_id = $n` into the always-true
        // `$n IS NOT NULL` — parameter count and numbering stay intact, ACL
        // conditions stay. The intra-module calls inside query-builder.ts
        // use the local binding, so the exported build*Query wrappers must
        // be patched too, not just buildAccessSql.
        const neutralize = (r: { sql: string; params: unknown[] }) => {
          // CAST(... AS text) keeps the parameter typed: a bare
          // `$n IS NOT NULL` can leave Postgres unable to infer the type
          // (42P18) when the tenant parameter appeared nowhere else.
          const sql = r.sql.replace(
            /(?:[A-Za-z0-9_"]*\.)?tenant_id = \$(\d+)/g,
            "CAST($$$1 AS text) IS NOT NULL",
          );
          if (sql !== r.sql) neutralized += 1;
          return { sql, params: r.params };
        };
        return {
          ...orig,
          buildAccessSql: () => "",
          buildDenseQuery: (...a: Parameters<typeof orig.buildDenseQuery>) =>
            neutralize(orig.buildDenseQuery(...a)),
          buildBinaryDenseQuery: (...a: Parameters<typeof orig.buildBinaryDenseQuery>) =>
            neutralize(orig.buildBinaryDenseQuery(...a)),
          buildFtsQuery: (...a: Parameters<typeof orig.buildFtsQuery>) =>
            neutralize(orig.buildFtsQuery(...a)),
          buildHybridQuery: (...a: Parameters<typeof orig.buildHybridQuery>) =>
            neutralize(orig.buildHybridQuery(...a)),
        };
      });
      const pc = await import("../src/postgres-client.js");
      const as = await import("../src/asset-store.js");
      patchedPg = pc.createPostgresClient({
        connectionString: probeUrl,
        logger,
        statementTimeoutMs: 0,
        statsFlushIntervalMs: 3_600_000,
      });
      patchedAssets = as.createAssetStore(probePool, { backend: "postgres" });
    }, 60_000);

    afterAll(async () => {
      await patchedPg?.close().catch(() => undefined);
      vi.doUnmock("../src/query-builder.js");
    });

    it("sanity: tenant A still reads its own rows through the patched client", async () => {
      const scope = serviceScope(tenantA);
      const search = await patchedPg.search(MARKER, QUERY_VECTOR, 10, collection, scope);
      expect(search.ok, JSON.stringify(search.ok ? null : search.error)).toBe(true);
      if (!search.ok) return;
      expect(search.result.length).toBeGreaterThanOrEqual(3);
      const list = await patchedPg.listDocuments(collection, scope);
      expect(list.ok && list.result.total).toBe(2);
    });

    it("tenant B STILL sees nothing without the application predicate", async () => {
      const scope = serviceScope(tenantB);
      const search = patchedPg.search.bind(patchedPg);
      const modes: Array<[string, Promise<Awaited<ReturnType<PostgresClient["search"]>>>]> = [
        ["dense", search(MARKER, QUERY_VECTOR, 50, collection, scope, undefined, false)],
        [
          "fts-only",
          search(
            MARKER,
            QUERY_VECTOR,
            50,
            collection,
            scope,
            undefined,
            true,
            false,
            0,
            4,
            undefined,
            undefined,
            undefined,
            true,
          ),
        ],
        ["hybrid", search(MARKER, QUERY_VECTOR, 50, collection, scope, undefined, true)],
      ];
      for (const [mode, promise] of modes) {
        const res = await promise;
        expect(res.ok, mode).toBe(true);
        if (!res.ok) continue;
        expect(res.result.length, mode).toBe(0);
      }

      const doc = await patchedPg.getDocument(collection, scope, DOC_A);
      expect(doc.ok && doc.result).toBeNull();
      const list = await patchedPg.listDocuments(collection, scope);
      expect(list.ok && list.result.total).toBe(0);
      const folders = await patchedPg.listFolders(collection, scope);
      expect(folders.ok && folders.result.folders.length).toBe(0);
      expect(folders.ok && folders.result.files).toBe(0);
      const summaries = await patchedPg.getSummaries(collection, scope);
      expect(summaries.ok && summaries.result.total).toBe(0);
      const stats = await patchedPg.getCollectionStats(collection, scope);
      expect(stats.ok && stats.result.totalDocs).toBe(0);
      expect(stats.ok && stats.result.totalChunks).toBe(0);
      const units = await patchedPg.getDocumentUnits(collection, scope, DOC_A);
      expect(units.ok && units.result.units.length).toBe(0);
      const asset = await patchedAssets.get(
        { tenantId: tenantB, collection },
        ASSET_ID,
        "thumb",
        scope,
      );
      expect(asset.ok && asset.result).toBeNull();
    });

    it("the neutralization actually fired (the patch was not a no-op)", () => {
      expect(neutralized).toBeGreaterThan(0);
    });
  });
});
