// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * handlers/search-v2.ts
 *
 * The `/v2/search` handler.
 *
 * This is a NEW endpoint that orchestrates the full v2 retrieval pipeline over
 * the SAME building blocks the v1 `/search` uses — it does NOT re-implement RRF,
 * rerank, diversify or expansion, and it does NOT change v1 behaviour
 * (Requirement 13.7). The v1 handler and its response are untouched.
 *
 * Pipeline:
 *   1. analyse the query — recognise identifiers; an explicit `identifier`
 *      filter is folded into the query text AND passed explicitly to the
 *      identifier list;
 *   2. candidates — `postgresClient.search(...)` with `identifierList: true`
 *      (dense + ts_de + identifier RRF, where the identifier list is the union
 *      of exact `vs_identifiers` hits and `ts_ident` lexical matches; hybrid
 *      only), honouring tenant/ACL/temporal + the v2 unit filters. The v1
 *      handlers never set the option, so their ranking is unchanged;
 * 3. rerank with context — `rerankResultsWithStatus`, inputs
 *      trimmed by the optional tokenizer (`fitRerankInputs`);
 * 4. diversify — `diversifyResults`, then `group_by`
 *      (`groupResultsV2`: none | document | section);
 * 5. small-to-big expansion — `attachExpansions`;
 *   6. attach assets + shape the v2 response — `shapeHitV2` (this task).
 *
 * Request shape: a JSON body (the `/v2/*` document routes are JSON; a JSON body
 * is cleanest here). `X-Collection` selects the collection exactly as `/search`.
 *
 *   {
 *     "query": "…",                       // required, non-empty
 *     "limit": 10,                         // optional, 1..100
 *     "granularity": "chunk",              // chunk|section|page|document
 *     "expand": "section",                 // none|neighbors|section|page
 *     "budget_chars": 4000,                // positive integer, clamped to 200000
 *     "include_assets": "thumbnails",      // none|refs|thumbnails
 *     "group_by": "section",               // none|document|section (default none)
 *     "identifier_search": true,           // identifier RRF list (default true)
 *     "rerank": true,                      // optional
 *     "hyde": true,                        // optional: embed a hypothetical answer (default false)
 *     "filters": {
 *       "pages": [37, 38] | { "start": 37, "end": 38 },
 *       "unit_type": "figure",             // chunk|table|figure|section|page|document
 *       "figure_kind": "ui_mask",
 *       "section_prefix": ["4 Antragseingang", "4.2 Anmeldung"],
 *       "identifier": "WE-01/A"
 *     }
 *   }
 */

import { resolveFigureKinds, unknownFigureKindMessage } from "../figure-kinds.js";
import type { RequestHandler } from "express";
import type { Logger } from "pino";
import { accessScopeForRequest } from "../access-scope.js";
import type { EmbeddingClient } from "../embedding-client.js";
import type { RerankerClient } from "../reranker-client.js";
import type { SparseEmbeddingClient } from "../sparse-embedding-client.js";
import type { QueryEmbeddingCache } from "../query-cache.js";
import type { HydeClient } from "../hyde-client.js";
import type { PostgresClient, SearchFilter } from "../postgres-client.js";
import { prepareFtsContent } from "../postgres-client.js";
import {
	FILTER_V2,
	UNIT_FILTER_V2,
	normalizeFilterV2,
	unitFilterV2HasPredicates,
	type Metadata,
	type UnitFilterV2,
} from "../metadata.js";
import type { GroupByMode } from "../rerank-context.js";
import {
  CandidateSearchError,
  EmbeddingFailedError,
  runRetrievalPipeline,
  type RetrievalPipelineResult,
} from "./retrieval-pipeline.js";
import {
	parseExpandMode,
	DEFAULT_EXPAND_BUDGET_CHARS,
	defaultBudgetCharsFor,
	MAX_EXPAND_BUDGET_CHARS,
	type ExpandMode,
} from "../expansion.js";
import type { TokenCounter } from "../token-counter.js";
import { readHeader } from "../header-utils.js";
import { requestCollection } from "./collection-access.js";
import { clampQuery, DEFAULT_MAX_QUERY_CHARS } from "../query-limits.js";
import { parseRfc3339DateTime } from "../rfc3339.js";
import { responseTrustLabelsWithScores } from "../content-trust.js";
import { getPrincipal } from "../request-principal.js";
import {
  shapeHitV2,
  type IncludeAssets,
  type Granularity,
  type SearchHitV2,
} from "../search-v2-response.js";

export interface SearchV2HandlerOptions {
  rerankerClient?: RerankerClient | null;
  candidateMultiplier?: number;
  hybridSearch?: boolean;
  sparseClient?: SparseEmbeddingClient | null;
  queryCache?: QueryEmbeddingCache | null;
  /**
   * Optional HyDE generator (hyde-client.ts). Only consulted when the request
   * body sets `hyde: true`; the dense/sparse embedding then runs on a
   * hypothetical answer document while the lexical branch and the reranker
   * keep the original query. Without it, `hyde: true` reports
   * `hyde_applied: false`.
   */
  hydeClient?: HydeClient | null;
  /**
   * Optional tokenizer (token-counter.ts). When present, the rerank inputs are
   * trimmed to RERANK_MAX_TOKENS measured tokens (Requirement 13.2) instead of
   * relying on the chars/4 heuristic alone.
   */
  tokenCounter?: TokenCounter | null;
  /**
   * MIN_RERANK_SCORE (Requirement 4.8): relevance threshold applied to the
   * final ranking; the response then carries an `abstention` signal.
   * null / undefined = disabled (no filtering, no field).
   */
  minRerankScore?: number | null;
  /**
   * SEARCH_MAX_QUERY_CHARS: an over-long query is cut at the last space
   * before this limit (query-limits.ts); the response then carries
   * `query_truncated: true`.
   */
  maxQueryChars?: number;
  /**
   * SEARCH_GROUP_MAX_CHUNKS_PER_DOCUMENT: best-scoring chunks kept per
   * document by the legacy `group_by_document` collapse (the v2 endpoint
   * itself groups through `group_by`, which is not capped).
   */
  groupMaxChunksPerDocument?: number;
  /**
   * INJECTION_SCORE_THRESHOLD (ADR 0073): a stored `injection_score` at or
   * above this value raises `injection_risk` to `suspected` like a query-time
   * regex match. null / undefined = disabled (regex-only, previous behavior).
   */
  injectionScoreThreshold?: number | null;
}

const GRANULARITIES: readonly Granularity[] = [
	"chunk",
	"section",
	"page",
	"document",
];
const INCLUDE_ASSETS: readonly IncludeAssets[] = ["none", "refs", "thumbnails"];
const UNIT_TYPES = ["chunk", "table", "figure", "section", "page", "document"];
const GROUP_BY: readonly GroupByMode[] = ["none", "document", "section"];

/** A validation failure carrying the HTTP 400 message. */
export class BadRequest extends Error {}

function requireString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new BadRequest(`${field} must be a non-empty string`);
	}
	return value;
}

function parseGranularity(value: unknown): Granularity | undefined {
	if (value === undefined || value === null) return undefined;
	if (
		typeof value !== "string" ||
		!GRANULARITIES.includes(value as Granularity)
	) {
		throw new BadRequest(
			"granularity must be one of: chunk, section, page, document",
		);
	}
	return value as Granularity;
}

function parseIncludeAssets(value: unknown): IncludeAssets {
	if (value === undefined || value === null) return "refs";
	if (
		typeof value !== "string" ||
		!INCLUDE_ASSETS.includes(value as IncludeAssets)
	) {
		throw new BadRequest(
			"include_assets must be one of: none, refs, thumbnails",
		);
	}
	return value as IncludeAssets;
}

function parseLimit(value: unknown): number {
	if (value === undefined || value === null) return 10;
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		throw new BadRequest("limit must be a positive integer");
	}
	return Math.min(value, 100);
}

/**
 * Parse `budget_chars`: a positive integer, CLAMPED to MAX_EXPAND_BUDGET_CHARS
 * (an over-ask is bounded, not rejected — the response's `expanded.budget_chars`
 * reports the effective value).
 */
export function parseBudget(value: unknown, defaultChars: number = DEFAULT_EXPAND_BUDGET_CHARS): number {
	if (value === undefined || value === null) return defaultChars;
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		throw new BadRequest("budget_chars must be a positive integer");
	}
	return Math.min(value, MAX_EXPAND_BUDGET_CHARS);
}

/** Parse `group_by` (Requirement 13.6): none (default) | document | section. */
export function parseGroupBy(value: unknown): GroupByMode {
	if (value === undefined || value === null) return "none";
	if (typeof value !== "string" || !GROUP_BY.includes(value as GroupByMode)) {
		throw new BadRequest("group_by must be one of: none, document, section");
	}
	return value as GroupByMode;
}

/**
 * Parse the `filters` object into a {@link UnitFilterV2} + the resolved
 * `identifier`. Throws {@link BadRequest} on an invalid value. `pages` accepts
 * either `[start, end]` / `[page]` or `{ start, end }`.
 */
export function parseFilters(raw: unknown): {
	unit: UnitFilterV2;
	identifier?: string;
} {
	if (raw === undefined || raw === null) return { unit: {} };
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new BadRequest("filters must be an object");
	}
	const f = raw as Record<string, unknown>;
	const unit: UnitFilterV2 = {};

	if (f.unit_type !== undefined && f.unit_type !== null) {
		if (typeof f.unit_type !== "string" || !UNIT_TYPES.includes(f.unit_type)) {
			throw new BadRequest(
				"filters.unit_type must be one of: chunk, table, figure, section, page, document",
			);
		}
		unit.unitType = f.unit_type;
	}

	if (f.figure_kind !== undefined && f.figure_kind !== null) {
		if (typeof f.figure_kind !== "string" || f.figure_kind.trim() === "") {
			throw new BadRequest("filters.figure_kind must be a non-empty string");
		}
		if (resolveFigureKinds(f.figure_kind) === null) {
			throw new BadRequest(`filters.figure_kind: ${unknownFigureKindMessage(f.figure_kind)}`);
		}
		unit.figureKind = f.figure_kind;
	}

	if (f.section_prefix !== undefined && f.section_prefix !== null) {
		const sp = f.section_prefix;
		if (
			!Array.isArray(sp) ||
			sp.length === 0 ||
			sp.some((s) => typeof s !== "string" || s === "")
		) {
			throw new BadRequest(
				"filters.section_prefix must be a non-empty array of strings",
			);
		}
		unit.sectionPrefix = sp as string[];
	}

	if (f.pages !== undefined && f.pages !== null) {
		const { start, end } = parsePages(f.pages);
		unit.pageStart = start;
		unit.pageEnd = end;
	}

	let identifier: string | undefined;
	if (f.identifier !== undefined && f.identifier !== null) {
		if (typeof f.identifier !== "string" || f.identifier.trim() === "") {
			throw new BadRequest("filters.identifier must be a non-empty string");
		}
		identifier = f.identifier.trim();
	}

	return { unit, identifier };
}

/** Parse a `pages` filter into an inclusive `{ start, end }` page range. */
function parsePages(value: unknown): { start: number; end: number } {
	const isPage = (n: unknown): n is number =>
		typeof n === "number" && Number.isInteger(n) && n >= 1;
	if (Array.isArray(value)) {
		if (value.length === 1 && isPage(value[0]))
			return { start: value[0], end: value[0] };
		if (
			value.length === 2 &&
			isPage(value[0]) &&
			isPage(value[1]) &&
			value[1] >= value[0]
		) {
			return { start: value[0], end: value[1] };
		}
		throw new BadRequest(
			"filters.pages must be [page] or [start, end] with 1 <= start <= end",
		);
	}
	if (typeof value === "object" && value !== null) {
		const o = value as Record<string, unknown>;
		if (
			isPage(o.start) &&
			isPage(o.end) &&
			(o.end as number) >= (o.start as number)
		) {
			return { start: o.start as number, end: o.end as number };
		}
	}
	throw new BadRequest(
		"filters.pages must be [page], [start, end], or { start, end } with 1 <= start <= end",
	);
}

/** Merge the middleware metadata + optional JSON `filter`/`filter_v2` + the v2 unit filter. */
function buildFilter(
	metadata: Metadata,
	body: Record<string, unknown>,
	unit: UnitFilterV2,
): SearchFilter | undefined {
	let filter: SearchFilter | undefined;
	const metaEntries = Object.entries(metadata).filter(
		([, v]) => v !== undefined && v !== null,
	);
	if (metaEntries.length > 0) filter = Object.fromEntries(metaEntries);

	if (body.filter !== undefined && body.filter !== null) {
		if (typeof body.filter !== "object" || Array.isArray(body.filter)) {
			throw new BadRequest("filter must be an object");
		}
		filter = { ...(filter ?? {}), ...(body.filter as SearchFilter) };
	}

	if (body.filter_v2 !== undefined && body.filter_v2 !== null) {
		const filterV2 = normalizeFilterV2(body.filter_v2);
		filter = { ...(filter ?? {}) };
		(filter as SearchFilter & { [FILTER_V2]?: typeof filterV2 })[FILTER_V2] =
			filterV2;
	}

	if (unitFilterV2HasPredicates(unit)) {
		filter = { ...(filter ?? {}) };
		(filter as SearchFilter & { [UNIT_FILTER_V2]?: UnitFilterV2 })[
			UNIT_FILTER_V2
		] = unit;
	}

	return filter;
}

export function createSearchV2Handler(
	embeddingClient: EmbeddingClient,
	postgresClient: PostgresClient,
	logger: Logger,
	options: SearchV2HandlerOptions = {},
): RequestHandler {
	const rerankerClient = options.rerankerClient ?? null;
	const candidateMultiplier = options.candidateMultiplier ?? 4;
	const hybridDefault = options.hybridSearch ?? true;
	const sparseClient = options.sparseClient ?? null;
	const queryCache = options.queryCache ?? null;
	const minRerankScore = options.minRerankScore ?? null;
	const maxQueryChars = options.maxQueryChars ?? DEFAULT_MAX_QUERY_CHARS;

	return async (req, res, next) => {
		const log: Logger = (req as { log?: Logger }).log ?? logger;
		const searchStartTime = Date.now();
		try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (typeof body !== "object" || Array.isArray(body)) {
        res.status(400).json({ error: "Request body must be a JSON object" });
        return;
      }

      let query: string;
      let queryTruncated = false;
      let limit: number;
      let granularity: Granularity | undefined;
      let expandMode: ExpandMode | null | undefined;
      let budgetChars: number;
      let includeAssets: IncludeAssets;
      let unitFilter: UnitFilterV2;
      let identifier: string | undefined;
      let groupBy: GroupByMode;
      try {
        // Query-cost bound (query-limits.ts): cut an over-long query at the
        // last space before the limit; the response reports query_truncated.
        const clampedQuery = clampQuery(
          requireString(body.query, "query"),
          maxQueryChars,
        );
        query = clampedQuery.query;
        queryTruncated = clampedQuery.truncated;
        limit = parseLimit(body.limit);
        granularity = parseGranularity(body.granularity);
        budgetChars = parseBudget(
          body.budget_chars,
          defaultBudgetCharsFor(
            parseExpandMode(
              typeof body.expand === "string" ? body.expand : undefined,
            ) ?? undefined,
          ),
        );
        includeAssets = parseIncludeAssets(body.include_assets);
        groupBy = parseGroupBy(body.group_by);
        if (
          body.identifier_search !== undefined &&
          typeof body.identifier_search !== "boolean"
        ) {
          throw new BadRequest("identifier_search must be a boolean");
        }
        if (body.hyde !== undefined && typeof body.hyde !== "boolean") {
          throw new BadRequest("hyde must be a boolean");
        }
        expandMode = parseExpandMode(
          typeof body.expand === "string" ? body.expand : undefined,
        );
        if (expandMode === null) {
          throw new BadRequest(
            "expand must be one of: none, neighbors, section, page, document",
          );
        }
        const parsed = parseFilters(body.filters);
        unitFilter = parsed.unit;
        identifier = parsed.identifier;
      } catch (err) {
        if (err instanceof BadRequest) {
          res.status(400).json({ error: err.message });
          return;
        }
        // normalizeFilterV2 throws MetadataValidationError → 400 too.
        res.status(400).json({ error: (err as Error).message });
        return;
      }

      // granularity restricts the returned unit level. When set, it is applied
      // as a unit_type filter (chunk|section|page|document are unit types); an
      // explicit filters.unit_type takes precedence if both are given.
      if (granularity && unitFilter.unitType === undefined) {
        unitFilter.unitType = granularity;
      }

      const collection = requestCollection(req, res);
      // Temporal scope, exactly as on /search: `X-Valid-At` (RFC 3339 with
      // offset) selects the version valid at that instant for the candidate
      // query and for the expansion.
      let validAt: string | undefined;
      try {
        validAt = parseRfc3339DateTime(readHeader(req, "x-valid-at"));
      } catch (error) {
        res
          .status(400)
          .json({ error: `X-Valid-At ${(error as Error).message}` });
        return;
      }
      const rerankRequested = body.rerank === true;
      // Optional HyDE (like v1's X-Hyde): the shared pipeline expands the
      // query only when requested AND a hydeClient is wired; the response
      // then reports the outcome as `hyde_applied`.
      const hydeRequested = body.hyde === true;
      // The identifier RRF list (Req 12.3) is ON for v2 by default; the v1
      // /search handler never enables it (Req 13.7). `identifier_search:
      // false` opts out. Only the hybrid path fuses it (dense-only has no
      // list fusion).
      const identifierList = body.identifier_search !== false;
      const hybridRequested =
        typeof body.hybrid === "boolean" ? body.hybrid : hybridDefault;

      const metadata: Metadata =
        (res.locals as { metadata?: Metadata }).metadata ?? {};
      let filter: SearchFilter | undefined;
      try {
        filter = buildFilter(metadata, body, unitFilter);
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
        return;
      }

      // 1. Query analysis: fold an explicit identifier into the query text (so
      //    the dense embedding and FTS see it) AND pass it explicitly to the
      //    identifier list, so it resolves even when it does not match a
      //    recognizer class (e.g. lower-case "we-01/a").
      const searchQuery = identifier ? `${query} ${identifier}` : query;
      // Pure-noise queries preprocess to "" — embed the raw query instead of
      // an empty string (an empty embedding input is invalid).
      const embedText = prepareFtsContent(searchQuery) || searchQuery;

      const scope = accessScopeForRequest(req);
      const { userId, userGroups } = getPrincipal(req);
      // Data minimisation (docs/operations-and-retrieval.md): raw query text
      // and the acting identity never go into operator logs — only shapes.
      log.info(
        {
          queryLength: query.length,
          limit,
          collection,
          hybrid: hybridRequested,
          granularity,
          expand: expandMode,
          includeAssets,
          groupBy,
          identifierList,
          authenticatedUser: userId !== undefined,
          userGroupCount: userGroups?.length ?? 0,
        },
        "Incoming v2 search query",
      );

      // Over-fetch when reranking / diversifying so the final window can be
      // filled after collapse (same heuristic as v1).
      const rerankActive = rerankRequested && rerankerClient !== null;

      // 2-6. Candidates → rerank → diversify/group → MIN_RERANK_SCORE → slice
      //      → expansion → figure lookup — the shared retrieval core (see
      //      retrieval-pipeline.ts). The v2-specific stage configuration:
      //      token-fitted rerank (only for >1 candidate), the threshold AFTER
      //      the limit slice, and the figure lookup unless assets are "none".
      let pipeline: RetrievalPipelineResult;
      try {
        pipeline = await runRetrievalPipeline(
          {
            embeddingClient,
            postgresClient,
            queryCache,
            sparseClient,
            rerankerClient,
            hydeClient: options.hydeClient ?? null,
          },
          log,
          {
            query: searchQuery,
            embedText,
            rerankQuery: query,
            hyde: hydeRequested,
            collection,
            scope,
            filter,
            limit,
            fetchLimit: Math.min(limit * Math.max(1, candidateMultiplier), 500),
            hybrid: hybridRequested,
            includeAllVersions: false,
            ...(validAt !== undefined ? { validAt } : {}),
            offset: 0,
            candidateMultiplier,
            ftsOnly: false,
            searchOptions: {
              identifierList,
              documentVersions: true,
              ...(identifier ? { identifiers: [identifier] } : {}),
            },
            logSparseFailure: true,
            rerank: {
              active: rerankActive,
              tokenCounter: options.tokenCounter ?? null,
              minResults: 2,
            },
            documentGroups: groupBy === "document" || expandMode === "document",
            legacyGroupByDocument: false,
            groupMaxChunksPerDocument: options.groupMaxChunksPerDocument,
            diversify: groupBy === "none" ? "default" : "uncapped",
            groupBy,
            minScore: {
              threshold:
                minRerankScore !== null
                  ? { value: minRerankScore, kind: "rerank" }
                  : null,
              position: "after-slice",
            },
            expand:
              expandMode !== undefined
                ? {
                    mode: expandMode,
                    budgetChars,
                    ...(validAt !== undefined ? { validAt } : {}),
                  }
                : undefined,
            resolveFigures: includeAssets !== "none",
          },
        );
      } catch (err) {
        if (err instanceof EmbeddingFailedError) {
          log.warn({ err }, "v2 embedding failed");
          res.status(502).json({ error: `Embedding failed: ${err.message}` });
          return;
        }
        if (err instanceof CandidateSearchError) {
          const status =
            err.code === "INVALID_COLLECTION_NAME"
              ? 400
              : err.code === "COLLECTION_NOT_FOUND"
                ? 404
                : 502;
          log.warn({ error: err.message }, "v2 search failed");
          res.status(status).json({ error: err.message });
          return;
        }
        throw err;
      }

      const hits: SearchHitV2[] = pipeline.results.map((r) =>
        shapeHitV2(r, {
          collection,
          includeAssets,
          figureInfo: pipeline.figureInfo,
        }),
      );

      if (scope.tenantId) {
        postgresClient.recordSearchStat({
          tenantId: scope.tenantId,
          collection,
          query,
          durationMs: Date.now() - searchStartTime,
          resultsCount: hits.length,
          hybridSearch: hybridRequested,
          reranked: rerankActive,
        });
      }

      // Retrieved text is untrusted data; injection_risk is a heuristic hint.
      // ADR 0073: the stored ingest-time score ORs with the query-time regex.
      const trust = responseTrustLabelsWithScores(
        hits.map((h) => h.content),
        hits.map((h) => h.injection_score),
        options.injectionScoreThreshold,
      );
      const trustFields = {
        content_trust: trust.content_trust,
        injection_risk: trust.injection_risk,
      };
      // HyDE diagnostic: present only when the request asked for it, so an
      // unflagged response stays byte-for-byte the previous shape.
      const hydeFields = hydeRequested
        ? { hyde_applied: pipeline.hyde.applied }
        : {};
      // Present only when RERANK_TIME_BUDGET_MS cut the rerank short, so every
      // other response keeps its previous shape.
      const rerankStateFields =
        pipeline.rerank?.fallbackReason === "budget-exceeded"
          ? { rerank_state: "skipped_budget" as const }
          : {};
      res.status(200).json(
        pipeline.minScore.abstention
          ? {
              results: hits,
              score_scale: pipeline.scoreKind,
              ...trustFields,
              ...(queryTruncated ? { query_truncated: true } : {}),
              ...hydeFields,
              ...rerankStateFields,
              abstention: pipeline.minScore.abstention,
            }
          : {
              results: hits,
              score_scale: pipeline.scoreKind,
              ...trustFields,
              ...(queryTruncated ? { query_truncated: true } : {}),
              ...hydeFields,
              ...rerankStateFields,
            },
      );
    } catch (err) {
			next(err);
		}
	};
}
