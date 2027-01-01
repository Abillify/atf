// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Integration tests for the v2 search filters + figure lookup
 * against a REAL PostgreSQL + pgvector instance. These verify the SQL-level
 * behaviour the handler/unit tests cannot:
 *
 *   - the v2 unit filter (UNIT_FILTER_V2) actually filters on the real indexed
 *     columns: unit_type / figure_kind (equality), page range (overlap),
 *     section_path (array-prefix);
 *   - PostgresClient.lookupFigureUnits resolves referenced figures within a
 *     document, honouring tenant/ACL/visibility (never leaks a foreign document
 *     or a row the caller's ACL forbids);
 *   - `/v2/search` names the stored document version of every hit, with one
 *     query per search and never the version of another tenant.
 *
 * Self-skips when TEST_POSTGRES_URL is unset (matching the other DB suites).
 *
 *   TEST_POSTGRES_URL=postgres://user:pw@localhost:5432/db npx vitest run
 */

import { createHash } from "node:crypto";
import express from "express";
import request from "supertest";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import type { DocumentVersion } from "@atf/extract-contract";
import { Client, Pool } from "pg";
import { pino } from "pino";
import {
	createPostgresClient,
	type PostgresClient,
	type SearchFilter,
} from "../src/postgres-client.js";
import { collectionTableName } from "../src/collection-ddl.js";
import { UNIT_FILTER_V2, type UnitFilterV2 } from "../src/metadata.js";
import type { AccessScope } from "../src/access-scope.js";
import { createBatchWorker } from "../src/batch-worker.js";
import type { EmbeddingClient } from "../src/embedding-client.js";
import { createSearchHandler } from "../src/handlers/search.js";
import { createSearchV2Handler } from "../src/handlers/search-v2.js";
import { createRevisionStore, type RevisionStore } from "../src/revision-store.js";

const CONNECTION = process.env.TEST_POSTGRES_URL;
const describeIfPg = CONNECTION ? describe : describe.skip;

const VECTOR_SIZE = 8;
const TENANT = `v2test-${Date.now()}`;
const logger = pino({ level: "silent" });
const zeroVector = new Array<number>(VECTOR_SIZE).fill(0);

function serviceScope(tenantId = TENANT): AccessScope {
	return {
		principal: {
			userId: undefined,
			userGroups: [],
			scopes: [],
			source: "asserted",
		},
		userId: undefined,
		userGroups: [],
		tenantId,
		scopes: [],
		service: true,
	};
}

function userScope(
	userId: string,
	userGroups: string[] = [],
	tenantId = TENANT,
): AccessScope {
	return {
		principal: { userId, userGroups, scopes: [], source: "asserted" },
		userId,
		userGroups,
		tenantId,
		scopes: [],
		service: false,
	};
}

function withUnitFilter(unit: UnitFilterV2): SearchFilter {
	const filter: SearchFilter = {};
	(filter as SearchFilter & { [UNIT_FILTER_V2]?: UnitFilterV2 })[
		UNIT_FILTER_V2
	] = unit;
	return filter;
}

describeIfPg(
	"v2 search filters + figure lookup · real postgres (task 3.7)",
	() => {
		let pool: Pool;
		let pg: PostgresClient;
		const collection = `v2test_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
		const table = collectionTableName(collection);

		async function insertUnit(row: {
			unitId: string;
			baseRef: string;
			content: string;
			unitType?: string;
			figureKind?: string | null;
			sectionPath?: string[] | null;
			pageStart?: number | null;
			pageEnd?: number | null;
			figureId?: string | null;
			assetId?: string | null;
			bbox?: number[] | null;
			allowedUsers?: string[];
		}): Promise<void> {
			const meta: Record<string, unknown> = {
				unit_id: row.unitId,
				...(row.unitType ? { unit_type: row.unitType } : {}),
				...(row.figureKind ? { figure_kind: row.figureKind } : {}),
				...(row.sectionPath ? { section_path: row.sectionPath } : {}),
				...(row.pageStart != null ? { page_start: row.pageStart } : {}),
				...(row.pageEnd != null ? { page_end: row.pageEnd } : {}),
				...(row.figureId ? { figure_id: row.figureId } : {}),
				...(row.assetId ? { asset_id: row.assetId } : {}),
				...(row.bbox ? { bbox: row.bbox } : {}),
			};
			await pool.query(
				`INSERT INTO "${table}"
         (tenant_id, reference, base_ref, is_latest, content, vector, metadata,
          unit_id, unit_type, section_path, page_start, page_end, figure_kind,
          allowed_users, allowed_groups)
       VALUES ($1,$2,$3,TRUE,$4,$5::vector,$6::jsonb,$7,$8,$9::text[],$10,$11,$12,$13::text[],$14::text[])`,
				[
					TENANT,
					`${row.baseRef}::${row.unitId}`,
					row.baseRef,
					row.content,
					JSON.stringify(zeroVector),
					JSON.stringify(meta),
					row.unitId,
					row.unitType ?? null,
					row.sectionPath ?? null,
					row.pageStart ?? null,
					row.pageEnd ?? null,
					row.figureKind ?? null,
					row.allowedUsers ?? [],
					[],
				],
			);
		}

		beforeAll(async () => {
			pool = new Pool({ connectionString: CONNECTION });
			pg = createPostgresClient({
				connectionString: CONNECTION ?? "",
				logger,
				statsFlushIntervalMs: 3_600_000,
			});
			const ensured = await pg.ensureCollection(collection, VECTOR_SIZE);
			expect(ensured.ok).toBe(true);

			await insertUnit({
				unitId: "c1",
				baseRef: "docA",
				content: "chunk one",
				unitType: "chunk",
				sectionPath: ["4 Antragseingang", "4.2 Anmeldung"],
				pageStart: 37,
				pageEnd: 38,
			});
			await insertUnit({
				unitId: "t1",
				baseRef: "docA",
				content: "table one",
				unitType: "table",
				sectionPath: ["4 Antragseingang"],
				pageStart: 40,
				pageEnd: 40,
			});
			await insertUnit({
				unitId: "f1",
				baseRef: "docA",
				content: "Abbildung 12: Maske WE01\ndesc",
				unitType: "figure",
				figureKind: "ui_mask",
				sectionPath: ["4 Antragseingang", "4.2 Anmeldung"],
				pageStart: 37,
				pageEnd: 37,
				figureId: "fig-12",
				assetId: "asset-12",
				bbox: [0.1, 0.2, 0.3, 0.4],
			});
			await insertUnit({
				unitId: "f2",
				baseRef: "docA",
				content: "Abbildung 99: Prozess\ndesc",
				unitType: "figure",
				figureKind: "bpmn",
				sectionPath: ["5 Versand"],
				pageStart: 60,
				pageEnd: 60,
				figureId: "fig-99",
				assetId: "asset-99",
				bbox: [0.5, 0.5, 0.6, 0.6],
			});
			// A restricted figure in the same document, visible only to "vip".
			await insertUnit({
				unitId: "f3",
				baseRef: "docA",
				content: "Abbildung 7: geheim",
				unitType: "figure",
				figureKind: "drawing",
				pageStart: 37,
				pageEnd: 37,
				figureId: "fig-7",
				assetId: "asset-7",
				allowedUsers: ["vip"],
			});
			// A figure in a DIFFERENT document that shares a figure id — must not leak.
			await insertUnit({
				unitId: "b1",
				baseRef: "docB",
				content: "other doc figure",
				unitType: "figure",
				figureKind: "ui_mask",
				figureId: "fig-12",
				assetId: "asset-B12",
				pageStart: 1,
				pageEnd: 1,
			});
		});

		afterAll(async () => {
			await pool
				?.query(`DROP TABLE IF EXISTS "${table}" CASCADE`)
				.catch(() => {});
			await pg?.close();
			await pool?.end();
		});

		const search = (filter: SearchFilter) =>
			pg.search(
				"query",
				zeroVector,
				50,
				collection,
				serviceScope(),
				filter,
				false,
			);

		it("unit_type filters to figures only", async () => {
			const res = await search(withUnitFilter({ unitType: "figure" }));
			expect(res.ok).toBe(true);
			if (!res.ok) return;
			const types = new Set(
				res.result.map((r) => (r.metadata as { unit_type?: string }).unit_type),
			);
			expect(types).toEqual(new Set(["figure"]));
		});

		it("figure_kind filters to a single kind", async () => {
			const res = await search(
				withUnitFilter({ unitType: "figure", figureKind: "bpmn" }),
			);
			expect(res.ok).toBe(true);
			if (!res.ok) return;
			expect(res.result.map((r) => r.reference)).toEqual(["docA::f2"]);
		});

		it("pages filters by range overlap", async () => {
			const res = await search(withUnitFilter({ pageStart: 37, pageEnd: 38 }));
			expect(res.ok).toBe(true);
			if (!res.ok) return;
			const refs = new Set(res.result.map((r) => r.reference));
			// c1 (37-38) and f1 (37) overlap; t1 (40) and f2 (60) do not.
			expect(refs.has("docA::c1")).toBe(true);
			expect(refs.has("docA::f1")).toBe(true);
			expect(refs.has("docA::t1")).toBe(false);
			expect(refs.has("docA::f2")).toBe(false);
		});

		it("section_prefix filters by section_path array prefix", async () => {
			const res = await search(
				withUnitFilter({ sectionPrefix: ["4 Antragseingang", "4.2 Anmeldung"] }),
			);
			expect(res.ok).toBe(true);
			if (!res.ok) return;
			const refs = new Set(res.result.map((r) => r.reference));
			// c1 and f1 are under "4 / 4.2"; t1 is only under "4"; f2 is under "5".
			expect(refs.has("docA::c1")).toBe(true);
			expect(refs.has("docA::f1")).toBe(true);
			expect(refs.has("docA::t1")).toBe(false);
			expect(refs.has("docA::f2")).toBe(false);
		});

		it("lookupFigureUnits resolves referenced figures within the document", async () => {
			const res = await pg.lookupFigureUnits(
				collection,
				serviceScope(),
				"docA",
				["fig-12", "fig-99"],
			);
			expect(res.ok).toBe(true);
			if (!res.ok) return;
			const byId = new Map(res.result.map((f) => [f.figure_id, f]));
			expect(byId.get("fig-12")).toMatchObject({
				asset_id: "asset-12",
				figure_kind: "ui_mask",
				caption: "Abbildung 12: Maske WE01",
				page: 37,
				bbox: [0.1, 0.2, 0.3, 0.4],
			});
			expect(byId.get("fig-99")).toMatchObject({
				figure_kind: "bpmn",
				asset_id: "asset-99",
				page: 60,
			});
		});

		it("lookupFigureUnits never leaks a figure from another document", async () => {
			const res = await pg.lookupFigureUnits(
				collection,
				serviceScope(),
				"docA",
				["fig-12"],
			);
			expect(res.ok).toBe(true);
			if (!res.ok) return;
			// Only docA's fig-12 (asset-12), never docB's fig-12 (asset-B12).
			expect(res.result.map((f) => f.asset_id)).toEqual(["asset-12"]);
		});

		it("lookupFigureUnits honours the row ACL (restricted figure hidden)", async () => {
			const denied = await pg.lookupFigureUnits(
				collection,
				userScope("nobody"),
				"docA",
				["fig-7"],
			);
			expect(denied.ok).toBe(true);
			if (!denied.ok) return;
			expect(denied.result).toHaveLength(0);

			const allowed = await pg.lookupFigureUnits(
				collection,
				userScope("vip"),
				"docA",
				["fig-7"],
			);
			expect(allowed.ok).toBe(true);
			if (!allowed.ok) return;
			expect(allowed.result.map((f) => f.figure_id)).toEqual(["fig-7"]);
		});
	},
);

describeIfPg("/v2/search document version · real postgres", () => {
	const tenantA = `${TENANT}-ver-a`;
	const tenantB = `${TENANT}-ver-b`;
	const collection = `v2ver_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
	const vector = new Array<number>(VECTOR_SIZE).fill(0.1);
	const embedding: EmbeddingClient = {
		embed: async () => ({ ok: true, result: { vector } }),
		embedBatch: async (texts: string[]) => ({
			ok: true,
			result: { vectors: texts.map(() => vector) },
		}),
	};
	type Hit = Record<string, unknown> & { base_ref: string };
	let pool: Pool;
	let pg: PostgresClient;
	let store: RevisionStore;

	async function ingest(
		tenantId: string,
		reference: string,
		text: string,
		version?: DocumentVersion,
		metadata?: Record<string, unknown>,
	): Promise<string> {
		const created = await store.createRevision({
			tenantId,
			collection,
			reference,
			ttlMs: 60_000,
		});
		if (!created.ok) throw new Error(`create failed: ${created.error.code}`);
		const { revisionId } = created.result.revision;
		const records = [
			{
				type: "document.begin",
				contract: "atf-extract/2.1.0",
				reference,
				source: {
					filename: reference,
					mimeType: "application/pdf",
					bytes: 1,
					sha256: "a".repeat(64),
				},
				pipeline: { extractor: "test" },
				pageCount: 1,
				...(version ? { version } : {}),
				...(metadata ? { metadata } : {}),
			},
			{
				type: "page",
				page: 1,
				size: { wPt: 595, hPt: 842 },
				class: "text",
				blocks: [{ type: "paragraph", id: "p1-b1", page: 1, text }],
				assets: [],
				warnings: [],
			},
			{ type: "document.end", reference, pageCount: 1 },
		];
		for (const [seq, record] of records.entries()) {
			const body = Buffer.from(`${JSON.stringify(record)}\n`);
			const staged = await store.stageBatch({
				tenantId,
				collection,
				revisionId,
				seq,
				body,
				contentDigest: createHash("sha256").update(body).digest("hex"),
				ttlMs: 60_000,
			});
			if (!staged.ok) throw new Error(`stage failed: ${staged.error.code}`);
		}
		const worker = createBatchWorker(pool, embedding, {
			intervalMs: 0,
			onlyTenantId: tenantId,
		});
		await worker.drain();
		worker.stop();
		const committed = await store.finalCommit({
			tenantId,
			collection,
			revisionId,
		});
		if (!committed.ok) throw new Error(`commit failed: ${committed.error.code}`);
		return revisionId;
	}

	function app(tenantId: string) {
		const server = express();
		server.use(express.json(), express.text());
		server.use((req, res, next) => {
			(req as typeof req & { principal: unknown }).principal = {
				userId: undefined,
				userGroups: undefined,
				tenantId,
				source: "service",
			};
			res.locals.collection = collection;
			next();
		});
		const reranker = {
			rerank: async (_query: string, documents: string[]) => ({
				ok: true,
				result: documents.map((_d, index) => ({ index, score: 0.5 + index / 100 })),
			}),
		};
		server.post(
			"/v2/search",
			createSearchV2Handler(embedding, pg, logger, {
				rerankerClient: reranker,
			} as never),
		);
		server.post("/search", createSearchHandler(embedding, pg, logger));
		return server;
	}

	async function hits(
		tenantId: string,
		body: Record<string, unknown> = {},
	): Promise<Map<string, Hit>> {
		const res = await request(app(tenantId))
			.post("/v2/search")
			.set("x-collection", collection)
			.send({ query: "Wartungshandbuch", limit: 20, ...body });
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		return new Map((res.body.results as Hit[]).map((h) => [h.base_ref, h]));
	}

	const v371: DocumentVersion = {
		label: "3.7.1",
		date: "2026-12-31",
		source: "explicit",
	};
	const dated: DocumentVersion = { date: "2025-06-01", source: "page_date" };

	beforeAll(async () => {
		pool = new Pool({ connectionString: CONNECTION });
		store = createRevisionStore(pool);
		await store.ensureSchema();
		pg = createPostgresClient({
			connectionString: CONNECTION ?? "",
			logger,
			statsFlushIntervalMs: 3_600_000,
		});
		expect((await pg.ensureCollection(collection, VECTOR_SIZE)).ok).toBe(true);
		await ingest(tenantA, "/v/labelled.pdf", "Wartungshandbuch Pumpe", v371);
		await ingest(tenantA, "/v/dated.pdf", "Wartungshandbuch Motor", dated);
		await ingest(tenantA, "/v/none.pdf", "Wartungshandbuch Ventil");
	}, 60_000);

	afterAll(async () => {
		await pg?.deleteCollection(collection).catch(() => {});
		for (const table of [
			"vs_ingest_batches",
			"vs_segments",
			"vs_document_revisions",
			"vs_revisions",
			"vs_document_sources",
			"vs_document_groups",
		]) {
			await pool
				?.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1)`, [
					[tenantA, tenantB],
				])
				.catch(() => {});
		}
		await pg?.close();
		await pool?.end();
	});

	function expectVersions(page: Map<string, Hit>): void {
		expect([...page.keys()].sort()).toEqual([
			"/v/dated.pdf",
			"/v/labelled.pdf",
			"/v/none.pdf",
		]);
		expect(page.get("/v/labelled.pdf")).toMatchObject({
			version: "3.7.1",
			version_info: v371,
		});
		expect(page.get("/v/dated.pdf")?.version).toBe("2025-06-01");
		expect(page.get("/v/dated.pdf")?.version_info).toEqual(dated);
		expect(page.get("/v/none.pdf")).not.toHaveProperty("version");
		expect(page.get("/v/none.pdf")).not.toHaveProperty("version_info");
	}

	it.each([
		["hybrid", { hybrid: true }],
		["dense", { hybrid: false }],
		["identifier filter off", { hybrid: true, identifier_search: false }],
		["rerank", { rerank: true }],
		["group_by document", { group_by: "document" }],
		["group_by section", { group_by: "section" }],
		["expand document", { expand: "document" }],
		["rerank + group + expand", { rerank: true, group_by: "document", expand: "page" }],
	])("names each document's own version: %s", async (_name, body) => {
		expectVersions(await hits(tenantA, body));
	});

	it("loads the versions of a page with a single query", async () => {
		const spy = vi.spyOn(Client.prototype, "query");
		try {
			expect((await hits(tenantA)).size).toBe(3);
			const lookups = spy.mock.calls.filter((call) =>
				String(call[0]).includes("document_info->'version'"),
			);
			expect(lookups).toHaveLength(1);
		} finally {
			spy.mockRestore();
		}
	});

	it("leaves the v1 /search response without the version", async () => {
		const res = await request(app(tenantA))
			.post("/search")
			.set("x-collection", collection)
			.set("content-type", "text/plain")
			.send("Wartungshandbuch");
		expect(res.status, JSON.stringify(res.body)).toBe(200);
		expect(res.body.results).toHaveLength(3);
		for (const result of res.body.results) {
			expect(result).not.toHaveProperty("document_version");
			expect(result).not.toHaveProperty("version");
			expect(result).not.toHaveProperty("version_info");
		}
	});

	it("names the new version once a new revision is committed", async () => {
		const reference = "/n/switch.pdf";
		const find = { query: "Umschalttest", hybrid: true };
		await ingest(tenantA, reference, "Umschalttest alt", {
			label: "1.0",
			source: "explicit",
		});
		expect((await hits(tenantA, find)).get(reference)?.version).toBe("1.0");
		await ingest(tenantA, reference, "Umschalttest neu", {
			label: "1.1",
			source: "explicit",
		});
		const hit = (await hits(tenantA, find)).get(reference);
		expect(hit?.version).toBe("1.1");
		expect(hit?.content).toContain("Umschalttest neu");
	});

	it("names the confirmed version until a new revision replaces it, v2 only", async () => {
		const reference = "/c/confirmed.pdf";
		const find = { query: "Bestaetigungstest", hybrid: true };
		const label = (value: string): DocumentVersion => ({ label: value, source: "explicit" });
		const revisionId = await ingest(tenantA, reference, "Bestaetigungstest alt", label("1.0"), {
			content_fingerprint: "fp-1",
		});
		expect((await hits(tenantA, find)).get(reference)).not.toHaveProperty("confirmed_version");
		const confirmed = await store.confirmRevision({
			tenantId: tenantA,
			collection,
			reference,
			revisionId,
			contentFingerprint: "fp-1",
			version: label("2.0"),
			mayAccess: () => true,
		});
		expect(confirmed.ok).toBe(true);
		expect((await hits(tenantA, find)).get(reference)).toMatchObject({
			version: "1.0",
			confirmed_version: "2.0",
		});
		const v1 = await request(app(tenantA))
			.post("/search")
			.set("x-collection", collection)
			.set("content-type", "text/plain")
			.send("Bestaetigungstest");
		expect(v1.status).toBe(200);
		expect(v1.body.results.length).toBeGreaterThan(0);
		for (const result of v1.body.results) {
			expect(result).not.toHaveProperty("confirmed_version");
		}
		await ingest(tenantA, reference, "Bestaetigungstest neu", label("3.0"));
		const next = (await hits(tenantA, find)).get(reference);
		expect(next?.version).toBe("3.0");
		expect(next).not.toHaveProperty("confirmed_version");
	});

	it("never returns another tenant's version, even for the same revision id", async () => {
		const own = await ingest(tenantB, "/b/own.pdf", "Wartungshandbuch B");
		await ingest(tenantB, "/b/versioned.pdf", "Wartungshandbuch B2", {
			label: "B-9",
			source: "explicit",
		});
		// Tenant A (and another collection of tenant B) hold a versioned row under
		// the revision id of tenant B's unversioned document. The primary key
		// allows it, and the superuser test role bypasses RLS, so only the
		// explicit tenant + collection predicate separates them.
		for (const [tenantId, col] of [
			[tenantA, collection],
			[tenantB, `${collection}_other`],
		]) {
			await pool.query(
				`INSERT INTO vs_revisions (tenant_id, collection, revision_id, reference, status, document_info)
				 VALUES ($1, $2, $3, '/x/foreign.pdf', 'committed', $4::jsonb)`,
				[
					tenantId,
					col,
					own,
					JSON.stringify({
						version: { label: "FOREIGN", source: "explicit" },
						confirmedVersion: { label: "FOREIGN", source: "explicit" },
					}),
				],
			);
		}
		const page = await hits(tenantB);
		expect([...page.keys()].sort()).toEqual(["/b/own.pdf", "/b/versioned.pdf"]);
		expect(page.get("/b/own.pdf")).not.toHaveProperty("version");
		expect(page.get("/b/own.pdf")).not.toHaveProperty("confirmed_version");
		expect(page.get("/b/versioned.pdf")?.version).toBe("B-9");
	});
});
