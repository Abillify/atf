// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS-19 (T03): prototype "third leg" retrieval over the entity/relation graph
 * extracted by `graph-extract.ts`. For every golden question the script
 *
 *   1. recognises graph entities in the question text (dictionary match —
 *      deterministic, no per-question LLM cost; --seed-kinds restricts which
 *      entity kinds qualify as seeds),
 *   2. expands them over `proto_relations` with a recursive CTE (depth <= 2),
 *   3. maps reachable entities back to the chunks that mention them, and
 *   4. fuses that leg with a captured hybrid+rerank result list via RRF.
 *
 * It scores both configurations — capture alone and capture+graph — with the
 * shared golden-set metrics, overall and per question group (g/m/c/x), and
 * measures the per-question graph-leg latency (p50/p95). This is a measurement
 * rig under `scripts/eval/`, not product code: it reads the scratch tables
 * `proto_entities` / `proto_relations` and nothing else.
 *
 *   GRAPH_EVAL_DATABASE_URL=<dsn> bun run scripts/eval/graph-retrieval.ts \
 *     --capture capture.json --golden golden.json [--depth 2] \
 *     [--seed-kinds all|section|term|document|...] [--out report.json]
 */

import { parseArgs } from "node:util";
import { SQL } from "bun";
import { type GoldenSet, loadGoldenSet } from "./golden-set.ts";
import { type EvalCase, type RankedHit, pageMetrics } from "./metrics.ts";
import { expectedRefs, type SearchHit } from "./retrieval.ts";

export interface ProtoEntityRow {
	name_norm: string;
	kind: string;
	doc_base: string;
	page_start: number | null;
	page_end: number | null;
	chunk_ref: string;
}

interface ReachableRow {
	name_norm: string;
	kind: string;
	scope: string;
	depth: number;
	chunk_ref: string;
	base_ref: string;
	page_start: number | null;
	page_end: number | null;
	via: number;
}

export interface GraphHit {
	chunkRef: string;
	baseRef: string;
	pageStart: number | null;
	pageEnd: number | null;
	depth: number;
	paths: number;
}

interface QuestionReport {
	id: string;
	group: string;
	seeds: number;
	graphChunks: number;
	newChunks: number;
	graphMs: number;
}

interface ConfigMetrics {
	recallAt5: number;
	recallAt10: number;
	mrr: number;
	ndcgAt10: number;
	/** Questions whose full expected page set is inside the top 10. */
	fullCoverageAt10: number;
	/** Questions with at least one expected page inside the top 10. */
	hitAt10: number;
	questions: number;
}

interface GroupMetrics extends ConfigMetrics {
	group: string;
}

interface FusionReport {
	depth: number;
	/** Entity kinds allowed as seeds ("all", or a comma-separated list). */
	seedKinds: string;
	capture: ConfigMetrics;
	fused: ConfigMetrics;
	byGroup: { capture: GroupMetrics[]; fused: GroupMetrics[] };
	questions: QuestionReport[];
	latency: { p50Ms: number; p95Ms: number };
	avgNewChunks: number;
}

const RRF_K = 60;
const TOP_K = 10;

const norm = (value: string): string =>
	value.trim().toLowerCase().replace(/\s+/g, " ");

const escapeRegExp = (value: string): string =>
	value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Question group from the question id, e.g. "q-c-043" -> "c". */
export function questionGroup(id: string): string {
	const match = /^q-([a-z])/.exec(id);
	return match?.[1] ?? "?";
}

/**
 * Seed entities mentioned in the question. A dictionary hit counts when the
 * normalised name appears at word boundaries in the normalised question.
 * Sections are document-local: a section seed only counts for the document
 * whose title the question also mentions (otherwise every process has an
 * "Abschnitt 3" and the leg would fire everywhere).
 *
 * `kinds` restricts which entity kinds may become seeds. The measurement
 * (WS19-T04) showed document and term seeds flood the leg with every chunk
 * of the referenced document, while section seeds — the explicit
 * "Dokument X, Abschnitt Y" cross-reference form — are the precise ones.
 */
export function findSeeds(
	question: string,
	entities: readonly ProtoEntityRow[],
	titleOfBase: ReadonlyMap<string, string>,
	kinds?: ReadonlySet<string>,
): { nameNorm: string; kind: string; scope: string }[] {
	const haystack = norm(question);
	const seeds = new Map<string, { nameNorm: string; kind: string; scope: string }>();
	for (const entity of entities) {
		if (entity.name_norm.length < 4) continue;
		if (kinds !== undefined && !kinds.has(entity.kind)) continue;
		const pattern = new RegExp(
			`(^|[^a-z0-9])${escapeRegExp(entity.name_norm)}([^a-z0-9]|$)`,
		);
		if (!pattern.test(haystack)) continue;
		if (entity.kind === "section") {
			const title = titleOfBase.get(entity.doc_base);
			if (title === undefined || !haystack.includes(norm(title))) {
				continue;
			}
			seeds.set(`${entity.name_norm}\u0000section\u0000${entity.doc_base}`, {
				nameNorm: entity.name_norm,
				kind: "section",
				scope: entity.doc_base,
			});
		} else {
			seeds.set(`${entity.name_norm}\u0000${entity.kind}\u0000`, {
				nameNorm: entity.name_norm,
				kind: entity.kind,
				scope: "",
			});
		}
	}
	return [...seeds.values()];
}

/**
 * Recursive expansion over `proto_relations` (depth <= `depth`) joined back to
 * the chunks mentioning each reachable entity. One SQL round-trip per
 * question; the caller times it.
 */
export async function expandGraph(
	sql: SQL,
	seeds: readonly { nameNorm: string; kind: string; scope: string }[],
	depth: number,
): Promise<GraphHit[]> {
	if (seeds.length === 0) return [];
	const params: (string | number)[] = [];
	const values: string[] = [];
	for (const seed of seeds) {
		params.push(seed.nameNorm, seed.kind, seed.scope);
		values.push(
			`($${params.length - 2}, $${params.length - 1}, $${params.length}, 0)`,
		);
	}
	const rows = (await sql.unsafe(
		`WITH RECURSIVE reach(name_norm, kind, scope, depth) AS (
		   VALUES ${values.join(", ")}
		   UNION
		   SELECT r.to_norm, r.to_kind, r.to_scope, s.depth + 1
		     FROM reach s
		     JOIN proto_relations r
		       ON r.from_norm = s.name_norm
		      AND r.from_kind = s.kind
		      AND r.from_scope = s.scope
		    WHERE s.depth < $${params.length + 1}
		 ),
		 best AS (
		   SELECT name_norm, kind, scope, min(depth) AS depth
		     FROM reach
		    GROUP BY name_norm, kind, scope
		 )
		 SELECT b.name_norm, b.kind, b.scope, b.depth,
	        e.chunk_ref, e.doc_base AS base_ref,
	        min(e.page_start) AS page_start,
	        max(e.page_end) AS page_end,
	        count(*) AS via
	   FROM best b
	   JOIN proto_entities e
	     ON e.name_norm = b.name_norm
	    AND e.kind = b.kind
	    AND (b.kind <> 'section' OR e.doc_base = b.scope)
	  GROUP BY b.name_norm, b.kind, b.scope, b.depth,
	           e.chunk_ref, e.doc_base
		  ORDER BY b.depth, count(*) DESC, e.chunk_ref`,
		[...params, depth],
	)) as unknown as ReachableRow[];

	const merged = new Map<string, GraphHit>();
	for (const row of rows) {
		const existing = merged.get(row.chunk_ref);
		if (existing === undefined) {
			merged.set(row.chunk_ref, {
				chunkRef: row.chunk_ref,
				baseRef: row.base_ref,
				pageStart: row.page_start,
				pageEnd: row.page_end,
				depth: row.depth,
				paths: row.via,
			});
		} else {
			existing.depth = Math.min(existing.depth, row.depth);
			existing.paths += row.via;
		}
	}
	return [...merged.values()].sort(
		(a, b) =>
			a.depth - b.depth ||
			b.paths - a.paths ||
			(a.chunkRef < b.chunkRef ? -1 : 1),
	);
}

/** Page references of a chunk hit: one per page in `[pageStart, pageEnd]`. */
function chunkPageRefs(
	baseRef: string,
	pageStart: number | null,
	pageEnd: number | null,
): string[] {
	const end = pageEnd ?? pageStart;
	if (pageStart === null || end === null) return [];
	const refs: string[] = [];
	for (let page = pageStart; page <= end; page++) {
		refs.push(`${baseRef}#page=${page}`);
	}
	return refs;
}

/** Page references a captured search hit covers (mirrors `hitPageRefs`). */
function hitPageRefs(hit: SearchHit): string[] {
	const base = hit.base_ref ?? hit.reference;
	const start = hit.evidence?.page_start;
	const end = hit.evidence?.page_end ?? start;
	if (start === undefined || end === undefined) return [];
	const refs: string[] = [];
	for (let page = start; page <= end; page++) refs.push(`${base}#page=${page}`);
	return refs;
}

/**
 * Reciprocal-rank fusion of the captured list and the graph leg. Chunks found
 * by both legs get both contributions and move up; the result is cut to
 * `TOP_K`. The chunk reference each entry came from is kept so a caller can
 * look the chunk's text back up. PURE.
 */
export function fuseRrfEntries(
	capture: readonly SearchHit[],
	graph: readonly GraphHit[],
): { reference: string; hit: RankedHit }[] {
	const scores = new Map<string, { score: number; hit: RankedHit }>();
	capture.forEach((hit, index) => {
		const entry = scores.get(hit.reference);
		const contribution = 1 / (RRF_K + index + 1);
		if (entry === undefined) {
			scores.set(hit.reference, {
				score: contribution,
				hit: { pageRefs: hitPageRefs(hit), figureRefs: [] },
			});
		} else {
			entry.score += contribution;
		}
	});
	graph.forEach((hit, index) => {
		const contribution = 1 / (RRF_K + index + 1);
		const entry = scores.get(hit.chunkRef);
		if (entry === undefined) {
			scores.set(hit.chunkRef, {
				score: contribution,
				hit: {
					pageRefs: chunkPageRefs(hit.baseRef, hit.pageStart, hit.pageEnd),
					figureRefs: [],
				},
			});
		} else {
			entry.score += contribution;
			if (entry.hit.pageRefs.length === 0) {
				entry.hit.pageRefs = chunkPageRefs(
					hit.baseRef,
					hit.pageStart,
					hit.pageEnd,
				);
			}
		}
	});
	return [...scores.entries()]
		.sort((a, b) => b[1].score - a[1].score)
		.slice(0, TOP_K)
		.map(([reference, entry]) => ({ reference, hit: entry.hit }));
}

/** {@link fuseRrfEntries} reduced to the ranked hits the metrics consume. */
export function fuseRrf(
	capture: readonly SearchHit[],
	graph: readonly GraphHit[],
): RankedHit[] {
	return fuseRrfEntries(capture, graph).map((entry) => entry.hit);
}

function configMetrics(cases: EvalCase[]): ConfigMetrics {
	const r5 = pageMetrics(cases, 5);
	const r10 = pageMetrics(cases, 10);
	const mrr = pageMetrics(cases, TOP_K);
	let full = 0;
	let hit = 0;
	for (const testCase of cases) {
		const relevant = new Set(testCase.expectedPageRefs);
		if (relevant.size === 0) continue;
		const found = new Set<string>();
		for (const ranked of testCase.hits.slice(0, TOP_K)) {
			for (const ref of ranked.pageRefs) {
				if (relevant.has(ref)) found.add(ref);
			}
		}
		if (found.size === relevant.size) full++;
		if (found.size > 0) hit++;
	}
	const scored = cases.filter((c) => c.expectedPageRefs.length > 0).length;
	return {
		recallAt5: r5.recallAtK,
		recallAt10: r10.recallAtK,
		mrr: mrr.mrr,
		ndcgAt10: r10.ndcgAtK,
		fullCoverageAt10: scored === 0 ? 0 : full / scored,
		hitAt10: scored === 0 ? 0 : hit / scored,
		questions: scored,
	};
}

function groupMetrics(
	cases: EvalCase[],
	groupOf: (c: EvalCase) => string,
): GroupMetrics[] {
	const groups = new Map<string, EvalCase[]>();
	for (const testCase of cases) {
		const group = groupOf(testCase);
		const list = groups.get(group);
		if (list === undefined) groups.set(group, [testCase]);
		else list.push(testCase);
	}
	return [...groups.entries()]
		.sort((a, b) => (a[0] < b[0] ? -1 : 1))
		.map(([group, list]) => ({ group, ...configMetrics(list) }));
}

function percentile(values: readonly number[], q: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? 0;
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			capture: { type: "string" },
			golden: { type: "string" },
			depth: { type: "string", default: "2" },
			"seed-kinds": { type: "string", default: "all" },
			out: { type: "string" },
		},
	});
	if (values.capture === undefined || values.golden === undefined) {
		throw new Error("--capture and --golden are required");
	}
	const databaseUrl = process.env.GRAPH_EVAL_DATABASE_URL;
	if (databaseUrl === undefined) {
		throw new Error("GRAPH_EVAL_DATABASE_URL is required");
	}
	const depth = Math.max(1, Number(values.depth) || 2);
	const seedKindsArg = values["seed-kinds"] ?? "all";
	const seedKinds =
		seedKindsArg === "all"
			? undefined
			: new Set(
					seedKindsArg
						.split(",")
						.map((kind) => kind.trim())
						.filter((kind) => kind.length > 0),
				);

	const set: GoldenSet = await loadGoldenSet(values.golden);
	const capture = (await Bun.file(values.capture).json()) as Record<
		string,
		SearchHit[]
	>;
	const documentsById = new Map(
		set.documents.map((doc) => [doc.id, doc.reference]),
	);

	const sql = new SQL(databaseUrl);
	try {
		const entityRows = (await sql.unsafe(
			`SELECT DISTINCT name_norm, kind, doc_base,
			        page_start, page_end, chunk_ref
			   FROM proto_entities`,
		)) as unknown as ProtoEntityRow[];
		const titleRows = (await sql.unsafe(
			`SELECT DISTINCT ON (base_ref) base_ref, title
			   FROM vc_multihop
			  WHERE title IS NOT NULL
			  ORDER BY base_ref`,
		)) as unknown as { base_ref: string; title: string }[];
		const titleOfBase = new Map(
			titleRows.map((row) => [row.base_ref, norm(row.title)]),
		);

		const captureCases: EvalCase[] = [];
		const fusedCases: EvalCase[] = [];
		const questionReports: QuestionReport[] = [];
		const latencies: number[] = [];
		let newChunksTotal = 0;

		for (const question of set.questions) {
			const doc = set.documents.find((d) => d.id === question.document);
			if (doc === undefined) continue;
			const expected = expectedRefs(question, doc.reference, documentsById);
			const hits = capture[question.id] ?? [];
			const started = performance.now();
			const seeds = findSeeds(question.question, entityRows, titleOfBase, seedKinds);
			const graph = await expandGraph(sql, seeds, depth);
			const graphMs = performance.now() - started;
			latencies.push(graphMs);

			const captureRefs = new Set(hits.map((h) => h.reference));
			const newChunks = graph.filter((g) => !captureRefs.has(g.chunkRef));
			newChunksTotal += newChunks.length;

			captureCases.push({
				id: question.id,
				expectedPageRefs: expected.pages,
				expectedFigureRefs: expected.figures,
				hits: hits.map((hit) => ({
					pageRefs: hitPageRefs(hit),
					figureRefs: [],
				})),
				...(question.abstain === true ? { abstain: true } : {}),
			});
			fusedCases.push({
				id: question.id,
				expectedPageRefs: expected.pages,
				expectedFigureRefs: expected.figures,
				hits: fuseRrf(hits, graph),
				...(question.abstain === true ? { abstain: true } : {}),
			});
			questionReports.push({
				id: question.id,
				group: questionGroup(question.id),
				seeds: seeds.length,
				graphChunks: graph.length,
				newChunks: newChunks.length,
				graphMs: Math.round(graphMs * 100) / 100,
			});
		}

		const groupOf = (c: EvalCase): string => questionGroup(c.id);
		const report: FusionReport = {
			depth,
			seedKinds: seedKindsArg,
			capture: configMetrics(captureCases),
			fused: configMetrics(fusedCases),
			byGroup: {
				capture: groupMetrics(captureCases, groupOf),
				fused: groupMetrics(fusedCases, groupOf),
			},
			questions: questionReports,
			latency: {
				p50Ms: Math.round(percentile(latencies, 0.5) * 100) / 100,
				p95Ms: Math.round(percentile(latencies, 0.95) * 100) / 100,
			},
			avgNewChunks:
				questionReports.length === 0
					? 0
					: Math.round((newChunksTotal / questionReports.length) * 100) / 100,
		};
		const rendered = JSON.stringify(report, null, 2);
		if (values.out !== undefined) {
			await Bun.write(values.out, `${rendered}\n`);
		}
		console.log(rendered);
	} finally {
		await sql.end();
	}
}

if (import.meta.main) {
	await main();
}
