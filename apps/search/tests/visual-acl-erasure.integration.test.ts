// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Visual pages (ADR 0050) against a real Postgres: the row ACL on search,
 * overwrite and delete, and their removal by document delete, erasure,
 * collection drop and rename. The embedding service is an HTTP stub that
 * speaks the documented contract, so the real client is exercised too.
 *
 * Self-skips when TEST_POSTGRES_URL is unset.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Pool } from "pg";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ErasureResponse } from "@atf/erasure-contract";
import { accessScopeFromPrincipal, type AccessScope } from "../src/access-scope.js";
import { ensureStatsTables } from "../src/collection-ddl.js";
import { createErasureHandler } from "../src/handlers/erasure.js";
import { MemoryInvocationLedger } from "../src/invocation-ledger.js";
import { createPostgresClient, type PostgresClient } from "../src/postgres-client.js";
import { createVisualEmbedClient, type VisualEmbedClient } from "../src/visual/visual-embed-client.js";
import { searchVisualPages, VisualStore } from "../src/visual/visual-store.js";

const CONNECTION = process.env.TEST_POSTGRES_URL;
const describeIfPg = CONNECTION ? describe : describe.skip;
const DIM = 128;
const RUN = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const TENANT = `visual-${RUN}`;
const COLLECTION = `visual_${RUN}`;
const TABLE = `vc_${COLLECTION}`;
const logger = pino({ level: "silent" });

const user = (userId: string, groups: string[] = []): AccessScope =>
	accessScopeFromPrincipal({ userId, userGroups: groups, tenantId: TENANT, source: "jwt" } as never);
const service = accessScopeFromPrincipal({ userId: undefined, userGroups: undefined, tenantId: TENANT, source: "service" });
const anna = user("anna", ["hr"]);
const ben = user("ben");
const HR = { allowedUsers: [], allowedGroups: ["hr"] };

/** One axis per letter of the text or image, so equal content matches. */
const rowsFor = (text: string): number[][] =>
	[...text].map((c) => Array.from({ length: DIM }, (_, i) => (i === c.charCodeAt(0) % DIM ? 1 : 0)));

describeIfPg("visual pages: row ACL and erasure (integration)", () => {
	let pool: Pool;
	let pg: PostgresClient;
	let store: VisualStore;
	let embed: VisualEmbedClient;
	let server: Server;

	const pages = async (collection = COLLECTION): Promise<string[]> =>
		(await pool.query(`SELECT reference FROM vs_visual_pages WHERE tenant_id = $1 AND collection = $2 ORDER BY 1`, [TENANT, collection])).rows.map((r) => r.reference);
	const add = (reference: string, acl = HR, scope = service): Promise<boolean> =>
		store.upsertPage({ scope, collection: COLLECTION, reference, page: 0 }, rowsFor(reference), acl);
	const find = async (scope: AccessScope, query: string): Promise<string[]> => {
		const res = await searchVisualPages({ store, embed }, { scope, collection: COLLECTION, query, limit: 10, candidates: 50 });
		if (!res.ok) throw new Error(res.error.message);
		return res.hits.map((h) => h.reference).sort();
	};
	const addText = (reference: string, users: string[]): Promise<unknown> =>
		pool.query(
			`INSERT INTO "${TABLE}" (tenant_id, reference, base_ref, content, vector, allowed_users) VALUES ($1,$2,$2,'x',$3::vector,$4)`,
			[TENANT, reference, `[${Array(8).fill(0.1).join(",")}]`, users],
		);

	beforeAll(async () => {
		server = createServer((req, res) => {
			let raw = "";
			req.on("data", (c) => (raw += c));
			req.on("end", () => {
				const body = JSON.parse(raw) as { text?: string; image_base64?: string };
				const rows = req.url === "/embed/query" ? rowsFor(body.text ?? "") : rowsFor(Buffer.from(body.image_base64 ?? "", "base64").toString());
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify(req.url === "/embed/query" ? { tokens: rows } : { patches: rows }));
			});
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		embed = createVisualEmbedClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, dim: DIM, logger });
		pool = new Pool({ connectionString: CONNECTION });
		pg = createPostgresClient({ connectionString: CONNECTION ?? "", logger, statsFlushIntervalMs: 3_600_000 });
		expect((await pg.ensureCollection(COLLECTION, 8)).ok).toBe(true);
		const client = await pool.connect();
		try {
			await ensureStatsTables(client);
		} finally {
			client.release();
		}
		await pool.query(`CREATE TABLE IF NOT EXISTS vs_document_assets (
			tenant_id TEXT NOT NULL, collection TEXT NOT NULL, asset_id TEXT NOT NULL,
			document_reference TEXT NOT NULL, figure_id TEXT NOT NULL, mime_type TEXT NOT NULL,
			data BYTEA NOT NULL, checksum TEXT,
			created TIMESTAMPTZ NOT NULL DEFAULT NOW(), modified TIMESTAMPTZ NOT NULL DEFAULT NOW(),
			PRIMARY KEY (tenant_id, collection, asset_id))`).catch(() => {});
		store = new VisualStore((sql, params, scope) => pg.queryVisualStore(sql, params, scope), DIM);
		await store.ensure();
	}, 60_000);

	beforeEach(async () => {
		await pool.query(`DELETE FROM vs_visual_pages WHERE tenant_id = $1`, [TENANT]);
		await pool.query(`DELETE FROM "${TABLE}" WHERE tenant_id = $1`, [TENANT]);
	});

	afterAll(async () => {
		await pool?.query(`DELETE FROM vs_visual_pages WHERE tenant_id = $1`, [TENANT]).catch(() => {});
		await pg?.deleteCollection(COLLECTION);
		await pg?.close();
		await pool?.end();
		server?.close();
	});

	it("finds a page only for a reader its row ACL admits", async () => {
		const emb = await embed.embedPage(Buffer.from("/plan"), "image/png");
		if (!emb.ok) throw new Error(emb.error.message);
		await store.upsertPage({ scope: service, collection: COLLECTION, reference: "/plan", page: 0 }, emb.result.patches, HR);
		await add("/open", { allowedUsers: [], allowedGroups: [] });
		expect(await find(anna, "/plan")).toEqual(["/open", "/plan"]);
		expect(await find(ben, "/plan")).toEqual(["/open"]);
		expect(await find(service, "/plan")).toEqual(["/open", "/plan"]);
	});

	it("neither overwrites nor deletes a page the caller may not read", async () => {
		await add("/plan");
		expect(await add("/plan", { allowedUsers: ["ben"], allowedGroups: [] }, ben)).toBe(false);
		expect(await store.deleteDocument(ben, COLLECTION, "/plan")).toBe(0);
		expect(await find(ben, "/plan")).toEqual([]);
		expect(await add("/plan", HR, anna)).toBe(true);
		expect(await store.deleteDocument(anna, COLLECTION, "/plan")).toBe(1);
	});

	it("a bypass writer keeps the ACL of an existing page", async () => {
		await add("/plan");
		await store.upsertPage({ scope: service, collection: COLLECTION, reference: "/plan", page: 0 }, rowsFor("x"), { allowedUsers: [], allowedGroups: [], preserveExistingOnConflict: true });
		expect(await find(ben, "x")).toEqual([]);
	});

	it("deleting a document removes its pages and their patches", async () => {
		await addText("/plan", []);
		await add("/plan");
		await add("/other");
		expect((await pg.delete({}, COLLECTION, service, "/plan")).ok).toBe(true);
		expect(await pages()).toEqual(["/other"]);
		const orphans = await pool.query(`SELECT 1 FROM vs_visual_patches p LEFT JOIN vs_visual_pages v ON v.id = p.page_id WHERE v.id IS NULL`);
		expect(orphans.rowCount).toBe(0);
	});

	it("naming the reference of a document the caller may not read deletes nothing", async () => {
		await addText("/secret", ["anna"]);
		await add("/secret", { allowedUsers: ["anna"], allowedGroups: [] });
		await add("/pages-only");
		const left = async () => (await pool.query(`SELECT 1 FROM "${TABLE}" WHERE tenant_id = $1`, [TENANT])).rowCount;
		expect(await pg.delete({}, COLLECTION, ben, "/secret")).toMatchObject({ ok: true, result: { deleted: 0 } });
		await pg.delete({}, COLLECTION, ben, "/pages-only");
		expect(await left()).toBe(1);
		expect(await pages()).toEqual(["/pages-only", "/secret"]);
		expect(await pg.delete({}, COLLECTION, anna, "/secret")).toMatchObject({ ok: true, result: { deleted: 1 } });
		expect(await left()).toBe(0);
		expect(await pages()).toEqual(["/pages-only"]);
	});

	describe("POST /v1/erasure", () => {
		async function erase(body: Record<string, unknown>) {
			const handler = createErasureHandler({ postgresClient: pg, ledger: new MemoryInvocationLedger(), subjectMetadataField: "subject", statsQueryPepper: null, logger });
			const res = { statusCode: 200, body: null as unknown, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
			await handler(
				{ body: { requestId: crypto.randomUUID(), tenantId: TENANT, dryRun: false, ...body }, headers: { "x-collection": COLLECTION }, principal: { userId: undefined, userGroups: undefined, source: "service" } } as never,
				res as never,
				(e) => { throw e; },
			);
			expect(res.statusCode).toBe(200);
			return (res.body as ErasureResponse).results.find((r) => r.store === "search.visual_pages");
		}

		it("reference scope, with a dry run that deletes nothing", async () => {
			await add("/a");
			await add("/b");
			expect(await erase({ scope: "reference", references: ["/a"], dryRun: true })).toMatchObject({ status: "ok", erased: 1 });
			expect(await pages()).toEqual(["/a", "/b"]);
			expect(await erase({ scope: "reference", references: ["/a"] })).toMatchObject({ status: "ok", erased: 1 });
			expect(await pages()).toEqual(["/b"]);
		});

		it("subject scope: pages naming the subject and pages of the subject's documents", async () => {
			await addText("/contract", ["anna"]);
			await add("/contract", { allowedUsers: [], allowedGroups: [] });
			await add("/badge", { allowedUsers: ["anna"], allowedGroups: [] });
			await add("/other");
			expect(await erase({ scope: "subject", subject: { userId: "anna" } })).toMatchObject({ status: "ok", erased: 2 });
			expect(await pages()).toEqual(["/other"]);
		});

		it("tenant scope", async () => {
			await add("/a");
			await add("/b");
			expect(await erase({ scope: "tenant" })).toMatchObject({ status: "ok", erased: 2 });
			expect(await pages()).toEqual([]);
		});
	});

	it("collection rename and drop take the pages along", async () => {
		const from = `${COLLECTION}_x`;
		const to = `${COLLECTION}_y`;
		expect((await pg.ensureCollection(from, 8)).ok).toBe(true);
		await store.upsertPage({ scope: service, collection: from, reference: "/a", page: 0 }, rowsFor("a"), HR);
		expect((await pg.renameCollection(from, to)).ok).toBe(true);
		expect([await pages(from), await pages(to)]).toEqual([[], ["/a"]]);
		expect((await pg.deleteCollection(to)).ok).toBe(true);
		expect(await pages(to)).toEqual([]);
	});
});
