// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

// T8.2: converting an existing collection to binary quantization, the rule that
// an existing collection keeps its stored quantization, and a synthetic recall
// measurement of the two-stage (Hamming candidates -> exact re-score) path.

import { describe, expect, it } from "vitest";
import {
	enableBinaryQuantization,
	pgvectorSupportsBinaryQuantization,
} from "../src/binary-quantization.js";
import {
	buildUpsertSqlParts,
	ensureCollectionDDL,
	type CollectionMeta,
} from "../src/collection-ddl.js";
import { toBinaryString } from "../src/vector-utils.js";

interface FakeOptions {
	pgvector?: string | null;
	quantization?: "none" | "binary";
	building?: boolean;
	noConfig?: boolean;
	vectorSize?: number | null;
	/** Rows missing a bit vector, consumed by the UPDATE batches. */
	missing?: number;
	/** Rows that appear after the indexes were built (stale replica). */
	lateRows?: number;
	invalidIndex?: string;
}

function fake(o: FakeOptions = {}) {
	const queries: string[] = [];
	let missing = o.missing ?? 0;
	let late = o.lateRows ?? 0;
	let indexesBuilt = false;
	const client = {
		async query(sql: string) {
			queries.push(sql.replace(/\s+/g, " ").trim());
			if (sql.includes("FROM vs_collection_config WHERE collection_table")) {
				if (o.noConfig) return { rows: [] };
				return {
					rows: [
						{
							fts_language: "simple",
							sparse_enabled: false,
							sparse_vocab_size: null,
							quantization: o.quantization ?? "none",
							quantization_building: o.building ?? false,
							vector_size: o.vectorSize === undefined ? 4 : o.vectorSize,
							allowed_users: [],
							allowed_groups: [],
							embedding_model: null,
							embedding_model_revision: null,
							index_build_version: null,
							index_algorithm: null,
							index_parameters: null,
						},
					],
				};
			}
			if (sql.includes("FROM pg_extension")) {
				return { rows: [{ extversion: o.pgvector === undefined ? "0.8.0" : o.pgvector }] };
			}
			if (sql.includes("pg_index")) {
				return { rows: o.invalidIndex ? [{ indisvalid: false }] : [] };
			}
			if (sql.startsWith("UPDATE") && sql.includes("binary_quantize")) {
				const n = Math.min(missing, 2);
				missing -= n;
				return { rows: [], rowCount: n };
			}
			if (sql.includes("CREATE INDEX CONCURRENTLY")) {
				indexesBuilt = true;
				missing += late;
				late = 0;
			}
			if (sql.includes("COUNT(*)")) return { rows: [{ n: String(missing) }] };
			return { rows: [], rowCount: 0 };
		},
	};
	return { client, queries, built: () => indexesBuilt };
}

const opts = (extra: Record<string, unknown> = {}) => ({
	table: "vc_docs",
	collection: "docs",
	hnswM: 16,
	efConstruction: 64,
	batchSize: 2,
	...extra,
});

describe("enableBinaryQuantization", () => {
	it("backfills in batches, builds both indexes concurrently, then flips the setting last", async () => {
		const f = fake({ missing: 5 });
		const out = await enableBinaryQuantization(f.client as never, opts());
		expect(out).toEqual({ unchanged: false, backfilled: 5, remaining: 0 });
		const q = f.queries;
		const at = (needle: string) => q.findIndex((s) => s.includes(needle));
		expect(at("ADD COLUMN IF NOT EXISTS bit_vector bit(4)")).toBeGreaterThan(-1);
		expect(at("quantization_building = TRUE")).toBeGreaterThan(at("ADD COLUMN"));
		expect(at("binary_quantize(vector)::bit(4)")).toBeGreaterThan(at("quantization_building = TRUE"));
		expect(at("CREATE INDEX CONCURRENTLY IF NOT EXISTS \"vc_docs_bit_vector_hnsw_idx\"")).toBeGreaterThan(at("binary_quantize"));
		expect(q.some((s) => s.includes("\"vc_docs_bit_vector_latest_hnsw_idx\"") && s.includes("WHERE (is_latest = TRUE)"))).toBe(true);
		const flip = at("SET quantization = 'binary', quantization_building = FALSE");
		expect(flip).toBe(q.length - 1);
		expect(flip).toBeGreaterThan(at("CREATE INDEX CONCURRENTLY"));
	});

	it("never runs the index build inside a transaction", async () => {
		const f = fake({ missing: 1 });
		await enableBinaryQuantization(f.client as never, opts());
		expect(f.queries.some((s) => s === "BEGIN" || s.startsWith("BEGIN"))).toBe(false);
	});

	it("lifts the statement timeout before the long statements", async () => {
		const f = fake();
		await enableBinaryQuantization(f.client as never, opts());
		const t = f.queries.findIndex((s) => s === "SET statement_timeout = 0");
		expect(t).toBeGreaterThan(-1);
		expect(t).toBeLessThan(f.queries.findIndex((s) => s.includes("binary_quantize")));
	});

	it("is a no-op for a collection that is already binary", async () => {
		const f = fake({ quantization: "binary" });
		const out = await enableBinaryQuantization(f.client as never, opts());
		expect(out).toEqual({ unchanged: true, backfilled: 0, remaining: 0 });
		expect(f.queries.some((s) => s.includes("ALTER TABLE"))).toBe(false);
	});

	it("refuses pgvector older than 0.7 before touching the table", async () => {
		const f = fake({ pgvector: "0.6.2" });
		await expect(enableBinaryQuantization(f.client as never, opts())).rejects.toThrow("pgvector >= 0.7");
		expect(f.queries.some((s) => s.includes("ALTER TABLE"))).toBe(false);
	});

	it("refuses when pgvector is not installed", async () => {
		const f = fake({ pgvector: null });
		await expect(enableBinaryQuantization(f.client as never, opts())).rejects.toThrow("pgvector");
	});

	it("reports a missing collection", async () => {
		const f = fake({ noConfig: true });
		await expect(enableBinaryQuantization(f.client as never, opts())).rejects.toThrow("does not exist");
	});

	it("refuses a collection without a recorded vector size", async () => {
		const f = fake({ vectorSize: null });
		await expect(enableBinaryQuantization(f.client as never, opts())).rejects.toThrow("vector size");
	});

	it("backfills rows that were written while the indexes were building", async () => {
		const f = fake({ missing: 2, lateRows: 3, batchSize: 2 } as FakeOptions);
		const out = enableBinaryQuantization(f.client as never, opts({ batchSize: 1 }));
		// The late rows are picked up by the final backfill, so this run completes ...
		await expect(out).resolves.toMatchObject({ remaining: 0 });
	});

	it("stays in the building state and fails when rows cannot be filled", async () => {
		// A client whose UPDATE never makes progress leaves rows behind.
		const f = fake({ missing: 3 });
		const stuck = {
			query: async (sql: string) =>
				sql.startsWith("UPDATE") && sql.includes("binary_quantize")
					? { rows: [], rowCount: 0 }
					: f.client.query(sql),
		};
		await expect(enableBinaryQuantization(stuck as never, opts())).rejects.toThrow("still have no bit_vector");
		expect(f.queries.some((s) => s.includes("SET quantization = 'binary'"))).toBe(false);
	});

	it("drops an invalid index a cancelled build left behind before creating it again", async () => {
		const f = fake({ invalidIndex: "x" });
		await enableBinaryQuantization(f.client as never, opts());
		expect(f.queries.some((s) => s.startsWith("DROP INDEX CONCURRENTLY IF EXISTS"))).toBe(true);
	});

	it("reports the building state to the process cache first and the final state last", async () => {
		const f = fake();
		const seen: Array<{ q: string; b: boolean | undefined }> = [];
		await enableBinaryQuantization(
			f.client as never,
			opts({ onMeta: (m: CollectionMeta) => seen.push({ q: m.quantization, b: m.binaryBuilding }) }),
		);
		expect(seen).toEqual([
			{ q: "none", b: true },
			{ q: "binary", b: false },
		]);
	});
});

describe("pgvectorSupportsBinaryQuantization", () => {
	it.each([
		["0.7.0", true],
		["0.8.6", true],
		["0.6.9", false],
		["garbage", false],
	])("%s -> %s", async (version, expected) => {
		const f = fake({ pgvector: version });
		expect(await pgvectorSupportsBinaryQuantization(f.client as never)).toBe(expected);
	});
});

describe("write path while a collection is being converted", () => {
	const base: CollectionMeta = {
		language: "simple",
		sparseEnabled: false,
		sparseVocabSize: null,
		quantization: "none",
		vectorSize: 4,
	};

	it("fills bit_vector for new writes during the build, but not for a plain float collection", () => {
		expect(buildUpsertSqlParts({ ...base, binaryBuilding: true }, "vector").binaryCol).toBe(", bit_vector");
		expect(buildUpsertSqlParts(base, "vector").binaryCol).toBe("");
		expect(buildUpsertSqlParts({ ...base, quantization: "binary" }, "vector").binaryCol).toBe(", bit_vector");
	});
});

describe("an existing collection keeps its stored quantization", () => {
	const ddl = { vecType: "vector", cosineOps: "vector_cosine_ops", hnswM: 16, efConstruction: 64 };
	const run = async (stored: "none" | "binary", requested: "none" | "binary") => {
		const queries: string[] = [];
		const client = {
			async query(sql: string) {
				queries.push(sql);
				if (sql.includes("FROM vs_collection_config WHERE collection_table")) {
					return {
						rows: [
							{
								fts_language: "simple",
								sparse_enabled: false,
								sparse_vocab_size: null,
								quantization: stored,
								quantization_building: false,
								vector_size: 3,
								allowed_users: [],
								allowed_groups: [],
								embedding_model: null,
								embedding_model_revision: null,
								index_build_version: null,
								index_algorithm: null,
								index_parameters: null,
							},
						],
					};
				}
				if (sql.includes("to_regclass")) return { rows: [{ table_name: "vc_x" }] };
				return { rows: [] };
			},
		};
		const meta: CollectionMeta = {
			language: "simple",
			sparseEnabled: false,
			sparseVocabSize: null,
			quantization: requested,
			vectorSize: 3,
		};
		await ensureCollectionDDL(client as never, "vc_x", 3, meta, ddl);
		return { queries, meta };
	};

	it("does not flip none -> binary when the server default asks for it", async () => {
		const { meta, queries } = await run("none", "binary");
		expect(meta.quantization).toBe("none");
		expect(queries.some((s) => s.includes("bit_hamming_ops"))).toBe(false);
	});

	it("does not flip binary -> none either", async () => {
		const { meta } = await run("binary", "none");
		expect(meta.quantization).toBe("binary");
	});
});

// ─── Synthetic recall of the two-stage path ──────────────────────────────────
// A deterministic stand-in for the golden-set evaluation: how many of the
// exact top-K does "Hamming top K*factor, then exact cosine" recover? The real
// retrieval eval needs the eval stack; this measures the quantization step on
// unit-normalised random vectors, which is the worst realistic case (real
// embeddings are more clustered).

function rng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 4294967296;
	};
}

function gauss(r: () => number): number {
	return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
}

function unit(dim: number, r: () => number): number[] {
	const v = Array.from({ length: dim }, () => gauss(r));
	const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0));
	return v.map((x) => x / n);
}

const cosine = (a: number[], b: number[]): number => a.reduce((s, x, i) => s + x * (b[i] as number), 0);

function hamming(a: string, b: string): number {
	let d = 0;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++;
	return d;
}

function recallAt(k: number, factor: number, n: number, dim: number, queries: number): number {
	const r = rng(42);
	const corpus = Array.from({ length: n }, () => unit(dim, r));
	const bits = corpus.map(toBinaryString);
	let hit = 0;
	for (let q = 0; q < queries; q++) {
		const query = unit(dim, r);
		const qb = toBinaryString(query);
		const exact = corpus
			.map((v, i) => ({ i, s: cosine(query, v) }))
			.sort((a, b) => b.s - a.s)
			.slice(0, k)
			.map((x) => x.i);
		const cands = bits
			.map((b, i) => ({ i, d: hamming(qb, b) }))
			.sort((a, b) => a.d - b.d)
			.slice(0, k * factor)
			.map((x) => x.i);
		const rescored = cands
			.map((i) => ({ i, s: cosine(query, corpus[i] as number[]) }))
			.sort((a, b) => b.s - a.s)
			.slice(0, k)
			.map((x) => x.i);
		const set = new Set(exact);
		hit += rescored.filter((i) => set.has(i)).length;
	}
	return hit / (queries * k);
}

describe("recall of Hamming candidates with exact re-scoring (synthetic)", () => {
	it("grows with the candidate factor; random 256-d vectors are the worst case", () => {
		const factors = [4, 10, 20, 40];
		const recalls = factors.map((f) => recallAt(10, f, 3000, 256, 40));
		// eslint-disable-next-line no-console
		console.info(
			`synthetic recall@10 (3000 random unit vectors, 256-d): ${factors
				.map((f, i) => `x${f}=${(recalls[i] as number).toFixed(3)}`)
				.join(", ")}`,
		);
		for (let i = 1; i < recalls.length; i++) {
			expect(recalls[i] as number).toBeGreaterThanOrEqual(recalls[i - 1] as number);
		}
		// Bounds guard the quantization helper against regressions; they are not
		// a promise about real corpora (see the README for how to read this).
		expect(recalls[0] as number).toBeGreaterThan(0.2);
		expect(recalls[3] as number).toBeGreaterThan(0.7);
		// CPU-bound: about 1.5 s alone, far longer when the whole workspace test run
		// shares the machine, so it carries its own timeout.
	}, 60_000);
});
