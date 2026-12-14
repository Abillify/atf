// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Retrieval eval harness for Document Intelligence v2 (task T0.1).
 *
 * Runs the versioned golden set against Search's `POST /search`, derives page-
 * and figure-level references from each hit's `base_ref` and `evidence`, and
 * reports Recall@5/10 (page and figure), MRR and Figure-Hit-Rate. A JSON and a
 * Markdown report are written; the JSON is the machine-comparable baseline that
 * later phases diff against.
 *
 * With `--v2` the same golden questions are run against Search's `POST
 * /v2/search` instead, exercising the full Phase-3 retrieval pipeline
 * (identifier RRF, rerank-with-context, diversification, small-to-big
 * expansion). The v2 hit shape (top-level `pages`, `assets`) is normalised back
 * to the same reference-bearing shape the v1 path uses, so the metrics and the
 * report layout are identical and directly comparable — only the endpoint and
 * request body differ. Everything else (offline `--responses`/`--capture`,
 * `--extractions`, the report) is unchanged.
 *
 * With `--retrieve` the golden questions run against Search's `POST
 * /v2/retrieve` (answer-ready retrieval) instead; the response's `evidence`
 * entries map back to the same hit shape, so page recall, MRR, nDCG and
 * latency are comparable across endpoints. `/v2/retrieve` carries no figure
 * evidence, so Figure Recall reports as null for this mode.
 *
 * Usage:
 *   bun run scripts/eval/retrieval.ts \
 *     --collection <name> \
 *     [--fixture scripts/eval/golden-set/golden-set.v1.json] \
 *     [--base-url http://127.0.0.1:3002] \
 *     [--token <bearer>] \
 *     [--k 5,10] \
 *     [--out reports/retrieval] \
 *     [--label baseline] \
 *     [--v2] \
 *     [--retrieve] \
 *     [--extractions <captured-extractions.json>] \
 *     [--shard <i/n> --shard-out <path> | --merge <shard.json,...>]
 *
 * `--shard i/n` runs a round-robin slice of the golden set and writes raw hits
 * and latencies instead of a report; `--merge` scores the shard files of one
 * sharded run together, so a slow configuration can be spread across runners
 * without changing its metrics or gates.
 *
 * Extraction-quality metrics (task T2.10) — table-cell
 * accuracy, label-coverage and BPMN node/edge recall — are scored offline
 * against the golden set's ground-truth annotations. Supply the produced
 * extraction output per question id with `--extractions`; without it those
 * metrics report as pending (0, no produced output to score).
 *
 * Offline / deterministic mode (no live Search, e.g. for the committed baseline
 * skeleton and for CI without a backend):
 *   bun run scripts/eval/retrieval.ts --responses <captured-responses.json> ...
 * where the responses file maps question id → the `results` array of a search
 * response. `--capture <path>` writes such a file from a live run so a baseline
 * can be reproduced deterministically.
 *
 * Exit code is 0 on success; non-zero on fixture/backend errors or when
 * `--min-page-recall` / `--min-figure-recall` gates are set and not met.
 */

import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
	aggregateExtractionMetrics,
	type BpmnEdge,
	type BpmnNode,
	type ExtractionCase,
	type ExtractionMetrics,
	type Grid,
} from "./extraction-metrics.ts";
import {
	documentRef,
	extractionCoverage,
	figureRef,
	type GoldenQuestion,
	type GoldenSet,
	type GoldenSetProvenance,
	loadGoldenSet,
	pageRef,
	safeText,
} from "./golden-set.ts";
import {
	abstentionMetrics,
	type EvalCase,
	figureHitRate,
	figureMetrics,
	overallMrr,
	pageMetrics,
	type RankedHit,
} from "./metrics.ts";

// ─── Minimal shape of a Search hit we depend on ────────────────────────────────

interface SearchEvidence {
	page_start?: number;
	page_end?: number;
	modality?: "image";
	figure_id?: string;
}

export interface SearchHit {
	base_ref?: string;
	reference: string;
	evidence?: SearchEvidence;
	/** Raw retrieval score; scale depends on the search mode (see score_scale). */
	score?: number;
}

// ─── Minimal shape of a `/v2/search` hit we depend on ──────────────

/** A v2 asset reference on a hit (`shapeHitV2`, Requirement 13.5). */
interface SearchAssetV2 {
	/** "hit" when the hit IS this figure; "referenced" when it merely points at it. */
	relation?: "hit" | "referenced";
	figure_id?: string;
	kind?: string;
}

/**
 * The subset of a `/v2/search` hit (`SearchHitV2`) the harness
 * reads. Page info is top-level (`pages`), not under `evidence`; a figure hit is
 * an `asset` with `relation:"hit"` and a `figure_id`. `evidence` is passed
 * through by the v2 shaper and kept only as a fallback.
 */
interface SearchHitV2 {
	base_ref?: string;
	reference: string;
	unit_type?: string;
	score?: number;
	pages?: { start?: number; end?: number } | null;
	assets?: SearchAssetV2[];
	evidence?: SearchEvidence;
}

/**
 * Normalise a `/v2/search` hit into the v1 {@link SearchHit} shape so the same
 * reference-derivation and metrics run unchanged. PURE: no I/O.
 *
 * - Pages: prefer the top-level `pages.{start,end}`; fall back to `evidence`.
 * - Figure: the hit is a figure when it carries an asset with `relation:"hit"`
 *   and a `figure_id` (the v2 equivalent of v1's `evidence.modality === "image"`
 *   with a `figure_id`). Referenced figures are NOT the hit's own figure and are
 *   ignored for figure recall, matching the v1 semantics. Falls back to
 *   `evidence` when no such asset is present.
 */
export function normalizeV2Hit(hit: SearchHitV2): SearchHit {
	const start = hit.pages?.start ?? hit.evidence?.page_start;
	const end = hit.pages?.end ?? hit.evidence?.page_end ?? start;
	const hitFigure = (hit.assets ?? []).find(
		(a) => a.relation === "hit" && typeof a.figure_id === "string",
	);
	const figureId = hitFigure?.figure_id ?? hit.evidence?.figure_id;
	const modality: "image" | undefined =
		hitFigure !== undefined || hit.evidence?.modality === "image"
			? "image"
			: undefined;
	const evidence: SearchEvidence = {};
	if (start !== undefined) evidence.page_start = start;
	if (end !== undefined) evidence.page_end = end;
	if (modality !== undefined) evidence.modality = modality;
	if (figureId !== undefined) evidence.figure_id = figureId;
	return {
		base_ref: hit.base_ref,
		reference: hit.reference,
		evidence,
		...(typeof hit.score === "number" ? { score: hit.score } : {}),
	};
}

// ─── Minimal shape of a `/v2/retrieve` response we depend on ───────────────────

/**
 * One `evidence` element of a `/v2/retrieve` response (`PackedEvidence`):
 * `reference`/`base_ref` plus `page_start`/`page_end` when the chunk carries
 * pages. The endpoint returns no figure evidence.
 */
interface RetrieveEvidenceV2 {
	reference: string;
	base_ref?: string;
	page_start?: number;
	page_end?: number;
	score?: number;
}

/**
 * Map one `/v2/retrieve` evidence element into the {@link SearchHit} shape the
 * metrics consume; the rank is the element's position in the `evidence`
 * array. PURE.
 */
export function normalizeRetrieveEvidence(item: RetrieveEvidenceV2): SearchHit {
	const evidence: SearchEvidence = {};
	if (typeof item.page_start === "number") evidence.page_start = item.page_start;
	if (typeof item.page_end === "number") evidence.page_end = item.page_end;
	return {
		...(item.base_ref !== undefined ? { base_ref: item.base_ref } : {}),
		reference: item.reference,
		evidence,
		...(typeof item.score === "number" ? { score: item.score } : {}),
	};
}

// ─── CLI parsing ───────────────────────────────────────────────────────────────

export interface Args {
  fixture: string;
  collection: string;
  baseUrl: string;
  token?: string;
  cutoffs: number[];
  out: string;
  label: string;
  /** Target `POST /v2/search` instead of the v1 `POST /search`. */
  v2: boolean;
  /**
   * Target `POST /v2/retrieve` (answer-ready retrieval) instead of the search
   * endpoints. Mutually exclusive with `--v2`, `--hyde`, `--rerank` and
   * `--search-mode`: the retrieve pipeline has its own fixed configuration.
   */
  retrieve: boolean;
  /** `budget_tokens` on the retrieve request (default 4000). */
  budgetTokens: number;
  /** `max_subqueries` on the retrieve request (default 4). */
  maxSubqueries: number;
  responses?: string;
  capture?: string;
  extractions?: string;
  minPageRecall?: number;
  minFigureRecall?: number;
  /**
   * Retrieval-mode ablation: `dense`, `hybrid`
   * or `fts`. Sent as `X-Search-Mode` on v1; mapped to the `hybrid` body flag
   * on v2 (`dense` → `hybrid:false`, which is the closest v2 equivalent).
   */
  searchMode?: "dense" | "hybrid" | "fts";
  /** Enable cross/bi-encoder reranking (`X-Rerank: true` / v2 body `rerank`). */
  rerank: boolean;
  /** Enable HyDE query expansion (`X-Hyde: true` / v2 body `hyde`). */
  hyde: boolean;
  /** Threshold file: regression below any floor fails the run. */
  thresholds?: string;
  /**
   * Abstention score gate: a question counts as answered only when a top-k hit
   * has a score ≥ this value. Unset: any returned hit counts as an answer.
   * Scores are NOT comparable across search modes or rerankers; pick the gate
   * per configuration.
   */
  abstainMinScore?: number;
  /**
   * Run only this round-robin slice of the golden set (`--shard i/n`) and write
   * the raw hits and latencies to `shardOut` instead of a report. A shard sees
   * only part of the set, so it never gates; `--merge` scores the union.
   */
  shard?: Shard;
  /** Shard capture file written by a `--shard` run (`--shard-out`). */
  shardOut?: string;
  /** Shard capture files to score together (`--merge a.json,b.json,...`). */
  merge?: string[];
}

/** One slice of a sharded run: `index` of `total`, 1-based. */
export interface Shard {
  index: number;
  total: number;
}

/** The retrieval-quality floors a thresholds file can carry (all 0–1). */
interface Thresholds {
  page_recall?: number;
  figure_recall?: number;
  mrr?: number;
  ndcg?: number;
  p50_latency_ms?: number;
  p95_latency_ms?: number;
}

/**
 * The produced extraction output for one question, as captured from a live
 * Extract run and fed back with `--extractions` for an offline, deterministic
 * score. Every field is optional so a capture can carry only what a document
 * actually produced.
 */
interface ProducedExtraction {
	/** Produced table grid, from a `table`/`data` block transcription. */
	table?: string[][];
	/** Flattened figure transcription/label text. */
	text?: string;
	/** Produced BPMN/flowchart process transcription. */
	process?: { nodes?: BpmnNode[]; edges?: BpmnEdge[] };
}

const HERE = import.meta.dir;
const ROOT = resolve(HERE, "..", "..");
const DEFAULT_FIXTURE = resolve(HERE, "golden-set", "golden-set.v1.json");

/** Defaults matching the server-side retrieve defaults for the eval harness. */
const DEFAULT_BUDGET_TOKENS = 4000;
const DEFAULT_MAX_SUBQUERIES = 4;

export function parseArgs(argv: string[]): Args {
	const get = (name: string): string | undefined => {
		const index = argv.indexOf(name);
		return index >= 0 ? argv[index + 1] : undefined;
	};
	const has = (name: string): boolean => argv.includes(name);
	const cutoffsRaw = get("--k") ?? "5,10";
	const cutoffs = cutoffsRaw
		.split(",")
		.map((value) => Number.parseInt(value.trim(), 10))
		.filter((value) => Number.isInteger(value) && value > 0);
	if (cutoffs.length === 0) {
		throw new Error(
			"--k must be a comma-separated list of positive integers, e.g. 5,10",
		);
	}
	const num = (name: string): number | undefined => {
		const raw = get(name);
		if (raw === undefined) return undefined;
		const value = Number.parseFloat(raw);
		if (!Number.isFinite(value) || value < 0 || value > 1) {
			throw new Error(`${name} must be a number between 0 and 1`);
		}
		return value;
	};
	const finiteNumber = (name: string): number | undefined => {
		const raw = get(name);
		if (raw === undefined) return undefined;
		const value = Number.parseFloat(raw);
		if (!Number.isFinite(value)) {
			throw new Error(`${name} must be a finite number`);
		}
		return value;
	};
	const positiveInt = (name: string, fallback: number): number => {
		const raw = get(name);
		if (raw === undefined) return fallback;
		const value = Number.parseInt(raw, 10);
		if (!Number.isInteger(value) || value <= 0) {
			throw new Error(`${name} must be a positive integer`);
		}
		return value;
	};
	const retrieve = has("--retrieve");
	if (retrieve) {
		// The retrieve pipeline fixes its own configuration; combining it with a
		// search-endpoint knob would silently ignore that knob.
		for (const flag of ["--v2", "--hyde", "--rerank", "--search-mode"]) {
			if (has(flag)) {
				throw new Error(`--retrieve cannot be combined with ${flag}`);
			}
		}
	}
	const shard = parseShard(get("--shard"));
	const shardOut = get("--shard-out");
	const mergeRaw = get("--merge");
	const merge =
		mergeRaw === undefined
			? undefined
			: mergeRaw
					.split(",")
					.map((value) => value.trim())
					.filter((value) => value.length > 0);
	if (shard !== undefined) {
		// A shard sees only part of the golden set: a gate on it would score a
		// partial sample, and an offline replay has nothing to split.
		for (const flag of [
			"--thresholds",
			"--min-page-recall",
			"--min-figure-recall",
			"--responses",
			"--capture",
			"--merge",
		]) {
			if (has(flag)) {
				throw new Error(`--shard cannot be combined with ${flag}`);
			}
		}
		if (shardOut === undefined) {
			throw new Error("--shard requires --shard-out <path>");
		}
	} else if (shardOut !== undefined) {
		throw new Error("--shard-out requires --shard i/n");
	}
	if (merge !== undefined) {
		if (merge.length === 0) {
			throw new Error("--merge needs a comma-separated list of shard files");
		}
		for (const flag of ["--responses", "--capture"]) {
			if (has(flag)) {
				throw new Error(`--merge cannot be combined with ${flag}`);
			}
		}
	}
	return {
    fixture: get("--fixture") ?? DEFAULT_FIXTURE,
    collection: get("--collection") ?? "documents",
    baseUrl: (
      get("--base-url") ??
      process.env.SEARCH_BASE_URL ??
      "http://127.0.0.1:3002"
    ).replace(/\/$/, ""),
    token: get("--token") ?? process.env.SEARCH_TOKEN,
    cutoffs: [...new Set(cutoffs)].sort((a, b) => a - b),
    out: get("--out") ?? "reports/retrieval",
    label: get("--label") ?? "run",
    v2: has("--v2"),
    retrieve,
    budgetTokens: positiveInt("--budget-tokens", DEFAULT_BUDGET_TOKENS),
    maxSubqueries: positiveInt("--max-subqueries", DEFAULT_MAX_SUBQUERIES),
    responses: get("--responses"),
    capture: get("--capture"),
    extractions: get("--extractions"),
    minPageRecall: num("--min-page-recall"),
    minFigureRecall: num("--min-figure-recall"),
    searchMode: searchModeFlag(get("--search-mode")),
    rerank: has("--rerank"),
    hyde: has("--hyde"),
    thresholds: get("--thresholds"),
    abstainMinScore: finiteNumber("--abstain-min-score"),
    ...(shard !== undefined ? { shard } : {}),
    ...(shardOut !== undefined ? { shardOut } : {}),
    ...(merge !== undefined ? { merge } : {}),
  };
}

/** Parse `--shard i/n` (1 ≤ i ≤ n). PURE. */
export function parseShard(raw: string | undefined): Shard | undefined {
	if (raw === undefined) return undefined;
	const match = /^(\d+)\/(\d+)$/.exec(raw.trim());
	const index = match ? Number.parseInt(match[1] ?? "", 10) : Number.NaN;
	const total = match ? Number.parseInt(match[2] ?? "", 10) : Number.NaN;
	if (!(index >= 1 && total >= 1 && index <= total)) {
		throw new Error("--shard must be i/n with 1 <= i <= n, e.g. 2/3");
	}
	return { index, total };
}

/**
 * The round-robin slice of `items` that shard `index` of `total` runs.
 * Round-robin rather than contiguous blocks keeps every document kind spread
 * across all shards, so the shards take about the same time. PURE.
 */
export function shardSlice<T>(items: readonly T[], shard: Shard): T[] {
	return items.filter((_, position) => position % shard.total === shard.index - 1);
}

function searchModeFlag(
  raw: string | undefined,
): "dense" | "hybrid" | "fts" | undefined {
  if (raw === undefined) return undefined;
  if (raw === "dense" || raw === "hybrid" || raw === "fts") return raw;
  throw new Error("--search-mode must be one of: dense, hybrid, fts");
}

// ─── Reference derivation from a hit ───────────────────────────────────────────

/** Page references a hit covers: one per page in `[page_start, page_end]`. */
function hitPageRefs(hit: SearchHit): string[] {
	const base = hit.base_ref ?? hit.reference;
	const start = hit.evidence?.page_start;
	const end = hit.evidence?.page_end ?? start;
	if (start === undefined || end === undefined) return [];
	const refs: string[] = [];
	for (let page = start; page <= end; page++) refs.push(pageRef(base, page));
	return refs;
}

/**
 * Strip the v1 figure-unit suffix from a hit's base reference. v1 Search keys
 * figure units by `<document reference>/figures/<figure id>` and writes that
 * value into `base_ref` (ingest-jobs chunk points), while the golden set
 * annotates figures against the DOCUMENT reference. v2 does not add the suffix
 * (the batch worker writes the document reference), so stripping is a no-op
 * there. PURE.
 */
export function documentBaseRef(base: string, figureId: string): string {
	const suffix = `/figures/${figureId}`;
	return base.endsWith(suffix) ? base.slice(0, -suffix.length) : base;
}

/** Figure references a hit covers: its figure when the evidence is an image. */
function hitFigureRefs(hit: SearchHit): string[] {
  const evidence = hit.evidence;
  if (evidence?.modality === "image" && evidence.figure_id) {
    const base = hit.base_ref ?? hit.reference;
    return [
      figureRef(documentBaseRef(base, evidence.figure_id), evidence.figure_id),
    ];
  }
  return [];
}

export function toRankedHits(hits: SearchHit[]): RankedHit[] {
	return hits.map((hit) => ({
		pageRefs: hitPageRefs(hit),
		figureRefs: hitFigureRefs(hit),
		...(typeof hit.score === "number" ? { score: hit.score } : {}),
	}));
}

export function expectedRefs(
	question: GoldenQuestion,
	docReference: string,
	documentsById?: ReadonlyMap<string, string>,
): {
	pages: string[];
	figures: string[];
} {
	const base = documentRef(docReference);
	const pages = question.expectedPages.map((page) => pageRef(base, page));
	const figures = question.expectedFigures.map((figure) =>
		figureRef(base, figure),
	);
	// Multi-hop questions (WS-19) add the expected pages/figures of every
	// other document in their answer chain, resolved through the set's
	// document ids. A set without cross-document questions never needs the map.
	for (const cross of question.crossDocuments ?? []) {
		const crossReference = documentsById?.get(cross.document);
		if (crossReference === undefined) {
			throw new Error(
				`question "${question.id}" cross-references document "${cross.document}", but no document map was provided`,
			);
		}
		const crossBase = documentRef(crossReference);
		for (const page of cross.pages ?? []) pages.push(pageRef(crossBase, page));
		for (const figure of cross.figures ?? []) {
			figures.push(figureRef(crossBase, figure));
		}
	}
	return { pages, figures };
}

// ─── Search driver ─────────────────────────────────────────────────────────────

/**
 * Run one question. `label` is the question id on personal-data goldsets and
 * the question text otherwise (see {@link safeText}), so a failing request can
 * be identified without the error message — which lands on stderr next to the
 * report — leaking annotated content.
 */
async function runSearch(
	args: Args,
	question: string,
	maxResults: number,
	label: string,
): Promise<SearchHit[]> {
	if (args.retrieve) return runRetrieveV2(args, question, label);
	return args.v2
		? runSearchV2(args, question, maxResults, label)
		: runSearchV1(args, question, maxResults, label);
}

/** v1 `POST /search`: text/plain body, `X-Collection` / `X-Max-Results` headers. */
async function runSearchV1(
  args: Args,
  question: string,
  maxResults: number,
  label: string,
): Promise<SearchHit[]> {
  const headers: Record<string, string> = {
    "Content-Type": "text/plain",
    "X-Collection": args.collection,
    "X-Max-Results": String(maxResults),
  };
  if (args.token) headers.Authorization = `Bearer ${args.token}`;
  // Ablation knobs: the Search API validates X-Search-Mode and
  // takes precedence over the legacy X-Hybrid header.
  if (args.searchMode !== undefined) headers["X-Search-Mode"] = args.searchMode;
  if (args.rerank) headers["X-Rerank"] = "true";
  if (args.hyde) headers["X-Hyde"] = "true";
  const response = await fetch(`${args.baseUrl}/search`, {
    method: "POST",
    headers,
    body: question,
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `Search ${response.status} for ${label}: ${detail.slice(0, 200)}`,
    );
  }
  const payload = (await response.json()) as { results?: SearchHit[] };
  return Array.isArray(payload.results) ? payload.results : [];
}

/**
 * v2 `POST /v2/search`: JSON body, `X-Collection` header. Exercises
 * the full Phase-3 pipeline (identifier RRF, rerank-with-context, diversify,
 * expansion). The v2 hits are normalised back to the v1 {@link SearchHit} shape
 * so the metrics are identical and directly comparable.
 */
async function runSearchV2(
	args: Args,
	question: string,
	maxResults: number,
	label: string,
): Promise<SearchHit[]> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"X-Collection": args.collection,
	};
	if (args.token) headers.Authorization = `Bearer ${args.token}`;
  const body: Record<string, unknown> = {
    query: question,
    limit: maxResults,
    include_assets: "refs",
  };
  // v2 has no fts-only mode; `dense` maps to hybrid:false, `hybrid`/`fts`
  // both run the hybrid pipeline (the closest v2 equivalents).
  if (args.searchMode !== undefined) body.hybrid = args.searchMode !== "dense";
  if (args.rerank) body.rerank = true;
  if (args.hyde) body.hyde = true;
	const response = await fetch(`${args.baseUrl}/v2/search`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		throw new Error(
			`Search v2 ${response.status} for ${label}: ${detail.slice(0, 200)}`,
		);
	}
	const payload = (await response.json()) as { results?: SearchHitV2[] };
	const hits = Array.isArray(payload.results) ? payload.results : [];
	return hits.map(normalizeV2Hit);
}

/**
 * `POST /v2/retrieve` (answer-ready retrieval): JSON body with the question,
 * `budget_tokens` and `max_subqueries`, `X-Collection` header like v2 search.
 * The packing budget — not a result limit — decides how many evidence entries
 * come back; their order is the ranking the metrics consume. The endpoint
 * carries no figure evidence, so figure metrics are reported as null for this
 * mode (see `figures_measured` in the report).
 */
export async function runRetrieveV2(
	args: Args,
	question: string,
	label = question,
): Promise<SearchHit[]> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"X-Collection": args.collection,
	};
	if (args.token) headers.Authorization = `Bearer ${args.token}`;
	const body = {
		question,
		budget_tokens: args.budgetTokens,
		max_subqueries: args.maxSubqueries,
	};
	const response = await fetch(`${args.baseUrl}/v2/retrieve`, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});
	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		throw new Error(
			`Retrieve v2 ${response.status} for ${label}: ${detail.slice(0, 200)}`,
		);
	}
	const payload = (await response.json()) as { evidence?: RetrieveEvidenceV2[] };
	const evidence = Array.isArray(payload.evidence) ? payload.evidence : [];
	return evidence.map(normalizeRetrieveEvidence);
}

// ─── Report shaping ────────────────────────────────────────────────────────────

interface Report {
  label: string;
  generated_at: string;
  fixture: {
    version: string;
    path: string;
    documents: number;
    questions: number;
    /**
     * Goldset provenance (T2.1) when the fixture declares it. With
     * `contains_personal_data` the report carries identifiers only — no
     * question or answer text appears anywhere in this document or the
     * Markdown rendering.
     */
    provenance?: GoldenSetProvenance;
  };
  parameters: {
    collection: string;
    base_url: string;
    cutoffs: number[];
    mode: "live" | "offline";
    /** Which endpoint the run targeted: v1 `/search`, v2 `/v2/search` or v2 `/v2/retrieve`. */
    endpoint: "v1" | "v2" | "retrieve";
    /** Ablation configuration of this run. */
    search_mode?: "dense" | "hybrid" | "fts";
    rerank?: boolean;
    hyde?: boolean;
    /**
     * Number of `--shard` slices this report was merged from (`--merge`).
     * Absent for an unsharded run. Latency samples then come from several
     * runners of the same type.
     */
    shards?: number;
  };
  /**
   * Query latency percentiles in milliseconds. Measured
   * client-side around the search call in live mode; absent offline.
   */
  latency?: { p50_ms: number; p95_ms: number; samples: number };
  /** True when no hits were observed at all — a skeleton awaiting a live run. */
  pending: boolean;
  metrics: {
    page: Record<string, ReturnType<typeof pageMetrics>>;
    /**
     * Figure metrics, or null when the endpoint carries no figure evidence
     * (`--retrieve`): Figure Recall is then not measured and figure thresholds
     * are skipped rather than scored as misses.
     */
    figure: Record<string, ReturnType<typeof figureMetrics>> | null;
    mrr: Record<string, number>;
    figure_hit_rate: Record<string, ReturnType<typeof figureHitRate>>;
    /** Abstention on unanswerable questions, per cutoff (see `abstention_gate`). */
    abstention: Record<string, ReturnType<typeof abstentionMetrics>>;
  };
  /** Score gate used for abstention, or null when any hit counts as an answer. */
  abstention_min_score: number | null;
  /**
   * Extraction-quality metrics (task T2.10). Scored offline
   * against the golden set's ground-truth annotations when a `--extractions`
   * capture is supplied; otherwise `extraction.pending` is true and the metrics
   * are 0 (no produced output to score).
   */
  extraction: ExtractionMetrics;
  coverage: {
    by_kind: Record<string, number>;
    /** Unanswerable questions (`abstain: true`). */
    abstain_questions: number;
    page_questions: number;
    figure_questions: number;
    cell_questions: number;
    table_annotations: number;
    label_annotations: number;
    bpmn_annotations: number;
  };
}

/**
 * Turn the golden set's ground-truth extraction annotations plus an optional map
 * of produced extractions into scorable cases. A question with no annotation is
 * skipped; a question with an annotation but no produced output still produces a
 * case (so the aggregate reports "pending"), carrying only the expected side.
 */
function buildExtractionCases(
	set: GoldenSet,
	produced: Record<string, ProducedExtraction> | undefined,
): ExtractionCase[] {
	const cases: ExtractionCase[] = [];
	for (const question of set.questions) {
		const annotation = question.extraction;
		if (annotation === undefined) continue;
		const out = produced?.[question.id];
		const kase: ExtractionCase = { id: question.id };
		if (annotation.expectedTable !== undefined) {
			kase.expectedTable = annotation.expectedTable as Grid;
			if (out?.table !== undefined) kase.producedTable = out.table as Grid;
		}
		if (annotation.expectedLabels !== undefined) {
			kase.expectedLabels = annotation.expectedLabels;
			if (out?.text !== undefined) kase.producedText = out.text;
		}
		if (
			annotation.expectedNodes !== undefined ||
			annotation.expectedEdges !== undefined
		) {
			kase.expectedNodes = annotation.expectedNodes ?? [];
			kase.expectedEdges = annotation.expectedEdges ?? [];
			if (out?.process !== undefined) {
				kase.producedProcess = {
					nodes: out.process.nodes ?? [],
					edges: out.process.edges ?? [],
				};
			}
		}
		cases.push(kase);
	}
	return cases;
}

/** Percentile (nearest-rank) over an unsorted sample. PURE. */
export function percentile(values: readonly number[], q: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const rank = Math.max(1, Math.ceil(q * sorted.length));
	return sorted[rank - 1] ?? 0;
}

function buildReport(
  args: Args,
  set: GoldenSet,
  cases: EvalCase[],
  extractionCases: ExtractionCase[],
  mode: "live" | "offline",
  latenciesMs: number[] = [],
): Report {
  const page: Record<string, ReturnType<typeof pageMetrics>> = {};
  const figure: Record<string, ReturnType<typeof figureMetrics>> = {};
  const mrr: Record<string, number> = {};
  const hitRate: Record<string, ReturnType<typeof figureHitRate>> = {};
  const abstention: Record<string, ReturnType<typeof abstentionMetrics>> = {};
  // `/v2/retrieve` returns no figure evidence: Figure Recall is reported as
  // null for that mode instead of a misleading 0.
  const figuresMeasured = !args.retrieve;
  for (const k of args.cutoffs) {
    abstention[String(k)] = abstentionMetrics(cases, k, args.abstainMinScore);
    page[String(k)] = pageMetrics(cases, k);
    if (figuresMeasured) figure[String(k)] = figureMetrics(cases, k);
    mrr[String(k)] = overallMrr(cases, k);
    hitRate[String(k)] = figureHitRate(cases, k);
  }
  const byKind: Record<string, number> = {};
  const docKind = new Map(set.documents.map((d) => [d.id, d.kind]));
  for (const q of set.questions) {
    const kind = docKind.get(q.document) ?? "unknown";
    byKind[kind] = (byKind[kind] ?? 0) + 1;
  }
  const totalHits = cases.reduce((sum, c) => sum + c.hits.length, 0);
  const extraction = aggregateExtractionMetrics(extractionCases);
  const annotationCoverage = extractionCoverage(set);
  return {
    label: args.label,
    pending: totalHits === 0,
    generated_at: new Date().toISOString(),
    fixture: {
      version: set.version,
      path: args.fixture,
      documents: set.documents.length,
      questions: set.questions.length,
      ...(set.provenance !== undefined ? { provenance: set.provenance } : {}),
    },
    parameters: {
      collection: args.collection,
      base_url: args.baseUrl,
      cutoffs: args.cutoffs,
      mode,
      endpoint: args.retrieve ? "retrieve" : args.v2 ? "v2" : "v1",
      ...(args.searchMode !== undefined
        ? { search_mode: args.searchMode }
        : {}),
      ...(args.rerank ? { rerank: true } : {}),
      ...(args.hyde ? { hyde: true } : {}),
      ...(args.merge !== undefined ? { shards: args.merge.length } : {}),
    },
    ...(latenciesMs.length > 0
      ? {
          latency: {
            p50_ms: Math.round(percentile(latenciesMs, 0.5) * 10) / 10,
            p95_ms: Math.round(percentile(latenciesMs, 0.95) * 10) / 10,
            samples: latenciesMs.length,
          },
        }
      : {}),
    metrics: {
      page,
      figure: figuresMeasured ? figure : null,
      mrr,
      figure_hit_rate: hitRate,
      abstention,
    },
    abstention_min_score: args.abstainMinScore ?? null,
    extraction,
    coverage: {
      by_kind: byKind,
      abstain_questions: set.questions.filter((q) => q.abstain === true).length,
      page_questions: set.questions.filter((q) => q.expectedPages.length > 0)
        .length,
      figure_questions: set.questions.filter(
        (q) => q.expectedFigures.length > 0,
      ).length,
      cell_questions: set.questions.filter((q) => q.expectedCells.length > 0)
        .length,
      table_annotations: annotationCoverage.table,
      label_annotations: annotationCoverage.label,
      bpmn_annotations: annotationCoverage.bpmn,
    },
  };
}

function pct(value: number): string {
	return `${(value * 100).toFixed(1)}%`;
}

export function renderMarkdown(report: Report): string {
	const cutoffs = report.parameters.cutoffs;
	const lines: string[] = [];
	lines.push(`# Retrieval evaluation — ${report.label}`);
	lines.push("");
	lines.push(`Generated: ${report.generated_at}`);
	lines.push("");
	lines.push(
		`Fixture \`${report.fixture.version}\` — ${report.fixture.documents} documents, ` +
			`${report.fixture.questions} questions (mode: ${report.parameters.mode}, ` +
			`endpoint: ${report.parameters.endpoint}, ` +
			`collection: \`${report.parameters.collection}\`).`,
	);
	lines.push("");
	if (report.fixture.provenance !== undefined) {
		const p = report.fixture.provenance;
		const parts = [
			p.dataset_id !== undefined ? `dataset \`${p.dataset_id}\`` : undefined,
			p.created_by !== undefined ? `annotated by ${p.created_by}` : undefined,
			p.annotation_guideline_version !== undefined
				? `guideline ${p.annotation_guideline_version}`
				: undefined,
			p.license !== undefined ? `license: ${p.license}` : undefined,
		].filter((part): part is string => part !== undefined);
		if (parts.length > 0) {
			lines.push(`Provenance: ${parts.join("; ")}.`);
			lines.push("");
		}
		if (p.contains_personal_data === true) {
			lines.push(
				"> **Personal-data goldset.** This fixture is marked " +
					"`contains_personal_data: true`, so this report carries question " +
					"identifiers only — no question or answer text was written.",
			);
			lines.push("");
		}
	}
	if (report.pending) {
		lines.push(
			"> **Pending baseline.** No search hits were observed, so every metric is 0. " +
				"Regenerate against a live Search instance that has the golden documents " +
				"indexed (see `scripts/eval/README.md`) to record the real Ist-Stand.",
		);
		lines.push("");
	}
	lines.push("## Retrieval metrics");
	lines.push("");
	const header = ["Metric", ...cutoffs.map((k) => `@${k}`)];
	lines.push(`| ${header.join(" | ")} |`);
	lines.push(`| ${header.map(() => "---").join(" | ")} |`);
	const pageRow = cutoffs.map((k) =>
		pct(report.metrics.page[String(k)]?.recallAtK ?? 0),
	);
	const figureRow =
		report.metrics.figure === null
			? cutoffs.map(() => "n/a")
			: cutoffs.map((k) => pct(report.metrics.figure?.[String(k)]?.recallAtK ?? 0));
	const mrrRow = cutoffs.map((k) =>
		(report.metrics.mrr[String(k)] ?? 0).toFixed(4),
	);
	const hitRow = cutoffs.map((k) =>
		pct(report.metrics.figure_hit_rate[String(k)]?.rate ?? 0),
	);
	const ndcgRow = cutoffs.map((k) =>
    (report.metrics.page[String(k)]?.ndcgAtK ?? 0).toFixed(4),
  );
	lines.push(`| Page Recall | ${pageRow.join(" | ")} |`);
	lines.push(`| Figure Recall | ${figureRow.join(" | ")} |`);
	lines.push(`| MRR | ${mrrRow.join(" | ")} |`);
	lines.push(`| nDCG | ${ndcgRow.join(" | ")} |`);
	lines.push(`| Figure-Hit-Rate | ${hitRow.join(" | ")} |`);
	lines.push("");
	const latency = report.latency;
  if (latency !== undefined) {
    lines.push("## Latency");
    lines.push("");
    lines.push("| Metric | Value |");
    lines.push("| --- | --- |");
    lines.push(`| p50 | ${latency.p50_ms.toFixed(1)} ms |`);
    lines.push(`| p95 | ${latency.p95_ms.toFixed(1)} ms |`);
    lines.push(`| samples | ${latency.samples} |`);
    lines.push("");
  }
	lines.push("## Abstention (unanswerable questions)");
	lines.push("");
	if (report.pending) {
		lines.push(
			"> **nicht gemessen.** No hits were observed, so abstention cannot be judged " +
				"(an empty result would otherwise look like perfect abstention).",
		);
		lines.push("");
	} else {
		lines.push(
			report.abstention_min_score === null
				? "Answered = at least one hit in the top k (no score gate)."
				: `Answered = a top-k hit with score ≥ ${report.abstention_min_score}.`,
		);
		lines.push("");
		lines.push(`| ${header.join(" | ")} |`);
		lines.push(`| ${header.map(() => "---").join(" | ")} |`);
		const ab = (pick: (m: ReturnType<typeof abstentionMetrics>) => number) =>
			cutoffs.map((k) => {
				const m = report.metrics.abstention[String(k)];
				return m === undefined || m.abstainQuestions === 0 ? "n/a" : pct(pick(m));
			});
		lines.push(`| Abstention precision | ${ab((m) => m.abstentionPrecision).join(" | ")} |`);
		lines.push(`| Abstention recall | ${ab((m) => m.abstentionRecall).join(" | ")} |`);
		lines.push(`| False-answer rate | ${ab((m) => m.falseAnswerRate).join(" | ")} |`);
		lines.push(
			`| False-abstention rate | ${cutoffs
				.map((k) => pct(report.metrics.abstention[String(k)]?.falseAbstentionRate ?? 0))
				.join(" | ")} |`,
		);
		lines.push("");
	}
	lines.push("## Extraction-quality metrics");
	lines.push("");
	const ex = report.extraction;
	if (ex.pending) {
		lines.push(
			"> **Pending extraction metrics.** No produced extraction output was supplied " +
				"(`--extractions`), so table-cell accuracy, label-coverage and BPMN node/edge " +
				"recall are 0. These require a live Extract run over the golden documents; feed " +
				"the captured output back offline to score them (see `scripts/eval/README.md`).",
		);
		lines.push("");
	}
	lines.push("| Metric | Value | Detail |");
	lines.push("| --- | --- | --- |");
	lines.push(
		`| Table-cell accuracy | ${pct(ex.tableCell.accuracy)} | ${ex.tableCell.matchedCells}/${ex.tableCell.expectedCells} cells, ${ex.tableCell.cases} tables |`,
	);
	lines.push(
		`| Label-coverage | ${pct(ex.label.coverage)} | ${ex.label.coveredLabels}/${ex.label.expectedLabels} labels, ${ex.label.cases} figures |`,
	);
	lines.push(
		`| BPMN node recall | ${pct(ex.bpmn.nodeRecall)} | ${ex.bpmn.recoveredNodes}/${ex.bpmn.expectedNodes} nodes, ${ex.bpmn.cases} diagrams |`,
	);
	lines.push(
		`| BPMN edge recall | ${pct(ex.bpmn.edgeRecall)} | ${ex.bpmn.recoveredEdges}/${ex.bpmn.expectedEdges} edges, ${ex.bpmn.cases} diagrams |`,
	);
	lines.push("");
	lines.push("## Coverage");
	lines.push("");
	lines.push("| Category | Count |");
	lines.push("| --- | --- |");
	for (const [kind, count] of Object.entries(report.coverage.by_kind).sort()) {
		lines.push(`| questions (${kind}) | ${count} |`);
	}
	lines.push(`| abstain questions | ${report.coverage.abstain_questions} |`);
	lines.push(`| page questions | ${report.coverage.page_questions} |`);
	lines.push(`| figure questions | ${report.coverage.figure_questions} |`);
	lines.push(`| table-cell questions | ${report.coverage.cell_questions} |`);
	lines.push(`| table annotations | ${report.coverage.table_annotations} |`);
	lines.push(`| label annotations | ${report.coverage.label_annotations} |`);
	lines.push(`| BPMN annotations | ${report.coverage.bpmn_annotations} |`);
	lines.push("");
	return `${lines.join("\n")}\n`;
}

// ─── Main ──────────────────────────────────────────────────────────────────────

// ─── Sharded runs (`--shard` / `--merge`) ──────────────────────────────────────

/**
 * What a `--shard i/n` run writes to `--shard-out`: the raw hits and the
 * client-side latency of each question in its slice, plus the configuration
 * the hits were produced under so `--merge` can refuse to mix configurations.
 */
export interface ShardCapture {
	format: "atf-retrieval-shard/v1";
	fixture_version: string;
	shard: Shard;
	config: ShardConfig;
	hits: Record<string, SearchHit[]>;
	latency_ms: Record<string, number>;
}

/** The request-shaping options a shard ran with; must match on merge. */
export interface ShardConfig {
	collection: string;
	endpoint: "v1" | "v2" | "retrieve";
	cutoffs: number[];
	search_mode: "dense" | "hybrid" | "fts" | null;
	rerank: boolean;
	hyde: boolean;
	budget_tokens: number | null;
	max_subqueries: number | null;
}

/** The {@link ShardConfig} of a run's arguments. PURE. */
export function shardConfig(args: Args): ShardConfig {
	return {
		collection: args.collection,
		endpoint: args.retrieve ? "retrieve" : args.v2 ? "v2" : "v1",
		cutoffs: args.cutoffs,
		search_mode: args.searchMode ?? null,
		rerank: args.rerank,
		hyde: args.hyde,
		budget_tokens: args.retrieve ? args.budgetTokens : null,
		max_subqueries: args.retrieve ? args.maxSubqueries : null,
	};
}

/**
 * Combine the shard captures of one sharded run into per-question hits and
 * latencies. Refuses anything that would make the merged metrics differ from
 * an unsharded run: a missing, duplicated or foreign shard, a question
 * answered twice or not at all, a different fixture version or a different
 * request configuration. PURE.
 */
export function mergeShardCaptures(
	captures: readonly ShardCapture[],
	expected: { fixtureVersion: string; questionIds: readonly string[]; config: ShardConfig },
): { hits: Record<string, SearchHit[]>; latencyMs: Record<string, number> } {
	if (captures.length === 0) throw new Error("--merge: no shard files");
	const total = captures[0]?.shard.total ?? 0;
	const seen = new Set<number>();
	const wantConfig = JSON.stringify(expected.config);
	const hits: Record<string, SearchHit[]> = {};
	const latencyMs: Record<string, number> = {};
	for (const capture of captures) {
		const name = `shard ${capture.shard.index}/${capture.shard.total}`;
		if (capture.format !== "atf-retrieval-shard/v1") {
			throw new Error(`--merge: ${name} has unknown format ${String(capture.format)}`);
		}
		if (capture.shard.total !== total) {
			throw new Error(`--merge: ${name} does not belong to a ${total}-way split`);
		}
		if (seen.has(capture.shard.index)) {
			throw new Error(`--merge: ${name} supplied twice`);
		}
		seen.add(capture.shard.index);
		if (capture.fixture_version !== expected.fixtureVersion) {
			throw new Error(
				`--merge: ${name} ran fixture ${capture.fixture_version}, expected ${expected.fixtureVersion}`,
			);
		}
		if (JSON.stringify(capture.config) !== wantConfig) {
			throw new Error(
				`--merge: ${name} ran with ${JSON.stringify(capture.config)}, expected ${wantConfig}`,
			);
		}
		for (const [id, questionHits] of Object.entries(capture.hits)) {
			if (id in hits) throw new Error(`--merge: question "${id}" answered twice`);
			const latency = capture.latency_ms[id];
			if (typeof latency !== "number") {
				throw new Error(`--merge: question "${id}" has no latency in ${name}`);
			}
			hits[id] = questionHits;
			latencyMs[id] = latency;
		}
	}
	if (seen.size !== total) {
		const missing = Array.from({ length: total }, (_, i) => i + 1).filter(
			(index) => !seen.has(index),
		);
		throw new Error(`--merge: missing shard(s) ${missing.map((i) => `${i}/${total}`).join(", ")}`);
	}
	const known = new Set(expected.questionIds);
	for (const id of Object.keys(hits)) {
		if (!known.has(id)) throw new Error(`--merge: unknown question "${id}"`);
	}
	const unanswered = expected.questionIds.filter((id) => !(id in hits));
	if (unanswered.length > 0) {
		throw new Error(
			`--merge: ${unanswered.length} question(s) missing from the shards, e.g. "${unanswered[0]}"`,
		);
	}
	return { hits, latencyMs };
}

async function readJson<T>(path: string, what: string): Promise<T> {
	const file = Bun.file(path);
	if (!(await file.exists())) throw new Error(`${what} not found: ${path}`);
	return (await file.json()) as T;
}

async function main(): Promise<void> {
	const args = parseArgs(Bun.argv.slice(2));
	const set = await loadGoldenSet(args.fixture);
	const docByRef = new Map(set.documents.map((d) => [d.id, d.reference]));
	const maxCutoff = Math.max(...args.cutoffs);

	let responsesByQuestion: Record<string, SearchHit[]> | undefined;
	let mergedLatencyMs: Record<string, number> | undefined;
	if (args.responses) {
		responsesByQuestion = await readJson<Record<string, SearchHit[]>>(
			args.responses,
			"Responses file",
		);
	} else if (args.merge) {
		const captures: ShardCapture[] = [];
		for (const path of args.merge) {
			captures.push(await readJson<ShardCapture>(path, "Shard file"));
		}
		const merged = mergeShardCaptures(captures, {
			fixtureVersion: set.version,
			questionIds: set.questions.map((q) => q.id),
			config: shardConfig(args),
		});
		responsesByQuestion = merged.hits;
		mergedLatencyMs = merged.latencyMs;
	}
	// Merged shards were measured live; only a `--responses` replay is offline.
	const mode: "live" | "offline" = args.responses ? "offline" : "live";

	let producedExtractions: Record<string, ProducedExtraction> | undefined;
	if (args.extractions) {
		const file = Bun.file(args.extractions);
		if (!(await file.exists()))
			throw new Error(`Extractions file not found: ${args.extractions}`);
		producedExtractions = (await file.json()) as Record<
			string,
			ProducedExtraction
		>;
	}

	const cases: EvalCase[] = [];
	const captured: Record<string, SearchHit[]> = {};
	const latenciesMs: number[] = [];
	const shardLatencyMs: Record<string, number> = {};
	const questions = args.shard ? shardSlice(set.questions, args.shard) : set.questions;
	for (const question of questions) {
		const reference = docByRef.get(question.document);
		if (reference === undefined) {
			// Unreachable after fixture validation; guarded to avoid a non-null assertion.
			throw new Error(`question "${question.id}" references unknown document`);
		}
		let hits: SearchHit[];
		if (responsesByQuestion) {
			hits = responsesByQuestion[question.id] ?? [];
			const latency = mergedLatencyMs?.[question.id];
			if (latency !== undefined) latenciesMs.push(latency);
		} else {
			const startedAt = performance.now();
			hits = await runSearch(
				args,
				question.question,
				maxCutoff,
				safeText(set, question.id, question.question),
			);
			const elapsed = performance.now() - startedAt;
			latenciesMs.push(elapsed);
			if (args.capture || args.shard) captured[question.id] = hits;
			if (args.shard) shardLatencyMs[question.id] = elapsed;
		}
		const expected = expectedRefs(question, reference, docByRef);
		cases.push({
			id: question.id,
			expectedPageRefs: expected.pages,
			expectedFigureRefs: expected.figures,
			hits: toRankedHits(hits),
			...(question.abstain === true ? { abstain: true } : {}),
		});
	}

	if (args.shard && args.shardOut) {
		// A shard writes raw material only: metrics over a partial golden set
		// would be misleading, so scoring and gating happen in `--merge`.
		const capture: ShardCapture = {
			format: "atf-retrieval-shard/v1",
			fixture_version: set.version,
			shard: args.shard,
			config: shardConfig(args),
			hits: captured,
			latency_ms: shardLatencyMs,
		};
		const outPath = resolve(ROOT, args.shardOut);
		await mkdir(dirname(outPath), { recursive: true });
		await Bun.write(outPath, `${JSON.stringify(capture)}\n`);
		const p50 = Math.round(percentile(latenciesMs, 0.5) * 10) / 10;
		console.log(
			`Shard ${args.shard.index}/${args.shard.total}: ${questions.length} questions, ` +
				`p50 ${p50} ms. Wrote ${outPath}`,
		);
		return;
	}

	if (args.capture && mode === "live") {
		await mkdir(dirname(resolve(ROOT, args.capture)), { recursive: true });
		await Bun.write(
			resolve(ROOT, args.capture),
			`${JSON.stringify(captured, null, 2)}\n`,
		);
	}

	const extractionCases = buildExtractionCases(set, producedExtractions);
	const report = buildReport(
    args,
    set,
    cases,
    extractionCases,
    mode,
    latenciesMs,
  );
	const outBase = resolve(ROOT, `${args.out}.${args.label}`);
	await mkdir(dirname(outBase), { recursive: true });
	await Bun.write(`${outBase}.json`, `${JSON.stringify(report, null, 2)}\n`);
	await Bun.write(`${outBase}.md`, renderMarkdown(report));

	console.log(renderMarkdown(report));
	console.log(`Wrote ${outBase}.json and ${outBase}.md`);

	let failed = false;
	if (args.minPageRecall !== undefined) {
		const value = report.metrics.page[String(maxCutoff)]?.recallAtK ?? 0;
		if (value < args.minPageRecall) {
			console.error(
				`Page Recall@${maxCutoff} ${pct(value)} < gate ${pct(args.minPageRecall)}`,
			);
			failed = true;
		}
	}
	if (args.minFigureRecall !== undefined && report.metrics.figure !== null) {
		const value = report.metrics.figure[String(maxCutoff)]?.recallAtK ?? 0;
		if (value < args.minFigureRecall) {
			console.error(
				`Figure Recall@${maxCutoff} ${pct(value)} < gate ${pct(args.minFigureRecall)}`,
			);
			failed = true;
		}
	}
	if (args.thresholds !== undefined) {
    const file = Bun.file(args.thresholds);
    if (!(await file.exists())) {
      throw new Error(`Thresholds file not found: ${args.thresholds}`);
    }
    const thresholds = (await file.json()) as Thresholds;
    const pageValue = report.metrics.page[String(maxCutoff)]?.recallAtK ?? 0;
    const figureValue =
      report.metrics.figure?.[String(maxCutoff)]?.recallAtK ?? 0;
    const mrrValue = report.metrics.mrr[String(maxCutoff)] ?? 0;
    const ndcgValue = report.metrics.page[String(maxCutoff)]?.ndcgAtK ?? 0;
    const p50 = report.latency?.p50_ms ?? 0;
    const p95 = report.latency?.p95_ms ?? 0;
    if (
      thresholds.page_recall !== undefined &&
      pageValue < thresholds.page_recall
    ) {
      console.error(
        `Page Recall@${maxCutoff} ${pct(pageValue)} < threshold ${pct(thresholds.page_recall)}`,
      );
      failed = true;
    }
    if (
      thresholds.figure_recall !== undefined &&
      report.metrics.figure !== null &&
      figureValue < thresholds.figure_recall
    ) {
      console.error(
        `Figure Recall@${maxCutoff} ${pct(figureValue)} < threshold ${pct(thresholds.figure_recall)}`,
      );
      failed = true;
    }
    if (thresholds.mrr !== undefined && mrrValue < thresholds.mrr) {
      console.error(
        `MRR@${maxCutoff} ${mrrValue.toFixed(4)} < threshold ${thresholds.mrr.toFixed(4)}`,
      );
      failed = true;
    }
    if (thresholds.ndcg !== undefined && ndcgValue < thresholds.ndcg) {
      console.error(
        `nDCG@${maxCutoff} ${ndcgValue.toFixed(4)} < threshold ${thresholds.ndcg.toFixed(4)}`,
      );
      failed = true;
    }
    if (
      thresholds.p50_latency_ms !== undefined &&
      (report.latency === undefined || p50 > thresholds.p50_latency_ms)
    ) {
      console.error(
        `p50 latency ${p50.toFixed(1)}ms > threshold ${thresholds.p50_latency_ms}ms`,
      );
      failed = true;
    }
    if (
      thresholds.p95_latency_ms !== undefined &&
      (report.latency === undefined || p95 > thresholds.p95_latency_ms)
    ) {
      console.error(
        `p95 latency ${p95.toFixed(1)}ms > threshold ${thresholds.p95_latency_ms}ms`,
      );
      failed = true;
    }
  }
	if (failed) process.exit(1);
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
