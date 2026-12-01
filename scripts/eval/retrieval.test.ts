// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { pageRef } from "./golden-set.ts";
import {
	mergeShardCaptures,
	normalizeRetrieveEvidence,
	normalizeV2Hit,
	parseArgs,
	parseShard,
	runRetrieveV2,
	type ShardCapture,
	shardConfig,
	shardSlice,
	toRankedHits,
} from "./retrieval.ts";
import { overallMrr, pageMetrics, type EvalCase } from "./metrics.ts";

/**
 * Tests for the `--v2` wiring: the normaliser that maps a
 * `POST /v2/search` hit (top-level `pages`, `assets`) back into the v1
 * reference-bearing shape the metrics consume. The normaliser is the only new
 * logic on the v2 path; the request/response plumbing around it is a thin fetch.
 */
describe("normalizeV2Hit", () => {
	test("maps top-level pages into evidence page_start/page_end", () => {
		const hit = normalizeV2Hit({
			reference: "doc#unit=1",
			base_ref: "doc",
			pages: { start: 12, end: 14 },
		});
		expect(hit.base_ref).toBe("doc");
		expect(hit.reference).toBe("doc#unit=1");
		expect(hit.evidence?.page_start).toBe(12);
		expect(hit.evidence?.page_end).toBe(14);
	});

	test("defaults page_end to page_start when only start is present", () => {
		const hit = normalizeV2Hit({
			reference: "doc#unit=2",
			base_ref: "doc",
			pages: { start: 7 },
		});
		expect(hit.evidence?.page_start).toBe(7);
		expect(hit.evidence?.page_end).toBe(7);
	});

	test("treats a relation:hit asset with a figure_id as a figure (modality image)", () => {
		const hit = normalizeV2Hit({
			reference: "doc#figure=F3",
			base_ref: "doc",
			pages: { start: 3, end: 3 },
			assets: [{ relation: "hit", figure_id: "F3", kind: "figure" }],
		});
		expect(hit.evidence?.modality).toBe("image");
		expect(hit.evidence?.figure_id).toBe("F3");
	});

	test("ignores referenced figures for figure detection (only the hit's own figure counts)", () => {
		const hit = normalizeV2Hit({
			reference: "doc#unit=5",
			base_ref: "doc",
			pages: { start: 9, end: 9 },
			assets: [{ relation: "referenced", figure_id: "F9", kind: "figure" }],
		});
		expect(hit.evidence?.modality).toBeUndefined();
		expect(hit.evidence?.figure_id).toBeUndefined();
	});

	test("falls back to evidence when pages/assets are absent (v2 passthrough)", () => {
		const hit = normalizeV2Hit({
			reference: "doc#figure=F1",
			base_ref: "doc",
			evidence: {
				page_start: 4,
				page_end: 4,
				modality: "image",
				figure_id: "F1",
			},
		});
		expect(hit.evidence?.page_start).toBe(4);
		expect(hit.evidence?.page_end).toBe(4);
		expect(hit.evidence?.modality).toBe("image");
		expect(hit.evidence?.figure_id).toBe("F1");
	});

	test("prefers top-level pages over evidence pages", () => {
		const hit = normalizeV2Hit({
			reference: "doc#unit=6",
			base_ref: "doc",
			pages: { start: 20, end: 21 },
			evidence: { page_start: 1, page_end: 1 },
		});
		expect(hit.evidence?.page_start).toBe(20);
		expect(hit.evidence?.page_end).toBe(21);
	});

	test("yields no page evidence when neither pages nor evidence carry a page", () => {
		const hit = normalizeV2Hit({
			reference: "doc",
			base_ref: "doc",
			pages: null,
		});
		expect(hit.evidence?.page_start).toBeUndefined();
		expect(hit.evidence?.page_end).toBeUndefined();
	});
});

/**
 * Tests for the `--retrieve` wiring: the normaliser that maps a
 * `POST /v2/retrieve` evidence element into the reference-bearing hit shape,
 * the request the driver sends, and the flag exclusions of `--retrieve`.
 */
describe("normalizeRetrieveEvidence", () => {
	test("maps reference, base_ref and pages into the SearchHit shape", () => {
		const hit = normalizeRetrieveEvidence({
			reference: "doc#unit=3",
			base_ref: "doc",
			page_start: 4,
			page_end: 6,
			score: 0.5,
		});
		expect(hit.base_ref).toBe("doc");
		expect(hit.reference).toBe("doc#unit=3");
		expect(hit.evidence?.page_start).toBe(4);
		expect(hit.evidence?.page_end).toBe(6);
		expect(hit.score).toBe(0.5);
	});

	test("carries no figure evidence (the endpoint returns none)", () => {
		const hit = normalizeRetrieveEvidence({
			reference: "doc#unit=1",
			base_ref: "doc",
			page_start: 2,
		});
		expect(hit.evidence?.modality).toBeUndefined();
		expect(hit.evidence?.figure_id).toBeUndefined();
		expect(hit.evidence?.page_end).toBeUndefined();
	});
});

describe("runRetrieveV2", () => {
	test("posts the question with the budget to /v2/retrieve and maps evidence in order", async () => {
		const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			calls.push({
				url: String(input),
				body: JSON.parse(String(init?.body)) as Record<string, unknown>,
				headers: init?.headers as Record<string, string>,
			});
			return Response.json({
				evidence: [
					{ id: "c1", reference: "alpha#unit=1", base_ref: "alpha", page_start: 3, page_end: 3, score: 0.9 },
					{ id: "c2", reference: "beta#unit=2", base_ref: "beta", page_start: 8, page_end: 9, score: 0.4 },
				],
			});
		}) as typeof fetch;
		try {
			const args = parseArgs([
				"--retrieve",
				"--collection",
				"golden",
				"--base-url",
				"http://127.0.0.1:3002",
				"--budget-tokens",
				"2048",
				"--max-subqueries",
				"3",
			]);
			const hits = await runRetrieveV2(args, "Was regelt Paragraph 7?");
			expect(calls).toHaveLength(1);
			expect(calls[0]?.url).toBe("http://127.0.0.1:3002/v2/retrieve");
			expect(calls[0]?.body).toEqual({
				question: "Was regelt Paragraph 7?",
				budget_tokens: 2048,
				max_subqueries: 3,
			});
			expect(calls[0]?.headers["X-Collection"]).toBe("golden");
			// Rank is the position in `evidence`: page refs derive per hit.
			const ranked = toRankedHits(hits);
			expect(ranked[0]?.pageRefs).toEqual([pageRef("alpha", 3)]);
			expect(ranked[1]?.pageRefs).toEqual([pageRef("beta", 8), pageRef("beta", 9)]);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("scores the mapped evidence with the existing page metrics and MRR", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () =>
			Response.json({
				evidence: [
					{ id: "c1", reference: "alpha#unit=9", base_ref: "alpha", page_start: 12, score: 0.8 },
					{ id: "c2", reference: "alpha#unit=2", base_ref: "alpha", page_start: 1, score: 0.2 },
				],
			})) as unknown as typeof fetch;
		try {
			const args = parseArgs(["--retrieve", "--collection", "golden"]);
			const hits = await runRetrieveV2(args, "Wo steht die Regelung?");
			const cases: EvalCase[] = [
				{
					id: "q-1",
					expectedPageRefs: [pageRef("alpha", 12)],
					expectedFigureRefs: [],
					hits: toRankedHits(hits),
				},
				{
					id: "q-2",
					expectedPageRefs: [pageRef("alpha", 1)],
					expectedFigureRefs: [],
					hits: toRankedHits(hits),
				},
			];
			// q-1 hits at rank 1, q-2 at rank 2 → recall 1.0 at k=2, MRR (1 + 1/2) / 2.
			expect(pageMetrics(cases, 2).recallAtK).toBe(1);
			expect(overallMrr(cases, 2)).toBeCloseTo(0.75);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

describe("parseArgs --retrieve", () => {
	test("defaults the budget flags and records the retrieve mode", () => {
		const args = parseArgs(["--retrieve"]);
		expect(args.retrieve).toBe(true);
		expect(args.budgetTokens).toBe(4000);
		expect(args.maxSubqueries).toBe(4);
	});

	test("rejects the combinations that the retrieve pipeline does not expose", () => {
		expect(() => parseArgs(["--retrieve", "--hyde"])).toThrow(
			"--retrieve cannot be combined with --hyde",
		);
		expect(() => parseArgs(["--retrieve", "--v2"])).toThrow(
			"--retrieve cannot be combined with --v2",
		);
		expect(() => parseArgs(["--retrieve", "--rerank"])).toThrow(
			"--retrieve cannot be combined with --rerank",
		);
		expect(() => parseArgs(["--retrieve", "--search-mode", "dense"])).toThrow(
			"--retrieve cannot be combined with --search-mode",
		);
	});
});

describe("sharded runs", () => {
	const ids = ["q1", "q2", "q3", "q4", "q5", "q6", "q7"];
	const args = parseArgs(["--retrieve", "--collection", "golden"]);
	const config = shardConfig(args);
	const capture = (index: number, total: number, only?: string[]): ShardCapture => {
		const slice = only ?? shardSlice(ids, { index, total });
		return {
			format: "atf-retrieval-shard/v1",
			fixture_version: "v1",
			shard: { index, total },
			config,
			hits: Object.fromEntries(slice.map((id) => [id, [{ reference: `${id}#hit` }]])),
			latency_ms: Object.fromEntries(slice.map((id, i) => [id, 10 + i])),
		};
	};
	const expected = { fixtureVersion: "v1", questionIds: ids, config };

	test("parseShard accepts i/n and rejects out-of-range or malformed values", () => {
		expect(parseShard(undefined)).toBeUndefined();
		expect(parseShard("2/3")).toEqual({ index: 2, total: 3 });
		for (const bad of ["0/3", "4/3", "1/0", "1", "a/b", "1/2/3", "-1/2"]) {
			expect(() => parseShard(bad)).toThrow();
		}
	});

	test("shardSlice partitions every item into exactly one shard", () => {
		for (const total of [1, 2, 3, 4, 7, 9]) {
			const union = Array.from({ length: total }, (_, i) =>
				shardSlice(ids, { index: i + 1, total }),
			).flat();
			expect(union.sort()).toEqual([...ids].sort());
		}
		expect(shardSlice(ids, { index: 2, total: 3 })).toEqual(["q2", "q5"]);
	});

	test("a shard never gates and always writes a shard file", () => {
		for (const flag of [
			["--thresholds", "t.json"],
			["--min-page-recall", "0.5"],
			["--responses", "r.json"],
			["--capture", "c.json"],
			["--merge", "a.json"],
		]) {
			expect(() =>
				parseArgs(["--shard", "1/2", "--shard-out", "s.json", ...flag]),
			).toThrow(/--shard cannot be combined/);
		}
		expect(() => parseArgs(["--shard", "1/2"])).toThrow(/--shard-out/);
		expect(() => parseArgs(["--shard-out", "s.json"])).toThrow(/--shard i\/n/);
		expect(parseArgs(["--merge", "a.json, b.json"]).merge).toEqual(["a.json", "b.json"]);
		expect(() => parseArgs(["--merge", "a.json", "--responses", "r.json"])).toThrow();
	});

	test("merging all shards restores every question with its latency", () => {
		const merged = mergeShardCaptures([capture(3, 3), capture(1, 3), capture(2, 3)], expected);
		expect(Object.keys(merged.hits).sort()).toEqual([...ids].sort());
		expect(Object.keys(merged.latencyMs).sort()).toEqual([...ids].sort());
		expect(merged.hits.q4).toEqual([{ reference: "q4#hit" }]);
	});

	test("merging refuses incomplete, duplicated or mismatched shards", () => {
		expect(() => mergeShardCaptures([capture(1, 3), capture(2, 3)], expected)).toThrow(
			/missing shard\(s\) 3\/3/,
		);
		expect(() =>
			mergeShardCaptures([capture(1, 2), capture(1, 2), capture(2, 2)], expected),
		).toThrow(/supplied twice/);
		expect(() => mergeShardCaptures([capture(1, 2), capture(2, 3)], expected)).toThrow(
			/2-way split/,
		);
		expect(() =>
			mergeShardCaptures([capture(1, 2), capture(2, 2, ["q2"])], expected),
		).toThrow(/missing from the shards/);
		expect(() =>
			mergeShardCaptures([capture(1, 2), capture(2, 2, ["q1", "q2"])], expected),
		).toThrow(/answered twice/);
		const otherFixture = { ...capture(2, 2), fixture_version: "v2" };
		expect(() => mergeShardCaptures([capture(1, 2), otherFixture], expected)).toThrow(
			/fixture v2/,
		);
		const reranked = { ...capture(2, 2), config: { ...config, rerank: true } };
		expect(() => mergeShardCaptures([capture(1, 2), reranked], expected)).toThrow(
			/ran with/,
		);
	});
});
