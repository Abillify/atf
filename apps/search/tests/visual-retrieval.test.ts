// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

// T8.3: experimental visual multi-vector retrieval (ADR 0050): math, store,
// two-stage search with MaxSim, the embed client contract and the handlers.

import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { operatorScope, type MutationAcl } from "../src/access-scope.js";
import { createVisualHandlers } from "../src/handlers/visual.js";
import {
	dot,
	fromHalf,
	maxSim,
	meanPool,
	packPatches,
	toHalf,
	unpackPatches,
} from "../src/visual/visual-math.js";
import {
	createVisualEmbedClient,
	type VisualEmbedClient,
} from "../src/visual/visual-embed-client.js";
import {
	searchVisualPages,
	VisualStore,
	type SqlRunner,
} from "../src/visual/visual-store.js";

vi.mock("../src/access-scope.js", async (original) => ({
	...(await original<typeof import("../src/access-scope.js")>()),
	accessScopeForRequest: (req: { tenant?: string }) => operatorScope(req.tenant),
}));

const PUBLIC: MutationAcl = { allowedUsers: [], allowedGroups: [] };

const DIM = 4;

/** In-memory stand-in for the fixed statements of VisualStore. */
function fakeDb() {
	const pages: Array<{ id: number; tenant: string; coll: string; ref: string; page: number; pooled: number[]; data: Buffer; dim: number }> = [];
	let seq = 0;
	const statements: string[] = [];
	const run: SqlRunner = async (sql, p = []) => {
		statements.push(sql);
		// The scope parameter is intentionally unread here: the fake keeps its
		// own tenant bookkeeping through the bound SQL parameters.
		if (sql.startsWith("CREATE") || sql.startsWith("ALTER")) return { rows: [], rowCount: 0 };
		// ADR 0061/WS02-T11: the tenant-column backfill and the isolation-policy DDL.
		if (sql.includes("UPDATE vs_visual_patches")) return { rows: [], rowCount: 0 };
		if (sql.startsWith("DROP") || sql.includes("ROW LEVEL SECURITY") || sql.includes("POLICY")) return { rows: [], rowCount: 0 };
		if (sql.startsWith("WITH p AS")) {
			const [tenant, coll, ref, page, pooled] = p as [string, string, string, number, string];
			const [dim, data] = p.slice(-2) as [number, Buffer];
			const row = pages.find((r) => r.tenant === tenant && r.coll === coll && r.ref === ref && r.page === page);
			const vec = JSON.parse(pooled) as number[];
			if (row) Object.assign(row, { pooled: vec, data, dim });
			else pages.push({ id: ++seq, tenant, coll, ref, page, pooled: vec, data, dim });
			return { rows: [], rowCount: 1 };
		}
		if (sql.startsWith("DELETE")) {
			const [coll, ref, tenant] = p as string[];
			const before = pages.length;
			for (let i = pages.length - 1; i >= 0; i--) {
				const r = pages[i];
				if (r && r.tenant === tenant && r.coll === coll && r.ref === ref) pages.splice(i, 1);
			}
			return { rows: [], rowCount: before - pages.length };
		}
		if (sql.includes("FROM vs_visual_pages")) {
			const [coll, q, tenant, limit] = p as [string, string, string, number];
			const qv = JSON.parse(q) as number[];
			const norm = (v: number[]) => Math.sqrt(dot(v, v)) || 1;
			const rows = pages
				.filter((r) => r.tenant === tenant && r.coll === coll)
				.map((r) => ({ id: String(r.id), reference: r.ref, page: r.page, similarity: dot(qv, r.pooled) / (norm(qv) * norm(r.pooled)) }))
				.sort((a, b) => b.similarity - a.similarity)
				.slice(0, limit);
			return { rows, rowCount: rows.length };
		}
		if (sql.includes("FROM vs_visual_patches")) {
			const ids = (p[0] as string[]).map(Number);
			const rows = pages.filter((r) => ids.includes(r.id)).map((r) => ({ page_id: String(r.id), dim: r.dim, data: r.data }));
			return { rows, rowCount: rows.length };
		}
		throw new Error("unexpected sql: " + sql);
	};
	return { run, pages, statements };
}

const unit = (i: number): number[] => Array.from({ length: DIM }, (_, k) => (k === i ? 1 : 0));

function mockEmbed(tokens: number[][]): VisualEmbedClient {
	return {
		embedPage: async () => ({ ok: true, result: { patches: [unit(0)] } }),
		embedQuery: async () => ({ ok: true, result: { tokens } }),
	};
}

describe("visual math", () => {
	it("mean-pools rows and normalizes to unit length", () => {
		const pooled = meanPool([[1, 3], [3, 5]]);
		expect((pooled[1] ?? 0) / (pooled[0] ?? 1)).toBeCloseTo(2, 9);
		expect(Math.sqrt(dot(pooled, pooled))).toBeCloseTo(1, 9);
	});

	it("MaxSim sums the best patch match per query token", () => {
		const patches = [unit(0), unit(1)];
		expect(maxSim([unit(0), unit(1), unit(2)], patches)).toBe(2);
		expect(maxSim([unit(2)], patches)).toBe(0);
	});

	it("round-trips float16 within half precision", () => {
		for (const v of [0, 1, -1, 0.5, 0.123, -3.25, 100]) {
			expect(Math.abs(fromHalf(toHalf(v)) - v)).toBeLessThan(Math.abs(v) * 1e-3 + 1e-6);
		}
		const patches = [[0.25, -0.5, 1, 0], [0.1, 0.2, 0.3, 0.4]];
		const back = unpackPatches(packPatches(patches), 4);
		expect(back).toHaveLength(2);
		expect(back[0]).toEqual([0.25, -0.5, 1, 0]);
		expect(back[1]?.[2]).toBeCloseTo(0.3, 3);
		expect(packPatches(patches).length).toBe(2 * 4 * 2);
	});
});

describe("VisualStore and searchVisualPages", () => {
	async function seeded() {
		const db = fakeDb();
		const store = new VisualStore(db.run, DIM);
		// page A: patches match axes 0 and 1; page B: axis 2 only; page C: only axis 3.
		await store.upsertPage({ scope: operatorScope("t"), collection: "c", reference: "A", page: 1 }, [unit(0), unit(1)], PUBLIC);
		await store.upsertPage({ scope: operatorScope("t"), collection: "c", reference: "B", page: 1 }, [unit(2)], PUBLIC);
		await store.upsertPage({ scope: operatorScope("t"), collection: "c", reference: "C", page: 1 }, [unit(3)], PUBLIC);
		return { db, store };
	}

	it("creates its tables once", async () => {
		const { db } = await seeded();
		expect(db.statements.filter((s) => s.startsWith("CREATE TABLE IF NOT EXISTS vs_visual_pages"))).toHaveLength(1);
	});

	it("ranks by MaxSim, not by the pooled candidate score", async () => {
		const { store } = await seeded();
		// Query tokens on axes 0 and 1: page A scores 2 via MaxSim.
		const res = await searchVisualPages({ store, embed: mockEmbed([unit(0), unit(1)]) }, { scope: operatorScope("t"), collection: "c", query: "q", limit: 3, candidates: 3 });
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.hits[0]).toMatchObject({ reference: "A", page: 1, score: 2 });
		expect(res.hits[1]?.score).toBe(0);
		expect(res.hits[0]?.candidate_score ?? 0).toBeGreaterThan((res.hits[1]?.candidate_score ?? 1) - 1e-9);
	});

	it("MaxSim order can differ from the pooled candidate order", async () => {
		const db = fakeDb();
		const store = new VisualStore(db.run, DIM);
		// X: one exact patch plus an unrelated one (MaxSim 1, pooled cosine ~0.71);
		// Y: one partial patch (MaxSim 0.8, pooled cosine 0.8).
		await store.upsertPage({ scope: operatorScope("t"), collection: "c", reference: "X", page: 0 }, [unit(0), unit(3)], PUBLIC);
		await store.upsertPage({ scope: operatorScope("t"), collection: "c", reference: "Y", page: 0 }, [[0.8, 0.6, 0, 0]], PUBLIC);
		const res = await searchVisualPages({ store, embed: mockEmbed([unit(0)]) }, { scope: operatorScope("t"), collection: "c", query: "q", limit: 2, candidates: 2 });
		if (!res.ok) throw new Error("expected ok");
		expect(res.hits.map((h) => h.reference)).toEqual(["X", "Y"]);
		expect(res.hits[0]?.candidate_score ?? 1).toBeLessThan(res.hits[1]?.candidate_score ?? 0);
	});

	it("re-scores only the candidate set", async () => {
		const { store } = await seeded();
		const res = await searchVisualPages({ store, embed: mockEmbed([unit(0)]) }, { scope: operatorScope("t"), collection: "c", query: "q", limit: 1, candidates: 1 });
		if (!res.ok) throw new Error("expected ok");
		expect(res.candidates).toBe(1);
		expect(res.hits.map((h) => h.reference)).toEqual(["A"]);
	});

	it("never returns another tenant's or collection's pages", async () => {
		const { store } = await seeded();
		const embed = mockEmbed([unit(0)]);
		const other = await searchVisualPages({ store, embed }, { scope: operatorScope("u"), collection: "c", query: "q", limit: 5, candidates: 5 });
		const otherColl = await searchVisualPages({ store, embed }, { scope: operatorScope("t"), collection: "d", query: "q", limit: 5, candidates: 5 });
		expect(other.ok && other.hits).toEqual([]);
		expect(otherColl.ok && otherColl.hits).toEqual([]);
	});

	it("upsert replaces a page and delete removes the document", async () => {
		const { db, store } = await seeded();
		await store.upsertPage({ scope: operatorScope("t"), collection: "c", reference: "A", page: 1 }, [unit(3)], PUBLIC);
		expect(db.pages.filter((r) => r.ref === "A")).toHaveLength(1);
		expect(await store.deleteDocument(operatorScope("t"), "c", "A")).toBe(1);
		expect(db.pages.some((r) => r.ref === "A")).toBe(false);
	});

	it("leaves out a candidate whose patches are missing", async () => {
		const { db, store } = await seeded();
		const orig = db.run;
			const store2 = new VisualStore(async (sql, p, scope) => (sql.includes("FROM vs_visual_patches") ? { rows: [], rowCount: 0 } : orig(sql, p, scope)), DIM);
		const res = await searchVisualPages({ store: store2, embed: mockEmbed([unit(0)]) }, { scope: operatorScope("t"), collection: "c", query: "q", limit: 5, candidates: 5 });
		expect(res.ok && res.hits).toEqual([]);
		void store;
	});

	it("passes an embed failure through", async () => {
		const { store } = await seeded();
		const embed: VisualEmbedClient = {
			embedPage: async () => ({ ok: false, error: { code: "VISUAL_EMBED_UNREACHABLE", message: "down" } }),
			embedQuery: async () => ({ ok: false, error: { code: "VISUAL_EMBED_UNREACHABLE", message: "down" } }),
		};
		const res = await searchVisualPages({ store, embed }, { scope: operatorScope("t"), collection: "c", query: "q", limit: 5, candidates: 5 });
		expect(res).toEqual({ ok: false, error: { code: "VISUAL_EMBED_UNREACHABLE", message: "down" } });
	});
});

describe("createVisualEmbedClient", () => {
	afterEach(() => vi.unstubAllGlobals());
	const client = () => createVisualEmbedClient({ url: "http://embed.test/", dim: 2, token: "tok", logger: pino({ level: "silent" }) });

	it("posts the page and validates the patch rows", async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ patches: [[1, 2], [3, 4]] }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		const res = await client().embedPage(Buffer.from("img"), "image/png");
		expect(res).toEqual({ ok: true, result: { patches: [[1, 2], [3, 4]] } });
		const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(call[0]).toBe("http://embed.test/embed/page");
		expect((call[1].headers as Record<string, string>)["authorization"]).toBe("Bearer tok");
		expect(JSON.parse(call[1].body as string)).toEqual({ image_base64: Buffer.from("img").toString("base64"), mime_type: "image/png" });
	});

	it.each([
		["wrong dimension", { tokens: [[1, 2, 3]] }],
		["empty", { tokens: [] }],
		["non-finite", { tokens: [[1, "x"]] }],
		["missing field", {}],
	])("rejects an invalid query response: %s", async (_n, body) => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));
		const res = await client().embedQuery("q");
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error.code).toBe("VISUAL_EMBED_INVALID_RESPONSE");
	});

	it("maps HTTP errors and network failures", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 503 })));
		const http = await client().embedQuery("q");
		expect(!http.ok && http.error.code).toBe("VISUAL_EMBED_HTTP_ERROR");
		vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("boom"); }));
		const net = await client().embedQuery("q");
		expect(!net.ok && net.error.code).toBe("VISUAL_EMBED_UNREACHABLE");
	});
});

describe("visual handlers", () => {
	function setup(tokens = [unit(0)]) {
		const db = fakeDb();
		const store = new VisualStore(db.run, DIM);
		const h = createVisualHandlers({ store, embed: mockEmbed(tokens), candidates: 10 });
		return { db, h };
	}
	function call(handler: (req: never, res: never, next: never) => unknown, req: Record<string, unknown>, collection = "c") {
		return new Promise<{ status: number; body: unknown; error?: unknown }>((resolve) => {
			const out = { status: 200, body: undefined as unknown };
			const res = {
				locals: { resolvedCollection: collection, collectionAcl: { allowedUsers: ["owner"], allowedGroups: [] } },
				status(s: number) { out.status = s; return res; },
				json(b: unknown) { out.body = b; resolve(out); return res; },
			};
			void Promise.resolve(handler({ body: {}, params: {}, headers: {}, ...req } as never, res as never, ((e: unknown) => resolve({ ...out, error: e })) as never));
		});
	}
	const img = Buffer.from("png").toString("base64");

	it("indexes a page and finds it by query, scoped to the tenant", async () => {
		const { h } = setup();
		const idx = await call(h.indexPage, { tenant: "t", body: { reference: "doc", page: 0, image_base64: img, mime_type: "image/png" } });
		expect(idx.status).toBe(200);
		expect(idx.body).toMatchObject({ status: "ok", reference: "/doc", page: 0, patches: 1 });
		const hit = await call(h.search, { tenant: "t", body: { query: "x" } });
		expect(hit.body).toMatchObject({ results: [{ reference: "/doc", page: 0, score: 1 }] });
		const miss = await call(h.search, { tenant: "other", body: { query: "x" } });
		expect(miss.body).toMatchObject({ results: [] });
		const noTenant = await call(h.search, { body: { query: "x" } });
		expect(noTenant).toMatchObject({ status: 403, body: { code: "TENANT_REQUIRED" } });
	});

	it.each([
		[{ page: 0, image_base64: img, mime_type: "image/png" }],
		[{ reference: "d", page: -1, image_base64: img, mime_type: "image/png" }],
		[{ reference: "d", page: 1.5, image_base64: img, mime_type: "image/png" }],
		[{ reference: "d", page: 0, mime_type: "image/png" }],
		[{ reference: "d", page: 0, image_base64: img, mime_type: "text/html" }],
		[{ reference: "d", page: 0, image_base64: "!!!!", mime_type: "image/png" }],
	])("rejects an invalid page request %#", async (body) => {
		const { h } = setup();
		expect((await call(h.indexPage, { tenant: "t", body })).status).toBe(400);
	});

	it.each([[{}], [{ query: "  " }], [{ query: "q", limit: 0 }], [{ query: "q", limit: 101 }], [{ query: "q", limit: "5" }]])(
		"rejects an invalid search request %#",
		async (body) => {
			const { h } = setup();
			expect((await call(h.search, { tenant: "t", body })).status).toBe(400);
		},
	);

	it("deletes by reference within the collection", async () => {
		const { h, db } = setup();
		await call(h.indexPage, { tenant: "t", body: { reference: "doc", page: 0, image_base64: img, mime_type: "image/png" } });
		const other = await call(h.deleteDocument, { tenant: "t", params: { ref: "doc" } }, "d");
		expect(other.body).toMatchObject({ deleted: 0 });
		const del = await call(h.deleteDocument, { tenant: "t", params: { ref: "doc" } });
		expect(del.body).toMatchObject({ deleted: 1 });
		expect(db.pages).toHaveLength(0);
	});

	it("answers 502 when the embedding service fails", async () => {
		const db = fakeDb();
		const fail: VisualEmbedClient = {
			embedPage: async () => ({ ok: false, error: { code: "VISUAL_EMBED_HTTP_ERROR", message: "503" } }),
			embedQuery: async () => ({ ok: false, error: { code: "VISUAL_EMBED_HTTP_ERROR", message: "503" } }),
		};
		const h = createVisualHandlers({ store: new VisualStore(db.run, DIM), embed: fail, candidates: 5 });
		expect((await call(h.search, { tenant: "t", body: { query: "q" } })).status).toBe(502);
		expect((await call(h.indexPage, { tenant: "t", body: { reference: "d", page: 0, image_base64: img, mime_type: "image/png" } })).status).toBe(502);
	});
});
