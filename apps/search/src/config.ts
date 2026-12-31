// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import {
  materializeSecrets,
  parseAllowedSpiffeIds,
  resolveOperationalProfile,
  type OperationalProfile,
  type ServerTlsConfig,
  trimTrailingSlashes,
  type TenantTokenConfig,
} from "@atf/security-kit";
import { FTS_CONFIG_NAME_RE, isAllowedFtsLanguage } from "./collection-ddl.js";

/**
 * config.ts
 *
 * Application configuration: type definition and environment variable parsing.
 *
 * All environment variables are parsed here with explicit defaults, range
 * checks, and co-constraint validation (e.g. CHUNK_SIZE + CHUNK_OVERLAP must
 * both be set or both absent).  The server fails fast on startup with a
 * descriptive error message when the configuration is invalid.
 */

export interface UiBffConfig {
  /** Server-selected tenant for every verified browser session. */
  tenantId: string;
  /** Server-selected operation scopes; OIDC scopes are never promoted. */
  scopes: string[];
  /** Optional allowlist applied to groups from the verified ID token. */
  allowedGroups: string[];
  /** Exact group required in addition to admin scopes for UI administration. */
  operatorGroup: string | null;
}

export interface Config {
  postgresUrl: string; // POSTGRES_URL (required)
  /**
   * Connection of a separate operator role for schema DDL, migrations and
   * cross-tenant maintenance (ADR 0061, operator-role separation). When set,
   * the row level security policies admit only this role beyond the tenant
   * predicate, so the application role of POSTGRES_URL can no longer widen
   * its access by setting the operator GUC. `null` keeps the legacy mode.
   */
  postgresOperatorUrl: string | null; // POSTGRES_OPERATOR_URL (optional)
  /**
   * Apply schema migrations during boot. Unset means: true outside
   * production, false when NODE_ENV=production — a
   * production rollout runs the standalone `bun run migrate` command as a
   * one-shot Job instead of doing DDL on the boot path of every replica.
   */
  migrateOnStart: boolean; // MIGRATE_ON_START (default: true, false when NODE_ENV=production)
  defaultCollection: string; // DEFAULT_COLLECTION (default: "documents")
  embedUrl: string; // EMBED_URL (required)
  embedModel: string; // EMBED_MODEL (required)
  /** Immutable deployment/model revision used to detect unsafe in-place embedding drift. */
  embedModelRevision: string; // EMBED_MODEL_REVISION (default: EMBED_MODEL)
  /**
   * JSON field name used to pass texts in embedding requests.
   * TEI expects "inputs"; OpenAI-compatible servers expect "input".
   * Default: "inputs".
   */
  embedInputField: string; // EMBED_INPUT_FIELD (default: "inputs")
  /**
   * Optional Bearer token for the embedding server (sent as
   * `Authorization: Bearer <key>`). Required for OpenAI-compatible servers such
   * as an LLM gateway that reject unauthenticated calls. Ignored on Bedrock.
   */
  embedApiKey: string | null; // EMBED_API_KEY (optional)
  /** Optional secondary embedder, enabled only when its model is configured. */
  embedFallbackUrl: string | null; // EMBED_FALLBACK_URL
  embedFallbackModel: string | null; // EMBED_FALLBACK_MODEL (enables fallback; must equal EMBED_MODEL unless EMBED_FALLBACK_SAME_SPACE=true)
  /**
   * Explicit operator assertion that a fallback model named differently from
   * `EMBED_MODEL` still serves the SAME underlying model (same vector space),
   * e.g. `bge-m3-8k:latest` on Ollama vs `BAAI/bge-m3` on TEI. Without this,
   * a differing `EMBED_FALLBACK_MODEL` is a startup error: equal dimension is
   * not equal vector space, and mixing spaces silently destroys relevance.
   */
  embedFallbackSameSpace: boolean; // EMBED_FALLBACK_SAME_SPACE (default: false)
  embedFallbackInputField: string; // EMBED_FALLBACK_INPUT_FIELD (default: "input")
  /**
   * Bearer token for the fallback embedding server. Independent of
   * `EMBED_API_KEY` (the fallback is often a different server with its own
   * token). Ignored on Bedrock.
   */
  embedFallbackApiKey: string | null; // EMBED_FALLBACK_API_KEY (optional)
  /** Required vector dimension for both embedding paths when configured. */
  embedExpectedDimension: number | null; // EMBED_EXPECTED_DIMENSION (optional positive int)
  apiToken: string | null; // API_TOKEN (optional)
  /**
   * Optional rotation token: while both `API_TOKEN` and `API_TOKEN_NEXT` are
   * set, either one authenticates (Requirement 11.8). Runbook: deploy the new
   * token as `API_TOKEN_NEXT`, roll all clients over, then promote it to
   * `API_TOKEN` and unset `API_TOKEN_NEXT`.
   */
  apiTokenNext: string | null; // API_TOKEN_NEXT (optional, rotation)
  /**
   * Optional TLS material for the HTTP listener. `null` keeps plain HTTP;
   * when set, `clientCaFile` additionally enables mTLS client verification.
   */
  tls: ServerTlsConfig | null; // TLS_CERT_FILE + TLS_KEY_FILE (+ TLS_CLIENT_CA_FILE)
  /**
   * SPIFFE URI-SAN allowlist on top of mTLS (ADR 0070 (d)); `null` keeps
   * chain-trust-only behaviour. Requires `tls` with a `clientCaFile`.
   */
  tlsAllowedSpiffeIds: string[] | null; // TLS_ALLOWED_SPIFFE_IDS
  port: number; // PORT (default: 3000)
  logLevel: string; // LOG_LEVEL (default: "info")
  /**
   * Shared OTel span export (Req 11.6): when enabled, every request gets a
   * server span exported through `@atf/observability` (OTLP/HTTP JSON) — the
   * same tracer implementation the runtime uses.
   */
  tracingEnabled: boolean; // TRACING_ENABLED (default: false)
  otelExporterOtlpEndpoint: string | null; // OTEL_EXPORTER_OTLP_ENDPOINT (optional)
  otelServiceName: string; // OTEL_SERVICE_NAME (default: "atf-search")
  defaultChunkSize: number | null; // CHUNK_SIZE (optional)
  defaultChunkOverlap: number | null; // CHUNK_OVERLAP (optional)

  // Reranking
  rerankUrl: string; // RERANK_URL (default: EMBED_URL)
  rerankModel: string | null; // RERANK_MODEL (required to enable)
  /** Documents per reranker request. Longer lists are split into batches. */
  rerankBatchSize: number; // RERANK_BATCH_SIZE (default: 16)
  /** Batch requests of one rerank call that run at once (1 = sequential). */
  rerankBatchConcurrency: number; // RERANK_BATCH_CONCURRENCY (default: 2, 1-8)
  /** Rerank upstream calls in flight across the whole process (0 = unlimited). */
  rerankGlobalConcurrency: number; // RERANK_GLOBAL_CONCURRENCY (default: 0)
  rerankInputSeparator: string; // RERANK_SEPARATOR (default: "\n")
  rerankCandidateMultiplier: number; // RERANK_CANDIDATE_MULTIPLIER (default: 4)
  /**
   * Optional relevance threshold (Requirement 4.8) on the reranker scale
   * (sigmoid in [0, 1]). When set and reranking was applied, final results are
   * filtered to `score >= MIN_RERANK_SCORE` and the response carries an
   * `abstention` signal (`abstain: true` when every candidate fell below).
   * Without reranking (not requested, or the reranker fell back) the scores
   * are cosine/RRF/FTS values on other scales, so the filter is skipped and
   * the signal says `skipped: "scale_mismatch"`. Empty / unset = disabled.
   */
  minRerankScore: number | null; // MIN_RERANK_SCORE (default: empty = off)
  rerankEndpoint: "embeddings" | "rerank"; // RERANK_ENDPOINT (default: "rerank")
  /**
   * How raw reranker scores map to the public score scale (Bedrock and native
   * rerank `relevance_score`). `auto` keeps values already in [0, 1] and
   * applies a sigmoid to anything outside; `sigmoid` always squashes (legacy);
   * `none` passes the raw value through.
   */
  rerankScoreTransform: "auto" | "sigmoid" | "none"; // RERANK_SCORE_TRANSFORM (default: auto)
  /**
   * JSON field name used to pass documents in native rerank requests.
   * TEI expects "texts"; OpenAI-compatible servers expect "documents".
   * Default: "texts".
   */
  rerankDocumentsField: string; // RERANK_DOCUMENTS_FIELD (default: "texts")
  /**
   * Optional Bearer token for the reranker server (sent as
   * `Authorization: Bearer <key>` on the native rerank endpoint and the
   * embeddings probe/bi-encoder/rank-pooling paths). Required for
   * OpenAI-compatible servers such as an LLM gateway.
   */
  rerankApiKey: string | null; // RERANK_API_KEY (optional)
  /** Optional secondary reranker, enabled only when its model is configured. */
  rerankFallbackUrl: string | null; // RERANK_FALLBACK_URL
  rerankFallbackModel: string | null; // RERANK_FALLBACK_MODEL (enables fallback)
  rerankFallbackInputSeparator: string; // RERANK_FALLBACK_SEPARATOR (default: "\n")
  rerankFallbackEndpoint: "embeddings" | "rerank"; // RERANK_FALLBACK_ENDPOINT
  /**
   * Optional fast first rerank stage (T8.1). Enabled only when its model is
   * configured: it scores the first `rerankCascadeTopN` candidates, the best
   * `rerankCascadeTopM` go on to the main reranker. Null = no cascade.
   */
  rerankCascadeUrl: string | null; // RERANK_CASCADE_URL (default: RERANK_URL)
  rerankCascadeModel: string | null; // RERANK_CASCADE_MODEL (enables the cascade)
  rerankCascadeTopN: number; // RERANK_CASCADE_TOP_N (default: 100)
  rerankCascadeTopM: number; // RERANK_CASCADE_TOP_M (default: 20)
  visualEmbedUrl: string | null; // VISUAL_EMBED_URL (enables experimental visual retrieval, ADR 0050)
  visualEmbedDim: number; // VISUAL_EMBED_DIM (default: 128)
  visualEmbedToken: string | null; // VISUAL_EMBED_TOKEN
  visualCandidates: number; // VISUAL_CANDIDATES (default: 50)
  /**
   * Time budget for the whole rerank call in ms. When it is exceeded the fused
   * order stands and the response carries `rerank_state: "skipped_budget"`.
   * Null = no budget (the previous behaviour).
   */
  rerankTimeBudgetMs: number | null; // RERANK_TIME_BUDGET_MS (default: unset)
  rerankFallbackDocumentsField: string; // RERANK_FALLBACK_DOCUMENTS_FIELD
  /** Bearer token for the fallback reranker server. Independent of `RERANK_API_KEY`. */
  rerankFallbackApiKey: string | null; // RERANK_FALLBACK_API_KEY (optional)

  hybridSearch: boolean; // HYBRID_SEARCH (default: true)
  bodyLimit: string; // BODY_LIMIT (default: "10mb")
  /**
   * Upper bound for the query text of /v1/search, /v2/search and the MCP
   * search tools. Longer queries are cut at the last space before the limit;
   * the response reports query_truncated.
   */
  maxQueryChars: number; // SEARCH_MAX_QUERY_CHARS (default: 400)
  /**
   * SEARCH_GROUP_MAX_CHUNKS_PER_DOCUMENT: best-scoring chunks kept per
   * document when `group_by_document` merges hits; a cut document reports
   * `truncated` and `omitted_chunks`.
   */
  groupMaxChunksPerDocument: number; // SEARCH_GROUP_MAX_CHUNKS_PER_DOCUMENT (default: 8)
  /**
   * SEARCH_MCP_PRETTY_JSON: indent the JSON the MCP `search` tool returns.
   * Compact by default; the indentation only costs tokens.
   */
  mcpPrettyJson: boolean; // SEARCH_MCP_PRETTY_JSON (default: false)
  /**
   * SEARCH_EVIDENCE_SIGNING_KEY: Ed25519 key (PEM PKCS#8 or base64 32-byte
   * seed) that signs verified evidence packs; its public key is published at
   * `/.well-known/atf-search-evidence-jwks.json`. Null = packs are unsigned.
   */
  evidenceSigningKey: string | null; // SEARCH_EVIDENCE_SIGNING_KEY (default: unset)
  rateLimit: number; // RATE_LIMIT req/min/IP (default: 120, 0=disabled)
  /** Shared Redis URL for the rate limiter; without it the budget is per replica. */
  rateLimitRedisUrl: string | null; // RATE_LIMIT_REDIS_URL
  /** Declared replica count — the prod gate flags per-replica state when > 1. */
  replicas: number; // REPLICAS (default: 1)

  /**
   * Trust X-Forwarded-For for rate limiting.
   * Enable only when running behind a known reverse proxy (nginx, ALB…).
   * Default: false (uses TCP address, immune to header spoofing).
   */
  trustProxy: boolean; // TRUST_PROXY (default: false)

  /** HNSW ef_search at query time (recall vs latency). Default: 100. */
  hnswEfSearch: number; // HNSW_EF_SEARCH (default: 100)
  /**
   * pgvector HNSW iterative-scan mode for dense/binary searches (Req 4.1).
   * `relaxed_order` (default) keeps recall under selective filters without
   * re-sorting; `strict_order` re-scans for exact ordering; `off` disables.
   * Automatically forced to `off` when pgvector < 0.8 (Req 4.2).
   */
  hnswIterativeScan: "relaxed_order" | "strict_order" | "off"; // HNSW_ITERATIVE_SCAN (default: relaxed_order)
  /** Cap on tuples visited per iterative-scan round. Default: 20000. */
  hnswMaxScanTuples: number; // HNSW_MAX_SCAN_TUPLES (default: 20000)
  /** HNSW ef_construction for new indexes. Default: 128. */
  hnswEfConstruction: number; // HNSW_EF_CONSTRUCTION (default: 128)
  /** HNSW m (max connections) for new indexes. Default: 16. */
  hnswM: number; // HNSW_M (default: 16)

  /** Use halfvec (16-bit float) for new collections. Default: false. */
  halfPrecision: boolean; // VECTOR_HALF_PRECISION (default: false)

  /**
   * Contextual chunk enrichment: characters of document beginning prepended
   * to each non-first chunk's embedding input (stored content unchanged).
   */
  contextPrefixSize: number | null; // CHUNK_CONTEXT_PREFIX_SIZE (default: null)

  /**
   * Server-wide default FTS language for new collections.
   * Can be overridden per collection via X-FTS-Language header at ingest time.
   * Default: "german" (Snowball stemming: "Verträge" matches "Vertrag").
   * Existing collections keep the language they were created with; switch one
   * with the FTS-language migration. Identifier matching is unaffected: it
   * uses its own `simple` index.
   */
  defaultFtsLanguage: string; // FTS_LANGUAGE (default: "german")

  /**
   * Operator-installed text search configurations (FTS_EXTRA_LANGUAGES,
   * comma-separated), e.g. a Hunspell `german_compound` for compound
   * splitting. Startup verifies each exists in `pg_ts_config`.
   */
  ftsExtraLanguages: string[];

  /**
   * Abort embedding/reranking HTTP calls after this many milliseconds.
   * Set 0 to disable the timeout entirely (useful for local dev with slow models).
   * Default: 30 000.
   */
  fetchTimeoutMs: number; // FETCH_TIMEOUT_MS (default: 30000, 0 = disabled)

  /**
   * Automatically delete stats rows older than this many days.
   * Set 0 to disable. Default: 90.
   */
  statsRetentionDays: number; // STATS_RETENTION_DAYS (default: 90)

  /**
   * Store the raw query text in `vs_search_stats.query` in addition to the
   * hash. Off by default: raw search terms may carry personal or confidential
   * data, so only the hash lands in the database (Requirement 2.6).
   * Default: false.
   */
  statsStoreRawQuery: boolean; // STATS_STORE_RAW_QUERY (default: false)

  /**
   * Pepper for the HMAC-SHA-256 query hash in `vs_search_stats.query_hash`.
   * Without a pepper the plain SHA-256 is used, which is dictionary-attackable
   * for common queries; set this in production. null = no pepper.
   */
  statsQueryPepper: string | null; // STATS_QUERY_PEPPER (optional)

  /**
   * Metadata field whose value identifies the data subject in a document
   * (`metadata->>ERASURE_SUBJECT_METADATA_FIELD`), matched against the
   * identifiers of a subject-scoped `POST /v1/erasure` request in addition to
   * the `allowed_users` ACL column (Requirement 2.5).
   */
  erasureSubjectMetadataField: string; // ERASURE_SUBJECT_METADATA_FIELD (default: subject)

  // ── HyDE (Hypothetical Document Embeddings) ─────────────────────────────
  /** URL of the chat-completions server for HyDE expansion. Default: EMBED_URL. */
  hydeUrl: string; // HYDE_URL (default: EMBED_URL)
  /** Model to use for HyDE generation. Required to enable HyDE. */
  hydeModel: string | null; // HYDE_MODEL (optional)
  /** Max tokens for the hypothetical document. Default: 256. */
  hydeMaxTokens: number; // HYDE_MAX_TOKENS (default: 256)
  /** Enable model thinking/reasoning for OpenAI-compatible HyDE calls. Default: false. */
  hydeEnableThinking: boolean; // HYDE_ENABLE_THINKING (default: false)
  /**
   * Bearer token sent as `Authorization: Bearer <token>` on HyDE HTTP calls.
   * Needed when HYDE_URL points at an OpenAI-compatible server that requires
   * authentication (e.g. an agent orchestrator). Ignored for Bedrock. null = no header.
   */
  hydeToken: string | null; // HYDE_TOKEN (optional)
  /**
   * Seconds a generated HyDE document is reused for an identical query.
   * 0 disables the cache. Process-local; bounded to 256 entries.
   */
  hydeCacheTtlSeconds: number; // HYDE_CACHE_TTL_SECONDS (default: 600)
  /**
   * Longest time a search waits for its HyDE expansion in ms; past it the
   * query text itself is embedded. Null = no budget.
   */
  hydeTimeBudgetMs: number | null; // HYDE_TIME_BUDGET_MS (default: unset)

  // ── Model-based question decomposition (retrieve_for_answer) ────────────
  /**
   * Full chat-completions URL for `retrieve_for_answer` decomposition.
   * Empty (default) disables the feature and the rule-based split applies.
   */
  retrieveDecomposeUrl: string | null; // RETRIEVE_DECOMPOSE_URL (optional)
  /** Model for the decomposition call. Required when the URL is set. */
  retrieveDecomposeModel: string | null; // RETRIEVE_DECOMPOSE_MODEL (optional)
  /**
   * Bearer token sent as `Authorization: Bearer <token>` on decomposition
   * HTTP calls. null = no header.
   */
  retrieveDecomposeToken: string | null; // RETRIEVE_DECOMPOSE_TOKEN (optional)
  /**
   * Per-call timeout for the decomposition model in ms.
   * 0 disables the timeout.
   */
  retrieveDecomposeTimeoutMs: number; // RETRIEVE_DECOMPOSE_TIMEOUT_MS (default: 4000, 0 = disabled)
  /** Completion cap for the decomposition call in tokens. */
  retrieveDecomposeMaxTokens: number; // RETRIEVE_DECOMPOSE_MAX_TOKENS (default: 200)

  // ── Document summarization (ingest-time context prefix) ──────────────────
  /** URL of the chat-completions server for summarization. Default: EMBED_URL. */
  summaryUrl: string; // SUMMARY_URL (default: EMBED_URL)
  /** Model for summarization. Required to enable X-Summarize. */
  summaryModel: string | null; // SUMMARY_MODEL (optional)
  /** Max tokens for the generated summary. Default: 256. */
  summaryMaxTokens: number; // SUMMARY_MAX_TOKENS (default: 256)
  /** Enable model thinking/reasoning for OpenAI-compatible summary calls. Default: false. */
  summaryEnableThinking: boolean; // SUMMARY_ENABLE_THINKING (default: false)
  /**
   * Bearer token sent as `Authorization: Bearer <token>` on summary HTTP calls.
   * Needed when SUMMARY_URL points at an OpenAI-compatible server that requires
   * authentication (e.g. an agent orchestrator). Ignored for Bedrock. null = no header.
   */
  summaryToken: string | null; // SUMMARY_TOKEN (optional)
  /** Timeout for summary requests in ms. 0 = disabled. Default: 120 000. */
  summaryTimeoutMs: number; // SUMMARY_TIMEOUT_MS (default: 120000, 0 = disabled)
  /** Max parallel requests to the summary server. Default: 4. */
  summaryMaxConcurrency: number; // SUMMARY_MAX_CONCURRENCY (default: 4)

  // ── Ingest-time injection classifier (ADR 0073) ──────────────────────────
  /**
   * Base URL of an OpenAI-compatible chat-completions server used to score
   * every ingested chunk for prompt-injection content. Empty = classifier off
   * (the default): ingest never calls an LLM and `injection_score` stays NULL.
   */
  injectionClassifierUrl: string | null; // INJECTION_CLASSIFIER_URL (default: empty = off)
  /** Model name sent to the classifier endpoint. Empty = off. */
  injectionClassifierModel: string; // INJECTION_CLASSIFIER_MODEL (default: "")
  /** Optional Bearer token for the classifier endpoint. null = no header. */
  injectionClassifierApiKey: string | null; // INJECTION_CLASSIFIER_API_KEY (default: empty)
  /** Per-call classifier timeout in ms. 0 = disabled. Default: 5 000. */
  injectionClassifierTimeoutMs: number; // INJECTION_CLASSIFIER_TIMEOUT_MS (default: 5000, 0 = disabled)
  /** Classifier calls in flight inside one worker tick. Default: 2. */
  injectionClassifierConcurrency: number; // INJECTION_CLASSIFIER_CONCURRENCY (default: 2)
  /**
   * Stored `injection_score` at or above which a chunk counts as suspected in
   * the query-time `injection_risk` hint (OR-ed with the regex catalogue).
   * Default: 0.5.
   */
  injectionScoreThreshold: number; // INJECTION_SCORE_THRESHOLD (default: 0.5)

  // ── SPLADE sparse vectors ────────────────────────────────────────────────
  /** URL of the SPLADE embedding server. Default: EMBED_URL. */
  sparseUrl: string; // SPARSE_URL (default: EMBED_URL)
  /** SPLADE model name. Required to enable sparse search. */
  sparseModel: string | null; // SPARSE_MODEL (optional)
  /**
   * Optional Bearer token for the SPLADE server (sent as
   * `Authorization: Bearer <key>`). Required for OpenAI-compatible servers such
   * as an LLM gateway. Ignored on Bedrock.
   */
  sparseApiKey: string | null; // SPARSE_API_KEY (optional)
  /** Vocabulary size of the SPLADE model. Default: 30522. */
  sparseVocabSize: number; // SPARSE_VOCAB_SIZE (default: 30522)

  // ── Token counting (TEI /tokenize, bge-m3) ───────────────────────────────
  /**
   * URL of the TEI `/tokenize` endpoint used to measure chunk token counts
   * (Requirement 11.2). Defaults to a URL derived from EMBED_URL by reusing its
   * origin and replacing the path with `/tokenize`. When EMBED_URL is a
   * `bedrock…` pseudo-URL there is no TEI tokenizer, so this stays null and the
   * counter uses the character heuristic.
   */
  tokenizeUrl: string | null; // TOKENIZE_URL (default: derived from EMBED_URL)
  /**
   * Optional Bearer token for the `/tokenize` endpoint (sent as
   * `Authorization: Bearer <key>`). Needed when the tokenizer sits behind an
   * authenticating proxy such as an LLM gateway.
   */
  tokenizeApiKey: string | null; // TOKENIZE_API_KEY (optional)
  /**
   * Enable TEI `/tokenize` token counting. Off automatically for Bedrock (no
   * `/tokenize`). When disabled the token counter uses the character heuristic
   * directly without any HTTP call. Default: true (unless the backend is Bedrock).
   */
  tokenizeEnabled: boolean; // TOKENIZE_ENABLED (default: true, false for bedrock)
  /** Abort tokenize calls after this many ms. 0 disables the timeout. Default: 5 000. */
  tokenizeTimeoutMs: number; // TOKENIZE_TIMEOUT_MS (default: 5000, 0 = disabled)
  /** Bounded LRU cache size for token counts. 0 disables caching. Default: 2 048. */
  tokenizeCacheSize: number; // TOKENIZE_CACHE_SIZE (default: 2048, 0 = disabled)

  /**
   * Late chunking alpha (0–1). When set, blend each chunk's embedding with
   * the full-document embedding: final = alpha * chunk + (1-alpha) * doc.
   * null = disabled (use pure chunk embedding).
   */
  lateChunkingAlpha: number | null; // LATE_CHUNKING_ALPHA (default: null)

  /** RRF k parameter for hybrid search. Default: 60. */
  rrfK: number; // RRF_K (default: 60)

  /**
   * Per-list weights applied to the reciprocal-rank contributions in hybrid
   * (RRF) search. The dense and full-text lists
   * always participate; the identifier list is added only when the query
   * carries a recognised identifier. Each weight scales its list's
   * `1/(rrfK + rank)` term, so the defaults of 1.0 reproduce the previous,
   * unweighted ranking exactly. Must be > 0.
   */
  rrfWeightDense: number; // RRF_WEIGHT_DENSE (default: 1.0)
  rrfWeightFts: number; // RRF_WEIGHT_FTS (default: 1.0)
  /** Share of it for a chunk that has only some of the query's words. */
  rrfFtsPartialMatch: number; // RRF_FTS_PARTIAL_MATCH (default: 0.5)
  rrfWeightIdentifier: number; // RRF_WEIGHT_IDENTIFIER (default: 1.0)
  /**
   * Weight of the SPLADE sparse list in the RRF fusion (Requirement 4.3).
   * Must be > 0; only applied when the sparse branch participates.
   */
  rrfWeightSparse: number; // RRF_WEIGHT_SPARSE (default: 1.0)
  /**
   * Requirement 4.4: a list a document did not appear in contributes 0 to the
   * RRF fusion instead of the legacy `1/(k+1000)` pseudo-rank. Breaking
   * default (changed with this minor — see CHANGELOG/upgrade hint); set to
   * `false` to restore the legacy behaviour verbatim.
   */
  rrfMissingZero: boolean; // RRF_MISSING_ZERO (default: true)

  /**
   * Requirement 4.7: ranker for the lexical (full-text) list. `ts_rank_cd`
   * (default) uses PostgreSQL's cover-density rank with normalisation flag 32
   * (rank/(rank+1)). `bm25` is honoured only when ParadeDB `pg_search` is
   * installed; other BM25 extensions fall back to `ts_rank_cd`, and the
   * search service logs a warning once.
   */
  ftsRanker: "ts_rank_cd" | "bm25"; // FTS_RANKER (default: ts_rank_cd)

  /** Interval in ms for flushing buffered stats to DB. Default: 30 000. */
  statsFlushIntervalMs: number; // STATS_FLUSH_INTERVAL_MS (default: 30000)

  /**
   * Body size limit for POST /ingest-stream (NDJSON bulk endpoint).
   * Default: "50mb". Use standard Express size strings (e.g. "100mb").
   */
  streamBodyLimit: string; // STREAM_BODY_LIMIT (default: "50mb")

  /**
   * Seconds an uncommitted v2 revision is kept before the TTL cleaner reaps
   * it; the parsed value is held in
   * milliseconds internally. A staged revision that is neither committed nor
   * heartbeated within this window is reaped. Default: 1209600 seconds
   * (14 days). Set REVISION_TTL in seconds.
   */
  revisionTtlMs: number; // REVISION_TTL (default: 1209600) seconds a superseded revision is kept

  /**
   * How often the revision TTL cleaner sweeps for expired revisions, in
   * milliseconds. 0 disables the background sweep. Default: 1 hour.
   */
  revisionTtlSweepMs: number; // REVISION_TTL_SWEEP_MS (default: 3600000)

  /**
   * How long a pending source claim (`POST /v2/sources/identify`) blocks a
   * duplicate of it while its ingest runs, in milliseconds. An expired claim no
   * longer counts, so an abandoned ingest never blocks a re-ingest for good.
   * Default: 24 hours. Set SOURCE_CLAIM_TTL in seconds.
   */
  sourceClaimTtlMs: number; // SOURCE_CLAIM_TTL seconds (default: 86400)

  /**
   * MinHash similarity from which two texts of the same document key count as
   * the same text (near-duplicate candidates). Default 0.9.
   */
  dedupNearThreshold: number; // DEDUP_NEAR_THRESHOLD (default: 0.9)

  /**
   * Similarity from which a near-duplicate whose version is unknown (or only a
   * file timestamp) is skipped as a duplicate rather than indexed as a new
   * version. Default 0.97.
   */
  dedupDuplicateSimilarity: number; // DEDUP_DUPLICATE_SIMILARITY (default: 0.97)

  /**
   * The v2 batch-processing worker. When enabled, the
   * worker claims staged NDJSON batches (SKIP LOCKED), builds transitional index
   * units, embeds them and upserts them, marking each batch processed. Disabled
   * by default so a deployment opts in explicitly. Set BATCH_WORKER=true.
   */
  batchWorkerEnabled: boolean; // BATCH_WORKER (default: false)

  /**
   * How often the batch worker polls for staged batches, in milliseconds. 0
   * disables the background loop (the worker can still be driven via tick() in
   * tests). Default: 2000.
   */
  batchWorkerIntervalMs: number; // BATCH_WORKER_INTERVAL_MS (default: 2000)

  /**
   * Backoff applied to a batch's next_attempt_at after an embedding-service
   * failure, in milliseconds (Requirement 5.4). Default: 30000.
   */
  batchWorkerBackoffMs: number; // BATCH_WORKER_BACKOFF_MS (default: 30000)
  /**
   * Embedding round-trips of one staged batch that run at once. Default 4
   * (1 restores the strictly sequential slices).
   */
  batchWorkerEmbedConcurrency: number; // BATCH_WORKER_EMBED_CONCURRENCY (default: 4, 1-16)

  /**
   * Per-chunk contextual placement sentence via the SUMMARY_* text-LLM.
   * When true, the batch worker asks the
   * summary model for ONE short sentence placing each `chunk` in the document
   * and appends it to the contextual embedding header. This is one model call
   * per chunk, so it is expensive and OFF by default — worthwhile offline with
   * a local vLLM. A text-LLM failure degrades to the header without the
   * sentence and never fails the batch. Requires SUMMARY_MODEL to be set.
   */
  contextualChunkLlm: boolean; // CONTEXTUAL_CHUNK_LLM (default: false)

  /**
   * Contextual header in the LEXICAL index (FTS). When `on`, ingest writes
   * `ts_search` as `setweight(to_tsvector(lang, header), 'D') ||
   * to_tsvector(lang, content)`, where the header is the document title and
   * section path (no chunk content). Title/section terms therefore match
   * every chunk of a document, not just chunk 0, at the lowest weight so
   * ranking stays content-driven. Only newly written chunks are affected;
   * existing rows keep their old tsvector until re-ingestion.
   */
  ftsContextualHeader: "off" | "on"; // FTS_CONTEXTUAL_HEADER (default: "off")

  /**
   * Query-side splitting of long German compounds. With `query`, query tokens
   * of at least 10 characters are split against the collection's own lexicon (ts_stat over its
   * ts_search column, cached in-process for one hour) and the matched
   * lexemes are added to the lexical OR list only — the all-terms AND list
   * keeps its exact-match semantics. A query for
   * `Revisionsarbeitsplatz` then also finds chunks containing
   * `Arbeitsplatz`. The lexicon is built asynchronously, so the first query
   * per collection runs without splitting. `index` does the same for queries
   * and also writes the parts of long compounds in each newly ingested chunk
   * into its tsvector, so a query for `Arbeitsplatz` finds an indexed
   * `Revisionsarbeitsplatz`; rows written before keep their tsvector until
   * re-ingestion, and chunks ingested before the collection lexicon is cached
   * are written without parts. `off` keeps the status quo.
   */
  ftsCompoundSplit: "off" | "query" | "index"; // FTS_COMPOUND_SPLIT (default: "off")

  /**
   * Fraction of the chunk token budget the contextual embedding header may
   * occupy (Requirement 11.4). The header (title, section path, pages, type,
   * page summary) is measured with the token counter and truncated
   * summary-first to stay at or below this fraction of the max chunk tokens.
   * Must be in (0, 1). Default: 0.15 (15 %).
   */
  contextHeaderMaxFraction: number; // CONTEXT_HEADER_MAX_FRACTION (default: 0.15)

  /**
   * Body size limit for a single v2 revision NDJSON page batch
   * (PUT …/revisions/{rev}/batches/{seq}). Default: "50mb".
   */
  revisionBatchBodyLimit: string; // REVISION_BATCH_BODY_LIMIT (default: "50mb")

  /**
   * Backend for the v2 AssetStore. `postgres`
   * stores asset bytes as BYTEA in vs_assets (the default). `filesystem` keeps
   * the bytes in a volume under {@link assetStoreDir} while metadata still lives
   * in vs_assets. Set ASSET_STORE_BACKEND=postgres|filesystem.
   */
  assetStoreBackend: "postgres" | "filesystem"; // ASSET_STORE_BACKEND (default: "postgres")

  /**
   * Filesystem root for asset bytes when {@link assetStoreBackend} is
   * `filesystem`. Ignored for the `postgres` backend. Set ASSET_STORE_DIR.
   */
  assetStoreDir: string | null; // ASSET_STORE_DIR (default: null)

  /**
   * Document converter backing POST /ingest-file.
   *
   * Opt-in: when CONVERTER_URL is unset the route is not mounted at all, so a
   * deployment without a converter answers 404 rather than failing at call time.
   * See `handlers/ingest-file.ts` for what the route does and does not do.
   */
  converter: ConverterConfig | null; // CONVERTER_URL (opt-in)

  /**
   * Use semantic (embedding-based) chunking instead of text-boundary chunking.
   * Requires CHUNK_SIZE to be set. Default: false.
   */
  semanticChunking: boolean; // SEMANTIC_CHUNKING (default: false)

  /**
   * Chapter splitting threshold (in chunks). When set, a document that would
   * produce MORE than this many chunks is split into chapter sub-documents at
   * Markdown heading boundaries (recursively at deeper levels for chapters that
   * are still too large). Each chapter becomes an independent unit with its own
   * `base_ref` (documentRef + "/<n>. <title>") and its own summary — so
   * "group by document" returns a chapter, not the whole file.
   * null / unset / 0 = disabled. Overridable per request via
   * X-Chapter-Split-Max-Chunks. Recommended value when enabling: 20.
   */
  chapterSplitMaxChunks: number | null; // CHAPTER_SPLIT_MAX_CHUNKS (default: null)

  /**
   * Percentile of inter-sentence cosine distances used as the breakpoint
   * threshold in semantic chunking. Higher = fewer, larger chunks.
   * Must be between 1 and 99. Default: 75.
   */
  breakpointPercentile: number; // BREAKPOINT_PERCENTILE (default: 75)

  /**
   * Binary quantization for new collections.
   * 'binary' adds a bit_vector column for fast Hamming-distance ANN with
   * float32 reranking (two-stage search). 'none' = float32 only.
   * Default: 'none'.
   */
  quantization: "none" | "binary"; // QUANTIZATION (default: "none")

  /**
   * LRU cache size for query embeddings.
   * Repeated search queries (RAG loops, identical user queries) hit the cache
   * instead of the embedding server. 0 = disabled. Default: 1000.
   */
  queryCacheSize: number; // QUERY_CACHE_SIZE (default: 1000)

  /**
   * Maximum number of connections in the PostgreSQL pool.
   * Default: 20. Tune based on your DB server's max_connections setting.
   */
  pgPoolMax: number; // PG_POOL_MAX (default: 20)

  /**
   * Per-query PostgreSQL statement timeout in milliseconds.
   * Prevents runaway queries from blocking a pool connection indefinitely.
   * Set 0 to disable. Default: 30 000.
   */
  pgStatementTimeoutMs: number; // PG_STATEMENT_TIMEOUT_MS (default: 30000)

  /**
   * OIDC JWT issuers for API / MCP machine-to-machine authentication.
   *
   * API clients present a JWT Bearer token obtained from any of the listed
   * OIDC providers. The server verifies the token's signature against the
   * provider's JWKS endpoint (discovered via
   * `<issuer>/.well-known/openid-configuration`) and validates standard
   * claims (`iss`, `exp`, optionally `aud`).
   *
   * Configured via `API_OIDC_ISSUERS` (JSON array). Empty array = disabled.
   */
  apiOidcIssuers: ApiOidcIssuerConfig[];

  /** Explicit authentication mode for API and MCP. */
  authnMode: "disabled" | "token" | "oidc" | "token_or_oidc";
  /** Domain-level authorization including operation rights and ACLs. */
  authzEnabled: boolean;
  /** Compatibility alias; internally only off|required, optional is migrated to off. */
  authzEnforcement: "off" | "required";
  /** Tenant partitioning of all tenant-scoped data operations. */
  tenantIsolationEnabled: boolean;
  /**
   * PostgreSQL row level security on tenant-scoped tables (ADR 0061). When
   * enabled, migrations create an `atf_tenant_isolation` policy (ENABLE +
   * FORCE) on every tenant-scoped table and every data-path query runs inside
   * a transaction that sets `app.current_tenant` (or the explicit operator
   * GUC). Default `true`, mirroring the Runtime's `TENANT_RLS_ENABLED`.
   */
  tenantRlsEnabled: boolean; // TENANT_RLS_ENABLED (default: true)
  /**
   * Treat a missing or bypassed RLS setup as fatal at startup: the connection
   * role must be neither superuser nor `BYPASSRLS`, and the production gate
   * rejects `TENANT_RLS_ENABLED=false` for tenant-isolated deployments.
   * `false` is an explicit opt-out the production gate rejects for
   * tenant-isolated production. Default `true`, mirroring the Runtime.
   */
  tenantRlsRequired: boolean; // TENANT_RLS_REQUIRED (default: true)
  /** Server-side tenant for single-tenant mode and non-OIDC principals. */
  defaultTenantId: string;
  /** Explicit, server-side permissions for the static service credential. */
  apiServiceScopes: string[];

  /**
   * Machine-to-machine service token for API and MCP clients.
   * Accepted as a Bearer token on all API routes (including /mcp, /ingest,
   * /search, etc.) but never shown on the admin-UI login page.
   * null = disabled.
   *
   * Use this when API_TOKEN is intentionally left empty (OIDC-only browser
   * login) but programmatic clients still need a stable shared secret.
   */
  monitorToken: string | null; // MONITOR_TOKEN
  /**
   * Refuse any request that establishes no end-user identity, instead of
   * treating it as a service/admin context with unrestricted read access.
   *
   * Off by default because a legitimate service-to-service ingest has no end
   * user. Turn it on where every read must be attributable to a person — then a
   * missing identity is a 403 rather than an escalation.
   *
   * ACL_REQUIRE_IDENTITY (default: false)
   */
  aclRequireIdentity: boolean;
  /**
   * Documented exception for the production gate: with `ACL_REQUIRE_IDENTITY`
   * disabled in production, this non-empty string (e.g. a ticket reference)
   * downgrades the fatal finding to a warning. It never relaxes runtime ACL
   * behaviour — it only acknowledges the risk.
   *
   * ACL_REQUIRE_IDENTITY_WAIVER (default: empty)
   */
  aclRequireIdentityWaiver: string;
  /**
   * Visibility of documents whose `allowed_users`/`allowed_groups` are both
   * empty. `allow` (default, backward compatible): every principal of the
   * tenant may read them. `deny`: only service or authorization-bypass
   * principals may; end users need an explicit ACL match (Req 3.2).
   *
   * DOCUMENT_ACL_DEFAULT (default: allow) — the production gate warns on `allow`.
   */
  documentAclDefault: "allow" | "deny";
  /**
   * Return the internal error message to the client in the `detail` field of a
   * 500 response. Off by default: for a database error that message is the
   * failing SQL, a constraint name or a column list. Clients always receive an
   * `errorId` that correlates with the server log.
   *
   * EXPOSE_ERROR_DETAIL (default: false) — refused by the production gate.
   */
  exposeErrorDetail: boolean;
  /**
   * Effective operational profile: `ATF_PROFILE` (explicit, platform-wide)
   * wins over `NODE_ENV`; unset means `development`. An unknown value fails
   * config loading — a typo must not silently disable the production gates.
   * Unlike before, the value is also normalized (trim + lowercase).
   */
  nodeEnv: OperationalProfile; // ATF_PROFILE / NODE_ENV (default: "development")

  // Transaction Envelope v1 (MCP params._meta token or HTTP header)
  transactionEnforcement: "off" | "optional" | "required"; // TRANSACTION_ENFORCEMENT (default: "off")
  transactionSecret: string | null;
  /**
   * TRANSACTION_JWKS_URI — the issuer's public keys (the runtime publishes
   * `/.well-known/atf-transaction-jwks.json`) for ES256/EdDSA tokens. Null =
   * only the shared HS256 secret verifies.
   */
  transactionJwksUri: string | null;
  /**
   * TRANSACTION_ALGORITHMS — the signing algorithms accepted at the same time.
   * Default: HS256 when TRANSACTION_HS256_SECRET is set, plus ES256 and EdDSA
   * when TRANSACTION_JWKS_URI is set (so a rolling migration accepts both).
   */
  transactionAlgorithms: Array<"HS256" | "ES256" | "EdDSA">;
  transactionIssuer: string;
  transactionAudience: string;
  transactionClockToleranceSeconds: number;
  transactionMaxTtlSeconds: number;
  /**
   * TRANSACTION_REQUIRE_BINDING (ADR 0070 (c)): when true, every
   * transaction token must carry a sender constraint — the mTLS
   * `cnf.x5t#S256` or the DPoP `cnf.jkt` confirmation. Plain bearer
   * envelopes are refused with a binding mismatch instead of passing.
   */
  transactionRequireBinding: boolean; // TRANSACTION_REQUIRE_BINDING (default: false)
  /**
   * OPERATOR_READ_ENABLED (ADR 0037): accept a Runtime transaction token with
   * `purpose: "operator-read"` as the Bearer credential on the knowledge read
   * endpoints (GET /collections, /collection-stats, /documents, /folders,
   * /summaries, /admin/stats). Verified against TRANSACTION_JWKS_URI,
   * TRANSACTION_ISSUER and TRANSACTION_AUDIENCE; requires TRANSACTION_JWKS_URI.
   */
  operatorReadEnabled: boolean; // OPERATOR_READ_ENABLED (default: false)

  /** Stateless MCP 2026-07-28 endpoint path. Default: /mcp/v2026. */
  mcp2026Path: string;
  /** Service metadata advertised by server/discover. */
  mcpServiceName: string;
  mcpServiceVersion: string;

  /**
   * OIDC / OpenID Connect login for the admin UI.
   * null = disabled. Populated only when OIDC_ISSUER, OIDC_CLIENT_ID,
   * OIDC_CLIENT_SECRET and OIDC_SESSION_SECRET are all set.
   */
  oidc: OidcConfig | null;
  /** Server-controlled policy for the cookie-authenticated /ui BFF. */
  uiBff: UiBffConfig;

  // ─── Token cost configuration (price per million tokens) ───────────────────
  embedInputTokenCost: number;
  embedOutputTokenCost: number;
  /**
   * Maximum inputs per embedding HTTP request (ATF_EMBED_MAX_CLIENT_BATCH_SIZE,
   * default 0 = no client-side chunking). Embedding servers commonly answer
   * oversized requests with HTTP 429; a positive value splits large batches
   * into sequential chunks so each request stays under the server's cap.
   */
  embedMaxClientBatchSize: number;
  embedFallbackInputTokenCost: number;
  embedFallbackOutputTokenCost: number;
  sparseInputTokenCost: number;
  sparseOutputTokenCost: number;
  rerankInputTokenCost: number;
  rerankOutputTokenCost: number;
  rerankFallbackInputTokenCost: number;
  rerankFallbackOutputTokenCost: number;
  hydeInputTokenCost: number;
  hydeOutputTokenCost: number;
  summaryInputTokenCost: number;
  summaryOutputTokenCost: number;
}

/**
 * A single OIDC issuer entry for API/MCP JWT Bearer authentication.
 * Configured via the `API_OIDC_ISSUERS` JSON array.
 */
/**
 * The `@atf/extract` service that `POST /ingest-file` proxies binary uploads to.
 *
 * Search deliberately does not convert documents itself: PDF and office
 * conversion needs poppler and LibreOffice, which would add several hundred
 * megabytes and a document-parser attack surface to the container that serves
 * the query path. The converter runs as its own service and this is the address
 * of it.
 */
export interface ConverterConfig {
  /** CONVERTER_URL — base URL of @atf/extract. */
  url: string;
  /** CONVERTER_TOKEN — Bearer credential presented to the converter. */
  token: string | null;
  /**
   * CONVERTER_TOKEN_URL and companions — a token per tenant from the identity
   * provider instead of the static CONVERTER_TOKEN. null = not configured.
   */
  tenantTokens?: TenantTokenConfig | null;
  /**
   * CONVERTER_CA_CERT_FILE — PEM file with additional trusted CAs for the
   * converter endpoint (private CA / SPIFFE bundle). null = platform default.
   */
  caCertFile: string | null;
  /**
   * CONVERTER_TIMEOUT_MS — a whole document, not a single page. Default 15 min:
   * conversion runs one vision call per page, so a long specification takes
   * minutes and a short timeout discards work that was nearly finished.
   */
  timeoutMs: number;
  /** CONVERTER_UPLOAD_LIMIT — body limit for POST /ingest-file. */
  uploadLimit: string;
}

export interface ApiOidcIssuerConfig {
  /**
   * Issuer URL — used to build the discovery URL and to validate the `iss`
   * claim in incoming JWTs. Trailing slash is handled automatically.
   */
  issuer: string;
  /**
   * Expected `aud` claim value (e.g. the registered client_id).
   * When omitted, audience validation is skipped — acceptable for
   * providers that set a custom audience or when any authenticated
   * principal from the issuer is trusted.
   */
  audience?: string;
  /**
   * Claim carrying the end-user identity used for ACL evaluation.
   * Defaults to `sub`. Set to e.g. `preferred_username` or `email` when the
   * values stored in a document's `allowed_users` are usernames rather than
   * opaque subject identifiers.
   */
  userClaim?: string;
  /**
   * Claim carrying the caller's group memberships, matched against a
   * document's `allowed_groups`. Accepts either a JSON array or a
   * space/comma-separated string. Defaults to `groups`.
   */
  groupsClaim?: string;
  /** Claim carrying the tenant-wide server partition. */
  tenantClaim?: string;
  /** Claim carrying permissions as a string or string array. */
  scopesClaim?: string;
  /** Optional claim for client-id/audience binding. */
  clientIdClaim?: string;
  /**
   * Space- or comma-separated scopes added to every verified token from this
   * issuer, on top of whatever `scopesClaim` carries. Default: none.
   *
   * For machine clients whose provider cannot be given the full scope set: an
   * IdP that only ever issues `vectorsearch.read` for an app client still has
   * to reach write endpoints, e.g. when a runtime projects assistant sessions.
   * The grant is a property of this trusted issuer, so it stays scoped to it and
   * other issuers are untouched — it is not a code-level issuer match.
   *
   * SECURITY: this widens access without the IdP's knowledge. Prefer granting
   * the scope at the provider; use this only where that is impossible, and keep
   * tenant isolation on so the widened scope cannot cross tenants.
   */
  grantScopes?: string;
}

/**
 * OpenID Connect configuration for browser-based admin-UI login.
 *
 * The server performs the Authorization Code flow with PKCE, verifies the
 * returned ID token's signature against the provider's JWKS endpoint, and then
 * issues its own short-lived signed session cookie. Provider metadata
 * (authorization/token/JWKS endpoints) is fetched from the issuer's
 * `.well-known/openid-configuration` document at runtime.
 */
export interface OidcConfig {
  /** OIDC_ISSUER — issuer URL, used for discovery and `iss` validation. */
  issuer: string;
  /** OIDC_CLIENT_ID — registered client identifier. */
  clientId: string;
  /** OIDC_CLIENT_SECRET — client secret for the token exchange. */
  clientSecret: string;
  /**
   * OIDC_REDIRECT_URI — exact callback URL registered at the provider.
   * When null, it is derived at request time as `<base-url>/auth/callback`
   * (base URL from PUBLIC_URL or the incoming request).
   */
  redirectUri: string | null;
  /** OIDC_SCOPES — space-separated scopes. Default: "openid profile email". */
  scopes: string;
  /** OIDC_SESSION_SECRET — HMAC secret used to sign session/transaction cookies. */
  sessionSecret: string;
  /** OIDC_ALLOWED_EMAILS — allow-list of exact email addresses (empty = any). */
  allowedEmails: string[];
  /** OIDC_ALLOWED_EMAIL_DOMAINS — allow-list of email domains (empty = any). */
  allowedEmailDomains: string[];
  /** OIDC_GROUPS_CLAIM — verified ID-token claim carrying group membership. */
  groupsClaim: string;
  /** OIDC_SESSION_TTL — session lifetime in seconds. Default: 28 800 (8 h). */
  sessionTtlSeconds: number;
}

/**
 * Stop on a removed variable that named the tenant: ignoring it would move
 * callers, or rows during a migration, into a different tenant without a word.
 */
export function rejectRemovedTenantNames(
  env: Record<string, string | undefined> = process.env,
): void {
  for (const name of ["API_SERVICE_TENANT_ID", "API_OIDC_DEFAULT_TENANT_ID"]) {
    if ((env[name] ?? "").trim() !== "") {
      throw new Error(`${name} was removed; use DEFAULT_TENANT_ID (see docs/UPGRADE.md)`);
    }
  }
}

/**
 * Every Search variable marked SECRET in `docs/CONFIGURATION.md` that can be
 * supplied through a file instead of the variable itself (`NAME_FILE`, ADR
 * 0040). The list is explicit rather than a name-pattern sweep so that
 * path-valued variables like `SEARCH_CA_CERT_FILE` are never mistaken for a
 * secret-file pointer.
 */
export const SEARCH_SECRET_VARS = [
  "OIDC_CLIENT_SECRET",
  "OIDC_SESSION_SECRET",
  "EMBED_API_KEY",
  "EMBED_FALLBACK_API_KEY",
  "API_TOKEN",
  "API_TOKEN_NEXT",
  "CONVERTER_TOKEN",
  "CONVERTER_TOKEN_CLIENT_SECRET",
  "CONVERTER_TOKEN_PASSWORD",
  "SEARCH_EVIDENCE_SIGNING_KEY",
  "TRANSACTION_HS256_SECRET",
  "RERANK_API_KEY",
  "RERANK_FALLBACK_API_KEY",
  "HYDE_TOKEN",
  "RETRIEVE_DECOMPOSE_TOKEN",
  "SUMMARY_TOKEN",
  "SPARSE_API_KEY",
  "TOKENIZE_API_KEY",
  "MONITOR_TOKEN",
  "STATS_QUERY_PEPPER",
  "POSTGRES_URL",
  "POSTGRES_OPERATOR_URL",
  "RATE_LIMIT_REDIS_URL",
] as const;

export function loadConfig(): Config {
  // Resolve `NAME_FILE` secret pointers into their variables BEFORE the
  // helpers below read the environment (ADR 0040). Failing fast here matches
  // how loadConfig already rejects bad input: throw with the offending name.
  materializeSecrets(SEARCH_SECRET_VARS);
  // ── Env-var parse helpers ───────────────────────────────────────────────────
  //
  // Each helper reads one env variable, applies a default, validates the value,
  // and throws a descriptive Error on bad input.  Using helpers instead of
  // repeating the same boilerplate ~30 times keeps the function readable and
  // makes adding new variables a two-line change.

  function requireString(name: string): string {
    const v = process.env[name] ?? "";
    if (!v) throw new Error(`Missing required environment variable: ${name}`);
    return v;
  }

  function optionalString(name: string, fallback?: string): string | null {
    const v = (process.env[name] ?? "").trim();
    if (!v) return fallback !== undefined ? fallback : null;
    return v;
  }

  rejectRemovedTenantNames();

  function parseIntEnv(
    name: string,
    defaultVal: number,
    opts: { min?: number; max?: number } = {},
  ): number {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "") return defaultVal;
    const parsed = parseInt(raw, 10);
    const { min = 1, max } = opts;
    if (
      !Number.isInteger(parsed) ||
      parsed < min ||
      (max !== undefined && parsed > max)
    ) {
      const range =
        max !== undefined ? `between ${min} and ${max}` : `>= ${min}`;
      throw new Error(
        `${name} must be an integer ${range}` +
          (min === 0 ? " (or 0 to disable)" : ""),
      );
    }
    return parsed;
  }

  function parseNonNegIntEnv(name: string, defaultVal: number): number {
    return parseIntEnv(name, defaultVal, { min: 0 });
  }

  function parseFloatEnv(
    name: string,
    defaultVal: number | null,
    exclusive?: { gt: number; lt: number },
  ): number | null {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "") return defaultVal;
    const parsed = parseFloat(raw);
    if (exclusive) {
      if (
        Number.isNaN(parsed) ||
        parsed <= exclusive.gt ||
        parsed >= exclusive.lt
      ) {
        throw new Error(
          `${name} must be a float in (${exclusive.gt}, ${exclusive.lt})`,
        );
      }
    }
    return parsed;
  }

  function parseBoolEnv(name: string, defaultVal: boolean): boolean {
    const raw = (process.env[name] ?? "").trim().toLowerCase();
    if (!raw) return defaultVal;
    if (["1", "true", "yes", "on"].includes(raw)) return true;
    if (["0", "false", "no", "off"].includes(raw)) return false;
    return defaultVal;
  }

  function parseEnumEnv<T extends string>(
    name: string,
    allowed: readonly T[],
    defaultVal: T,
  ): T {
    const raw = (process.env[name] ?? "").trim().toLowerCase() as T;
    if (!raw) return defaultVal;
    if (allowed.includes(raw)) return raw;
    throw new Error(`${name} must be one of: ${allowed.join(", ")}`);
  }

  function resolveUrl(name: string, fallback: string): string {
    return optionalString(name) ?? fallback;
  }

  function parseCsvEnv(name: string): string[] {
    const raw = (process.env[name] ?? "").trim();
    if (!raw) return [];
    return raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }

  /**
   * Parse the OIDC configuration block.
   *
   * OIDC is opt-in: when OIDC_ISSUER is empty the whole feature stays disabled
   * and this returns null. When the issuer is present, the remaining required
   * fields (client id/secret and a session secret) must also be set — otherwise
   * we fail fast so a half-configured provider can never silently do nothing.
   */
  function parseOidcConfig(): OidcConfig | null {
    const issuer = optionalString("OIDC_ISSUER");
    if (!issuer) return null;

    const clientId = optionalString("OIDC_CLIENT_ID");
    const clientSecret = optionalString("OIDC_CLIENT_SECRET");
    const sessionSecret = optionalString("OIDC_SESSION_SECRET");

    const missing: string[] = [];
    if (!clientId) missing.push("OIDC_CLIENT_ID");
    if (!clientSecret) missing.push("OIDC_CLIENT_SECRET");
    if (!sessionSecret) missing.push("OIDC_SESSION_SECRET");
    if (missing.length > 0) {
      throw new Error(
        `OIDC is enabled (OIDC_ISSUER set) but missing: ${missing.join(", ")}`,
      );
    }
    if ((sessionSecret as string).length < 16) {
      throw new Error(
        "OIDC_SESSION_SECRET must be at least 16 characters for HMAC signing",
      );
    }

    return {
      issuer: trimTrailingSlashes(issuer),
      clientId: clientId as string,
      clientSecret: clientSecret as string,
      redirectUri: optionalString("OIDC_REDIRECT_URI"),
      scopes: optionalString("OIDC_SCOPES") ?? "openid profile email",
      sessionSecret: sessionSecret as string,
      allowedEmails: parseCsvEnv("OIDC_ALLOWED_EMAILS").map((e) =>
        e.toLowerCase(),
      ),
      allowedEmailDomains: parseCsvEnv("OIDC_ALLOWED_EMAIL_DOMAINS").map((d) =>
        d.toLowerCase().replace(/^@/, ""),
      ),
      groupsClaim: optionalString("OIDC_GROUPS_CLAIM") ?? "groups",
      sessionTtlSeconds: parseIntEnv("OIDC_SESSION_TTL", 28_800, { min: 60 }),
    };
  }

  /**
   * Parse the API_OIDC_ISSUERS env var.
   *
   * Accepts a JSON array of issuer objects:
   *   [{"issuer":"https://...","audience":"client-id"},...]
   *
   * `audience` is optional per entry. An empty or absent env var returns [].
   */
  function parseApiOidcIssuers(): ApiOidcIssuerConfig[] {
    const raw = (process.env["API_OIDC_ISSUERS"] ?? "").trim();
    if (!raw) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `API_OIDC_ISSUERS: invalid JSON — ${err instanceof Error ? err.message : err}. ` +
          `Expected format: '[{"issuer":"https://...","audience":"optional-client-id"}]'`,
      );
    }
    if (!Array.isArray(parsed)) {
      throw new Error("API_OIDC_ISSUERS must be a JSON array");
    }
    return parsed.map((entry: unknown, i: number) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        throw new Error(`API_OIDC_ISSUERS[${i}]: each entry must be an object`);
      }
      const e = entry as Record<string, unknown>;
      if (typeof e["issuer"] !== "string" || !e["issuer"].trim()) {
        throw new Error(
          `API_OIDC_ISSUERS[${i}]: "issuer" must be a non-empty string`,
        );
      }
      for (const key of [
        "audience",
        "userClaim",
        "groupsClaim",
        "tenantClaim",
        "scopesClaim",
        "clientIdClaim",
        "grantScopes",
      ]) {
        if (e[key] !== undefined && typeof e[key] !== "string") {
          throw new Error(
            `API_OIDC_ISSUERS[${i}]: "${key}" must be a string when present`,
          );
        }
      }
      return {
        issuer: (e["issuer"] as string).trim(),
        ...(e["audience"] !== undefined
          ? { audience: e["audience"] as string }
          : {}),
        ...(e["userClaim"] !== undefined
          ? { userClaim: e["userClaim"] as string }
          : {}),
        ...(e["groupsClaim"] !== undefined
          ? { groupsClaim: e["groupsClaim"] as string }
          : {}),
        ...(e["tenantClaim"] !== undefined
          ? { tenantClaim: e["tenantClaim"] as string }
          : {}),
        ...(e["scopesClaim"] !== undefined
          ? { scopesClaim: e["scopesClaim"] as string }
          : {}),
        ...(e["clientIdClaim"] !== undefined
          ? { clientIdClaim: e["clientIdClaim"] as string }
          : {}),
        ...(e["grantScopes"] !== undefined
          ? { grantScopes: e["grantScopes"] as string }
          : {}),
      };
    });
  }

  // ── Required fields ─────────────────────────────────────────────────────────
  const postgresUrl = requireString("POSTGRES_URL");
  const postgresOperatorUrl = optionalString("POSTGRES_OPERATOR_URL");
  const embedUrl = requireString("EMBED_URL");
  const embedModel = requireString("EMBED_MODEL");
  const embedModelRevision =
    optionalString("EMBED_MODEL_REVISION") ?? embedModel;

  // ── Simple optional fields ──────────────────────────────────────────────────
  const embedInputField = optionalString("EMBED_INPUT_FIELD") ?? "inputs";
  const embedApiKey = optionalString("EMBED_API_KEY");
  const embedFallbackModel = optionalString("EMBED_FALLBACK_MODEL");
  const embedFallbackUrl = embedFallbackModel
    ? (optionalString("EMBED_FALLBACK_URL") ?? embedUrl)
    : null;
  const embedFallbackInputField =
    optionalString("EMBED_FALLBACK_INPUT_FIELD") ?? "input";
  const embedFallbackApiKey = optionalString("EMBED_FALLBACK_API_KEY");
  // A fallback served by a DIFFERENT embedding model writes vectors into a
  // different space than the indexed ones: dimension equality (all the
  // fallback client can validate) does not mean vector-space equality, and
  // queries embedded by the wrong model silently return nonsense. Fail fast
  // unless the operator explicitly asserts both names serve the same model.
  const embedFallbackSameSpace = parseBoolEnv(
    "EMBED_FALLBACK_SAME_SPACE",
    false,
  );
  if (
    embedFallbackModel !== null &&
    embedFallbackModel !== embedModel &&
    !embedFallbackSameSpace
  ) {
    throw new Error(
      `EMBED_FALLBACK_MODEL (${embedFallbackModel}) differs from EMBED_MODEL (${embedModel}): fallback vectors would mix a second embedding space into the index and queries, silently destroying relevance — equal dimension is not the same vector space. Point EMBED_FALLBACK_MODEL at the same model as EMBED_MODEL, or set EMBED_FALLBACK_SAME_SPACE=true to assert both servers serve the same underlying model under different names.`,
    );
  }
  const embedExpectedDimensionRaw =
    process.env["EMBED_EXPECTED_DIMENSION"]?.trim();
  const embedExpectedDimension = embedExpectedDimensionRaw
    ? Number(embedExpectedDimensionRaw)
    : null;
  if (
    embedExpectedDimension !== null &&
    (!Number.isInteger(embedExpectedDimension) || embedExpectedDimension < 1)
  ) {
    throw new Error("EMBED_EXPECTED_DIMENSION must be a positive integer");
  }
  const defaultCollection = process.env["DEFAULT_COLLECTION"] || "documents";
  const apiToken = optionalString("API_TOKEN");
  const apiTokenNext = optionalString("API_TOKEN_NEXT");

  // ── Server TLS (opt-in — enabled when TLS_CERT_FILE + TLS_KEY_FILE are set) ─
  const tlsCertFile = optionalString("TLS_CERT_FILE");
  const tlsKeyFile = optionalString("TLS_KEY_FILE");
  if ((tlsCertFile === null) !== (tlsKeyFile === null)) {
    throw new Error("TLS_CERT_FILE and TLS_KEY_FILE must be set together");
  }
  const tls: ServerTlsConfig | null =
    tlsCertFile !== null && tlsKeyFile !== null
      ? {
          certFile: tlsCertFile,
          keyFile: tlsKeyFile,
          clientCaFile: optionalString("TLS_CLIENT_CA_FILE"),
        }
      : null;
  // SPIFFE URI-SAN allowlist (ADR 0070 (d)): only meaningful on top of mTLS,
  // so it requires a client CA. Empty/unset keeps chain-trust-only behaviour.
  const tlsAllowedSpiffeIds =
    parseAllowedSpiffeIds(process.env["TLS_ALLOWED_SPIFFE_IDS"]) ?? null;
  if (
    tlsAllowedSpiffeIds !== null &&
    (tls === null || tls.clientCaFile === null || tls.clientCaFile === undefined)
  ) {
    throw new Error("TLS_ALLOWED_SPIFFE_IDS requires TLS_CLIENT_CA_FILE");
  }

  const logLevel = process.env["LOG_LEVEL"] || "info";
  const tracingEnabled = parseBoolEnv("TRACING_ENABLED", false);
  const otelExporterOtlpEndpoint = optionalString(
    "OTEL_EXPORTER_OTLP_ENDPOINT",
  );
  const otelServiceName =
    process.env["OTEL_SERVICE_NAME"]?.trim() || "atf-search";
  const bodyLimit = process.env["BODY_LIMIT"] || "10mb";
  const streamBodyLimit =
    (process.env["STREAM_BODY_LIMIT"] ?? "50mb").trim() || "50mb";
  const revisionBatchBodyLimit =
    (process.env.REVISION_BATCH_BODY_LIMIT ?? "50mb").trim() || "50mb";

  // ── v2 AssetStore ──────────────────────────
  const assetStoreBackendRaw = (process.env.ASSET_STORE_BACKEND ?? "postgres")
    .trim()
    .toLowerCase();
  if (
    assetStoreBackendRaw !== "postgres" &&
    assetStoreBackendRaw !== "filesystem"
  ) {
    throw new Error('ASSET_STORE_BACKEND must be "postgres" or "filesystem"');
  }
  const assetStoreBackend = assetStoreBackendRaw as "postgres" | "filesystem";
  const assetStoreDir = optionalString("ASSET_STORE_DIR");
  if (assetStoreBackend === "filesystem" && assetStoreDir === null) {
    throw new Error(
      "ASSET_STORE_DIR is required when ASSET_STORE_BACKEND=filesystem",
    );
  }
  const ftsExtraLanguages = parseCsvEnv("FTS_EXTRA_LANGUAGES").map((name) =>
    name.toLowerCase(),
  );
  for (const name of ftsExtraLanguages) {
    if (!FTS_CONFIG_NAME_RE.test(name)) {
      throw new Error(
        `FTS_EXTRA_LANGUAGES: "${name}" is not a valid text search configuration name`,
      );
    }
  }
  const defaultFtsLanguage = (process.env["FTS_LANGUAGE"] ?? "german")
    .trim()
    .toLowerCase();
  if (
    !isAllowedFtsLanguage(defaultFtsLanguage) &&
    !ftsExtraLanguages.includes(defaultFtsLanguage)
  ) {
    throw new Error(
      `FTS_LANGUAGE "${defaultFtsLanguage}" is neither a built-in text search configuration nor listed in FTS_EXTRA_LANGUAGES`,
    );
  }

  // ── Document converter (opt-in — enabled when CONVERTER_URL is set) ─────────
  // Without it, POST /ingest-file is not mounted, so a caller gets 404 rather
  // than a 502 from an address that was never configured.
  // A token per tenant is opt-in; without CONVERTER_TOKEN_URL the static token
  // is used.
  function parseConverterTokenConfig(): TenantTokenConfig | null {
    const url = optionalString("CONVERTER_TOKEN_URL");
    if (url === null) return null;
    // The names stay literal arguments of optionalString: the generated
    // configuration reference finds variables by them.
    const required = (name: string, value: string | null): string => {
      if (value === null) throw new Error(`${name} is required when CONVERTER_TOKEN_URL is set`);
      return value;
    };
    return {
      url,
      clientId: required("CONVERTER_TOKEN_CLIENT_ID", optionalString("CONVERTER_TOKEN_CLIENT_ID")),
      clientSecret: required("CONVERTER_TOKEN_CLIENT_SECRET", optionalString("CONVERTER_TOKEN_CLIENT_SECRET")),
      username: optionalString("CONVERTER_TOKEN_USERNAME"),
      password: optionalString("CONVERTER_TOKEN_PASSWORD"),
      audience: required("CONVERTER_TOKEN_AUDIENCE", optionalString("CONVERTER_TOKEN_AUDIENCE")),
      scopes: parseCsvEnv("CONVERTER_TOKEN_SCOPES"),
      tenantParam: required("CONVERTER_TOKEN_TENANT_PARAM", optionalString("CONVERTER_TOKEN_TENANT_PARAM")),
      publicHost: optionalString("CONVERTER_TOKEN_PUBLIC_HOST"),
    };
  }

  const converterUrl = optionalString("CONVERTER_URL");
  const converter: ConverterConfig | null =
    converterUrl === null
      ? null
      : {
          url: trimTrailingSlashes(converterUrl),
          token: optionalString("CONVERTER_TOKEN"),
          tenantTokens: parseConverterTokenConfig(),
          caCertFile: optionalString("CONVERTER_CA_CERT_FILE"),
          timeoutMs: parseNonNegIntEnv("CONVERTER_TIMEOUT_MS", 900_000),
          uploadLimit:
            (process.env["CONVERTER_UPLOAD_LIMIT"] ?? "50mb").trim() || "50mb",
        };

  // ── Integer fields ──────────────────────────────────────────────────────────
  const port = parseIntEnv("PORT", 3000, { min: 1, max: 65535 });
  const hnswEfSearch = parseIntEnv("HNSW_EF_SEARCH", 100);
  const hnswIterativeScan = parseEnumEnv(
    "HNSW_ITERATIVE_SCAN",
    ["relaxed_order", "strict_order", "off"] as const,
    "relaxed_order",
  );
  const hnswMaxScanTuples = parseIntEnv("HNSW_MAX_SCAN_TUPLES", 20_000, {
    min: 1,
  });
  const hnswEfConstruction = parseIntEnv("HNSW_EF_CONSTRUCTION", 128);
  const hnswM = parseIntEnv("HNSW_M", 16, { min: 2 });
  const fetchTimeoutMs = parseNonNegIntEnv("FETCH_TIMEOUT_MS", 30_000);
  const statsFlushIntervalMs = parseIntEnv("STATS_FLUSH_INTERVAL_MS", 30_000, {
    min: 1000,
  });
  const hydeMaxTokens = parseIntEnv("HYDE_MAX_TOKENS", 256);
  const summaryMaxTokens = parseIntEnv("SUMMARY_MAX_TOKENS", 256);
  // 0 disables the summary timeout entirely (see summary-client.ts). Use for
  // very slow local models or long chapter summaries; otherwise raise the value.
  const summaryTimeoutMs = parseNonNegIntEnv("SUMMARY_TIMEOUT_MS", 120_000);
  const summaryMaxConcurrency = parseIntEnv("SUMMARY_MAX_CONCURRENCY", 4);
  // Ingest-time injection classifier (ADR 0073). Off unless both a URL and a
  // model are configured, so a default deployment never spends LLM tokens on
  // ingest. The threshold is inclusive on both ends: 0 flags every scored
  // chunk, 1 only a maximal score.
  const injectionClassifierUrl = optionalString("INJECTION_CLASSIFIER_URL");
  const injectionClassifierModel =
    optionalString("INJECTION_CLASSIFIER_MODEL") ?? "";
  const injectionClassifierApiKey = optionalString(
    "INJECTION_CLASSIFIER_API_KEY",
  );
  const injectionClassifierTimeoutMs = parseNonNegIntEnv(
    "INJECTION_CLASSIFIER_TIMEOUT_MS",
    5_000,
  );
  const injectionClassifierConcurrency = parseIntEnv(
    "INJECTION_CLASSIFIER_CONCURRENCY",
    2,
  );
  const injectionScoreThreshold = (() => {
    const defaultVal = 0.5;
    const raw = process.env["INJECTION_SCORE_THRESHOLD"];
    if (raw === undefined || raw.trim() === "") return defaultVal;
    const parsed = parseFloat(raw);
    if (Number.isNaN(parsed) || parsed < 0 || parsed > 1) {
      throw new Error("INJECTION_SCORE_THRESHOLD must be a float in [0, 1]");
    }
    return parsed;
  })();
  const sparseVocabSize = parseIntEnv("SPARSE_VOCAB_SIZE", 30522);
  const rrfK = parseIntEnv("RRF_K", 60);
  // Per-list RRF weights (task 3.4, Requirement 12.3). Positive floats; default
  // 1.0 preserves the previous unweighted ranking exactly.
  const parsePosFloatEnv = (name: string, defaultVal: number): number => {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "") return defaultVal;
    const parsed = parseFloat(raw);
    if (Number.isNaN(parsed) || parsed <= 0) {
      throw new Error(`${name} must be a float > 0`);
    }
    return parsed;
  };
  const rrfWeightDense = parsePosFloatEnv("RRF_WEIGHT_DENSE", 1.0);
  const rrfWeightFts = parsePosFloatEnv("RRF_WEIGHT_FTS", 1.0);
  const rrfFtsPartialMatch = parsePosFloatEnv("RRF_FTS_PARTIAL_MATCH", 0.5);
  const rrfWeightIdentifier = parsePosFloatEnv("RRF_WEIGHT_IDENTIFIER", 1.0);
  const rrfWeightSparse = parsePosFloatEnv("RRF_WEIGHT_SPARSE", 1.0);
  const rrfMissingZero = parseBoolEnv("RRF_MISSING_ZERO", true);
  const ftsRanker = parseEnumEnv(
    "FTS_RANKER",
    ["ts_rank_cd", "bm25"] as const,
    "ts_rank_cd",
  );
  const breakpointPercentile = parseIntEnv("BREAKPOINT_PERCENTILE", 75, {
    min: 1,
    max: 99,
  });
  const queryCacheSize = parseNonNegIntEnv("QUERY_CACHE_SIZE", 1000);
  // Query-cost bound (docs/operations-and-retrieval.md): longer queries are
  // cut at the last space before the limit, never rejected, so flows that
  // append context keep working while the DB CPU cost stays bounded.
  const maxQueryChars = parseIntEnv("SEARCH_MAX_QUERY_CHARS", 400, {
    min: 50,
    max: 10000,
  });
  // Chunk cap for `group_by_document`: without it the whole candidate pool
  // (limit × candidateMultiplier) became merged context.
  const groupMaxChunksPerDocumentRaw =
    process.env.SEARCH_GROUP_MAX_CHUNKS_PER_DOCUMENT;
  const groupMaxChunksPerDocument = (() => {
    if (
      groupMaxChunksPerDocumentRaw === undefined ||
      groupMaxChunksPerDocumentRaw.trim() === ""
    )
      return 8;
    // Digits only: parseInt would accept "8abc" as 8.
    const parsed = /^\s*\d+\s*$/.test(groupMaxChunksPerDocumentRaw)
      ? Number.parseInt(groupMaxChunksPerDocumentRaw, 10)
      : Number.NaN;
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 64) {
      throw new Error(
        "SEARCH_GROUP_MAX_CHUNKS_PER_DOCUMENT must be between 1 and 64",
      );
    }
    return parsed;
  })();
  const pgPoolMax = parseIntEnv("PG_POOL_MAX", 20);
  const pgStatementTimeoutMs = parseNonNegIntEnv(
    "PG_STATEMENT_TIMEOUT_MS",
    30_000,
  );
  const mcpPrettyJson = parseBoolEnv("SEARCH_MCP_PRETTY_JSON", false);
  const evidenceSigningKey = optionalString("SEARCH_EVIDENCE_SIGNING_KEY");
  const statsRetentionDays = parseNonNegIntEnv("STATS_RETENTION_DAYS", 90);
  // Query statistics are hashed by default; the raw term is persisted only on
  // explicit opt-in (Requirement 2.6). The pepper makes the hash salted.
  const statsStoreRawQuery = parseBoolEnv("STATS_STORE_RAW_QUERY", false);
  const statsQueryPepper = optionalString("STATS_QUERY_PEPPER");
  // Subject-scoped erasure matches this metadata field plus allowed_users
  // (Requirement 2.5); "subject" is the convention Extract writes.
  const erasureSubjectMetadataField =
    optionalString("ERASURE_SUBJECT_METADATA_FIELD") ?? "subject";
  // REVISION_TTL is expressed in seconds; default 14 days.
  const revisionTtlMs =
    parseIntEnv("REVISION_TTL", 14 * 24 * 60 * 60, { min: 1 }) * 1000;
  const revisionTtlSweepMs = parseNonNegIntEnv(
    "REVISION_TTL_SWEEP_MS",
    3_600_000,
  );
  const sourceClaimTtlMs =
    parseIntEnv("SOURCE_CLAIM_TTL", 24 * 60 * 60, { min: 1 }) * 1000;
  const dedupNearThreshold =
    parseFloatEnv("DEDUP_NEAR_THRESHOLD", 0.9, { gt: 0, lt: 1.000001 }) ?? 0.9;
  const dedupDuplicateSimilarity =
    parseFloatEnv("DEDUP_DUPLICATE_SIMILARITY", 0.97, {
      gt: 0,
      lt: 1.000001,
    }) ?? 0.97;
  const batchWorkerEnabled = parseBoolEnv("BATCH_WORKER", false);
  const batchWorkerIntervalMs = parseNonNegIntEnv(
    "BATCH_WORKER_INTERVAL_MS",
    2_000,
  );
  const batchWorkerBackoffMs = parseNonNegIntEnv(
    "BATCH_WORKER_BACKOFF_MS",
    30_000,
  );
  const batchWorkerEmbedConcurrency = Math.min(
    16,
    Math.max(1, parseNonNegIntEnv("BATCH_WORKER_EMBED_CONCURRENCY", 4)),
  );
  const contextualChunkLlm = parseBoolEnv("CONTEXTUAL_CHUNK_LLM", false);
  const ftsContextualHeader = parseEnumEnv(
    "FTS_CONTEXTUAL_HEADER",
    ["off", "on"] as const,
    "off",
  );
  const ftsCompoundSplit = parseEnumEnv(
    "FTS_COMPOUND_SPLIT",
    ["off", "query", "index"] as const,
    "off",
  );
  const contextHeaderMaxFraction =
    parseFloatEnv("CONTEXT_HEADER_MAX_FRACTION", 0.15, { gt: 0, lt: 1 }) ??
    0.15;
  const rateLimit = parseNonNegIntEnv("RATE_LIMIT", 120);
  const rateLimitRedisUrl = optionalString("RATE_LIMIT_REDIS_URL");
  const replicas = parseIntEnv("REPLICAS", 1, { min: 1 });
  const contextPrefixSizeRaw = parseIntEnv("CHUNK_CONTEXT_PREFIX_SIZE", 0);
  const contextPrefixSize =
    contextPrefixSizeRaw > 0 ? contextPrefixSizeRaw : null;
  const chapterSplitMaxChunksRaw = parseNonNegIntEnv(
    "CHAPTER_SPLIT_MAX_CHUNKS",
    0,
  );
  const chapterSplitMaxChunks =
    chapterSplitMaxChunksRaw > 0 ? chapterSplitMaxChunksRaw : null;

  // ── Boolean fields ──────────────────────────────────────────────────────────
  const hybridSearch = parseBoolEnv("HYBRID_SEARCH", true);
  const trustProxy = parseBoolEnv("TRUST_PROXY", false);
  const aclRequireIdentity = parseBoolEnv("ACL_REQUIRE_IDENTITY", false);
  const aclRequireIdentityWaiver = (
    process.env["ACL_REQUIRE_IDENTITY_WAIVER"] ?? ""
  ).trim();
  const documentAclDefault = parseEnumEnv(
    "DOCUMENT_ACL_DEFAULT",
    ["allow", "deny"] as const,
    "allow",
  );
  const exposeErrorDetail = parseBoolEnv("EXPOSE_ERROR_DETAIL", false);
  // Explicit operational profile (ATF_PROFILE) first, then NODE_ENV; unknown
  // values throw so a typo cannot silently downgrade production to warn-mode.
  const nodeEnv = resolveOperationalProfile(process.env, ["NODE_ENV"]).profile;
  // Requirement 12.4: dev keeps the convenient migrate-on-boot, production
  // defaults to dedicated migration Jobs (`bun run migrate`) instead.
  const migrateOnStart = parseBoolEnv(
    "MIGRATE_ON_START",
    nodeEnv !== "production",
  );
  const halfPrecision = parseBoolEnv("VECTOR_HALF_PRECISION", false);
  const semanticChunking = parseBoolEnv("SEMANTIC_CHUNKING", false);
  const hydeEnableThinking = parseBoolEnv("HYDE_ENABLE_THINKING", false);
  const summaryEnableThinking = parseBoolEnv("SUMMARY_ENABLE_THINKING", false);

  const legacyAuthzEnforcementRaw = process.env["AUTHZ_ENFORCEMENT"]?.trim();
  const legacyAuthzEnforcement = parseEnumEnv(
    "AUTHZ_ENFORCEMENT",
    ["off", "optional", "required"] as const,
    "off",
  );
  const authzEnabledRaw = process.env["AUTHZ_ENABLED"]?.trim();
  if (
    !authzEnabledRaw &&
    legacyAuthzEnforcementRaw?.toLowerCase() === "optional"
  ) {
    throw new Error(
      "AUTHZ_ENFORCEMENT=optional cannot be migrated safely; set AUTHZ_ENABLED explicitly to true or false",
    );
  }
  const authzEnabled = authzEnabledRaw
    ? parseBoolEnv("AUTHZ_ENABLED", false)
    : legacyAuthzEnforcement === "required";
  const authzEnforcement: "off" | "required" = authzEnabled
    ? "required"
    : "off";
  const tenantIsolationEnabled = parseBoolEnv(
    "TENANT_ISOLATION_ENABLED",
    false,
  );
  // ADR 0061: RLS is the database half of tenant isolation and on by default,
  // exactly like the Runtime's SECURE_DEFAULTS. Opting out is only defensible
  // for single-tenant deployments; the production gate rejects it otherwise.
  const tenantRlsEnabled = parseBoolEnv("TENANT_RLS_ENABLED", true);
  const tenantRlsRequired = parseBoolEnv("TENANT_RLS_REQUIRED", true);
  const configuredTenantId = optionalString("DEFAULT_TENANT_ID");
  const defaultTenantId = configuredTenantId ?? "default";
  const apiServiceScopes = [
    ...new Set(
      parseCsvEnv("API_SERVICE_SCOPES")
        .flatMap((scope) => scope.split(/[\s,]+/))
        .map((scope) => scope.trim())
        .filter(Boolean),
    ),
  ];
  const transactionEnforcement = parseEnumEnv(
    "TRANSACTION_ENFORCEMENT",
    ["off", "optional", "required"] as const,
    "off",
  );
  const transactionSecret = optionalString("TRANSACTION_HS256_SECRET");
  const transactionJwksUri = optionalString("TRANSACTION_JWKS_URI");
  if (transactionJwksUri !== null) {
    try {
      const parsed = new URL(transactionJwksUri);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("not http(s)");
    } catch {
      throw new Error("TRANSACTION_JWKS_URI must be an http(s) URL");
    }
  }
  const transactionAlgorithmsRaw = parseCsvEnv("TRANSACTION_ALGORITHMS");
  const knownAlgorithms = ["HS256", "ES256", "EdDSA"] as const;
  if (transactionAlgorithmsRaw.some((value) => !(knownAlgorithms as readonly string[]).includes(value))) {
    throw new Error("TRANSACTION_ALGORITHMS must contain only HS256, ES256 or EdDSA");
  }
  const transactionAlgorithms: Array<"HS256" | "ES256" | "EdDSA"> =
    transactionAlgorithmsRaw.length > 0
      ? [...new Set(transactionAlgorithmsRaw)] as Array<"HS256" | "ES256" | "EdDSA">
      : [
          ...(transactionSecret ? (["HS256"] as const) : []),
          ...(transactionJwksUri !== null ? (["ES256", "EdDSA"] as const) : []),
        ];
  const transactionIssuer =
    optionalString("TRANSACTION_ISSUER") ?? "vectorsearch-client";
  const transactionAudience =
    optionalString("TRANSACTION_AUDIENCE") ?? "vectorsearch";
  const transactionClockToleranceSeconds = parseNonNegIntEnv(
    "TRANSACTION_CLOCK_TOLERANCE_SECONDS",
    30,
  );
  const transactionMaxTtlSeconds = parseIntEnv(
    "TRANSACTION_MAX_TTL_SECONDS",
    900,
    { min: 1 },
  );
  const transactionRequireBinding = parseBoolEnv(
    "TRANSACTION_REQUIRE_BINDING",
    false,
  );
  if (transactionRequireBinding && transactionEnforcement === "off") {
    throw new Error(
      "TRANSACTION_REQUIRE_BINDING=true requires TRANSACTION_ENFORCEMENT to be optional or required",
    );
  }
  const operatorReadEnabled = parseBoolEnv("OPERATOR_READ_ENABLED", false);
  if (operatorReadEnabled && transactionJwksUri === null) {
    throw new Error(
      "OPERATOR_READ_ENABLED=true requires TRANSACTION_JWKS_URI (the Runtime's public transaction keys)",
    );
  }
  const mcp2026Path = optionalString("MCP_2026_PATH") ?? "/mcp/v2026";
  if (!mcp2026Path.startsWith("/") || mcp2026Path === "/mcp") {
    throw new Error(
      "MCP_2026_PATH must be an absolute path distinct from /mcp",
    );
  }
  const mcpServiceName = optionalString("MCP_SERVICE_NAME") ?? "vectorsearch";
  const mcpServiceVersion = optionalString("MCP_SERVICE_VERSION") ?? "1.0.0";
  if (transactionEnforcement !== "off") {
    if (transactionAlgorithms.length === 0) {
      throw new Error(
        "TRANSACTION_HS256_SECRET or TRANSACTION_JWKS_URI is required when TRANSACTION_ENFORCEMENT is optional or required",
      );
    }
    if (transactionAlgorithms.includes("HS256") && !transactionSecret) {
      throw new Error("TRANSACTION_HS256_SECRET is required when TRANSACTION_ALGORITHMS accepts HS256");
    }
    if (transactionAlgorithms.some((alg) => alg !== "HS256") && transactionJwksUri === null) {
      throw new Error("TRANSACTION_JWKS_URI is required when TRANSACTION_ALGORITHMS accepts ES256 or EdDSA");
    }
  }

  // ── Enum fields ─────────────────────────────────────────────────────────────
  const quantization = parseEnumEnv(
    "QUANTIZATION",
    ["none", "binary"] as const,
    "none",
  );
  const rerankEndpoint = parseEnumEnv(
    "RERANK_ENDPOINT",
    ["embeddings", "rerank"] as const,
    "rerank",
  );
  const rerankScoreTransform = parseEnumEnv(
    "RERANK_SCORE_TRANSFORM",
    ["auto", "sigmoid", "none"] as const,
    "auto",
  );
  const rerankFallbackEndpoint = parseEnumEnv(
    "RERANK_FALLBACK_ENDPOINT",
    ["embeddings", "rerank"] as const,
    "rerank",
  );

  // ── Float fields ────────────────────────────────────────────────────────────
  const lateChunkingAlpha = parseFloatEnv("LATE_CHUNKING_ALPHA", null, {
    gt: 0,
    lt: 1,
  });

  // ── Reranking ───────────────────────────────────────────────────────────────
  const rerankUrl = resolveUrl("RERANK_URL", embedUrl);
  const rerankModel = optionalString("RERANK_MODEL");
  const rerankBatchSize = Math.min(
    256,
    Math.max(1, parseNonNegIntEnv("RERANK_BATCH_SIZE", 16)),
  );
  const rerankBatchConcurrency = Math.min(
    8,
    Math.max(1, parseNonNegIntEnv("RERANK_BATCH_CONCURRENCY", 2)),
  );
  const rerankGlobalConcurrency = Math.max(
    0,
    parseNonNegIntEnv("RERANK_GLOBAL_CONCURRENCY", 0),
  );
  const rerankInputSeparator = optionalString("RERANK_SEPARATOR") ?? "\n";
  const rerankDocumentsField =
    optionalString("RERANK_DOCUMENTS_FIELD") ?? "texts";
  const rerankApiKey = optionalString("RERANK_API_KEY");
  const rerankFallbackModel = optionalString("RERANK_FALLBACK_MODEL");
  const rerankFallbackUrl = rerankFallbackModel
    ? (optionalString("RERANK_FALLBACK_URL") ?? rerankUrl)
    : null;
  const rerankFallbackInputSeparator =
    optionalString("RERANK_FALLBACK_SEPARATOR") ?? "\n";
  const rerankFallbackDocumentsField =
    optionalString("RERANK_FALLBACK_DOCUMENTS_FIELD") ?? "texts";
  const rerankFallbackApiKey = optionalString("RERANK_FALLBACK_API_KEY");
  const rerankCascadeModel = optionalString("RERANK_CASCADE_MODEL");
  const rerankCascadeUrl = rerankCascadeModel
    ? (optionalString("RERANK_CASCADE_URL") ?? rerankUrl)
    : null;
  const rerankCascadeTopN = parseIntEnv("RERANK_CASCADE_TOP_N", 100, { max: 1000 });
  const rerankCascadeTopM = parseIntEnv("RERANK_CASCADE_TOP_M", 20, { max: 1000 });
  if (rerankCascadeModel && rerankCascadeTopM > rerankCascadeTopN) {
    throw new Error("RERANK_CASCADE_TOP_M must not exceed RERANK_CASCADE_TOP_N");
  }
  const visualEmbedUrl = optionalString("VISUAL_EMBED_URL");
  const visualEmbedDim = parseIntEnv("VISUAL_EMBED_DIM", 128, { min: 1, max: 2000 });
  const visualEmbedToken = optionalString("VISUAL_EMBED_TOKEN");
  const visualCandidates = parseIntEnv("VISUAL_CANDIDATES", 50, { min: 1, max: 1000 });
  const rerankTimeBudgetRaw = process.env["RERANK_TIME_BUDGET_MS"];
  const rerankTimeBudgetMs =
    rerankTimeBudgetRaw === undefined || rerankTimeBudgetRaw.trim() === ""
      ? null
      : parseIntEnv("RERANK_TIME_BUDGET_MS", 0, { min: 1 });
  const rerankCandidateMultiplier = parseIntEnv(
    "RERANK_CANDIDATE_MULTIPLIER",
    4,
  );
  const minRerankScoreRaw = process.env["MIN_RERANK_SCORE"];
  let minRerankScore: number | null = null;
  if (minRerankScoreRaw !== undefined && minRerankScoreRaw.trim() !== "") {
    const parsed = Number.parseFloat(minRerankScoreRaw);
    if (!Number.isFinite(parsed)) {
      throw new Error("MIN_RERANK_SCORE must be a finite number");
    }
    minRerankScore = parsed;
  }

  // ── Chunking (CHUNK_SIZE + CHUNK_OVERLAP must both be set or both absent) ──
  const chunkSizeRaw = process.env["CHUNK_SIZE"];
  const chunkOverlapRaw = process.env["CHUNK_OVERLAP"];
  let defaultChunkSize: number | null = null;
  let defaultChunkOverlap: number | null = null;

  if (chunkSizeRaw !== undefined || chunkOverlapRaw !== undefined) {
    if (chunkSizeRaw === undefined || chunkOverlapRaw === undefined) {
      throw new Error("Both CHUNK_SIZE and CHUNK_OVERLAP must be set together");
    }
    const parsedChunkSize = parseInt(chunkSizeRaw, 10);
    if (!Number.isInteger(parsedChunkSize) || parsedChunkSize <= 0)
      throw new Error("CHUNK_SIZE must be a positive integer");
    const parsedChunkOverlap = parseInt(chunkOverlapRaw, 10);
    if (!Number.isInteger(parsedChunkOverlap) || parsedChunkOverlap < 0)
      throw new Error("CHUNK_OVERLAP must be a non-negative integer");
    if (parsedChunkOverlap >= parsedChunkSize)
      throw new Error("CHUNK_OVERLAP must be less than CHUNK_SIZE");
    defaultChunkSize = parsedChunkSize;
    defaultChunkOverlap = parsedChunkOverlap;
  }

  // ── URL fallbacks for optional services ────────────────────────────────────
  const hydeUrl = resolveUrl("HYDE_URL", embedUrl);
  const hydeModel = optionalString("HYDE_MODEL");
  const hydeToken = optionalString("HYDE_TOKEN");
  const hydeCacheTtlSeconds = parseNonNegIntEnv("HYDE_CACHE_TTL_SECONDS", 600);
  const hydeTimeBudgetRaw = process.env["HYDE_TIME_BUDGET_MS"];
  const hydeTimeBudgetMs =
    hydeTimeBudgetRaw === undefined || hydeTimeBudgetRaw.trim() === ""
      ? null
      : parseIntEnv("HYDE_TIME_BUDGET_MS", 0, { min: 1 });
  const retrieveDecomposeUrl = optionalString("RETRIEVE_DECOMPOSE_URL");
  const retrieveDecomposeModel = optionalString("RETRIEVE_DECOMPOSE_MODEL");
  const retrieveDecomposeToken = optionalString("RETRIEVE_DECOMPOSE_TOKEN");
  // 0 disables the decomposition timeout entirely (see decompose-client.ts).
  const retrieveDecomposeTimeoutMs = parseNonNegIntEnv(
    "RETRIEVE_DECOMPOSE_TIMEOUT_MS",
    4_000,
  );
  const retrieveDecomposeMaxTokens = parseIntEnv(
    "RETRIEVE_DECOMPOSE_MAX_TOKENS",
    200,
  );
  if (retrieveDecomposeUrl !== null && retrieveDecomposeModel === null) {
    throw new Error(
      "RETRIEVE_DECOMPOSE_MODEL is required when RETRIEVE_DECOMPOSE_URL is set",
    );
  }
  const summaryUrl = resolveUrl("SUMMARY_URL", embedUrl);
  const summaryModel = optionalString("SUMMARY_MODEL");
  const summaryToken = optionalString("SUMMARY_TOKEN");
  const sparseUrl = resolveUrl("SPARSE_URL", embedUrl);
  const sparseModel = optionalString("SPARSE_MODEL");
  const sparseApiKey = optionalString("SPARSE_API_KEY");

  // ── Token counting (TEI /tokenize) ──────────────────────────────────────
  // Derive the tokenize URL from EMBED_URL by reusing the origin and replacing
  // the path with /tokenize (mirrors how the embedding/rerank clients derive
  // their endpoints from the same origin). Bedrock has no /tokenize endpoint,
  // so on a bedrock… EMBED_URL the derivation yields null and the counter
  // degrades to the character heuristic.
  const embedIsBedrock = embedUrl.startsWith("bedrock");
  function deriveTokenizeUrlFromEmbed(base: string): string | null {
    if (!base || base.startsWith("bedrock")) return null;
    try {
      const parsed = new URL(base);
      parsed.pathname = "/tokenize";
      parsed.search = "";
      parsed.hash = "";
      return parsed.toString();
    } catch {
      return null;
    }
  }
  const tokenizeUrl =
    optionalString("TOKENIZE_URL") ?? deriveTokenizeUrlFromEmbed(embedUrl);
  const tokenizeApiKey = optionalString("TOKENIZE_API_KEY");
  // Enabled by default, but never for Bedrock and never without a usable URL.
  const tokenizeEnabled =
    !embedIsBedrock &&
    tokenizeUrl !== null &&
    parseBoolEnv("TOKENIZE_ENABLED", true);
  const tokenizeTimeoutMs = parseNonNegIntEnv("TOKENIZE_TIMEOUT_MS", 5_000);
  const tokenizeCacheSize = parseNonNegIntEnv("TOKENIZE_CACHE_SIZE", 2_048);

  // ── OIDC login (opt-in — enabled when OIDC_ISSUER is set) ───────────────────
  const oidc = parseOidcConfig();

  // The browser BFF never derives tenant or operation scopes from the ID token
  // or request. Groups are signed by the IdP and can be narrowed further here.
  const uiBff: UiBffConfig = {
    tenantId: optionalString("UI_TENANT_ID") ?? defaultTenantId,
    scopes: [
      ...new Set(
        parseCsvEnv("UI_SCOPES")
          .flatMap((scope) => scope.split(/[\s,]+/))
          .map((scope) => scope.trim())
          .filter(Boolean),
      ),
    ],
    allowedGroups: [...new Set(parseCsvEnv("UI_ALLOWED_GROUPS"))],
    operatorGroup: optionalString("UI_OPERATOR_GROUP"),
  };

  // ── API/MCP OIDC JWT issuers (opt-in — enabled when API_OIDC_ISSUERS is set) ─
  const apiOidcIssuers = parseApiOidcIssuers();

  // ── Monitor token — web UI token login (opt-in) ──────────────────────────
  const monitorToken = optionalString("MONITOR_TOKEN");

  // `API_TOKEN_NEXT` alone also enables token auth: during a rotation the
  // old token may already have been withdrawn while the new one is set.
  const tokenConfigured = apiToken !== null || apiTokenNext !== null;
  const inferredAuthnMode =
    tokenConfigured && apiOidcIssuers.length > 0
      ? "token_or_oidc"
      : apiOidcIssuers.length > 0
        ? "oidc"
        : tokenConfigured
          ? "token"
          : "disabled";
  const authnMode = parseEnumEnv(
    "AUTHN_MODE",
    ["disabled", "token", "oidc", "token_or_oidc"] as const,
    inferredAuthnMode,
  );
  if (
    (authnMode === "token" || authnMode === "token_or_oidc") &&
    !tokenConfigured
  ) {
    throw new Error(`API_TOKEN is required when AUTHN_MODE=${authnMode}`);
  }
  if (
    (authnMode === "oidc" || authnMode === "token_or_oidc") &&
    apiOidcIssuers.length === 0
  ) {
    throw new Error(
      `API_OIDC_ISSUERS is required when AUTHN_MODE=${authnMode}`,
    );
  }
  if (tenantIsolationEnabled && authnMode === "disabled") {
    throw new Error(
      "AUTHN_MODE=disabled cannot be used with TENANT_ISOLATION_ENABLED=true because no authenticated principal can select a tenant",
    );
  }
  if (
    tenantIsolationEnabled &&
    (authnMode === "token" || authnMode === "token_or_oidc") &&
    configuredTenantId === null
  ) {
    throw new Error(
      `DEFAULT_TENANT_ID is required when AUTHN_MODE=${authnMode} and TENANT_ISOLATION_ENABLED=true`,
    );
  }

  // ── Token cost configuration (price per million tokens, USD) ──────────────
  // Defaults are *fictional comparable prices*: what a similar model would cost
  // at a commercial provider. They apply even when running local models (which
  // report no real cost) so the Activity page always shows a meaningful
  // estimate. Override any value via the matching *_TOKEN_COST env var; set to
  // 0 explicitly to disable cost estimation for a component.
  //
  // Reference points (per 1M tokens, rounded, as of 2025):
  //   dense/sparse embeddings ≈ $0.02 in  (OpenAI text-embedding-3-small class)
  //   reranker                ≈ $0.10 in  (Cohere Rerank class, token-approx)
  //   HyDE / summary LLM      ≈ $0.15 in / $0.60 out (GPT-4o-mini class)
  const embedInputTokenCost =
    parseFloatEnv("EMBED_INPUT_TOKEN_COST", 0.02) ?? 0.02;
  const embedOutputTokenCost = parseFloatEnv("EMBED_OUTPUT_TOKEN_COST", 0) ?? 0;
  const embedMaxClientBatchSize = parseNonNegIntEnv(
    "ATF_EMBED_MAX_CLIENT_BATCH_SIZE",
    0,
  );
  const embedFallbackInputTokenCost =
    parseFloatEnv("EMBED_FALLBACK_INPUT_TOKEN_COST", 0) ?? 0;
  const embedFallbackOutputTokenCost =
    parseFloatEnv("EMBED_FALLBACK_OUTPUT_TOKEN_COST", 0) ?? 0;
  const sparseInputTokenCost =
    parseFloatEnv("SPARSE_INPUT_TOKEN_COST", 0.02) ?? 0.02;
  const sparseOutputTokenCost =
    parseFloatEnv("SPARSE_OUTPUT_TOKEN_COST", 0) ?? 0;
  const rerankInputTokenCost =
    parseFloatEnv("RERANK_INPUT_TOKEN_COST", 0.1) ?? 0.1;
  const rerankOutputTokenCost =
    parseFloatEnv("RERANK_OUTPUT_TOKEN_COST", 0) ?? 0;
  const rerankFallbackInputTokenCost =
    parseFloatEnv("RERANK_FALLBACK_INPUT_TOKEN_COST", 0.1) ?? 0.1;
  const rerankFallbackOutputTokenCost =
    parseFloatEnv("RERANK_FALLBACK_OUTPUT_TOKEN_COST", 0) ?? 0;
  const hydeInputTokenCost =
    parseFloatEnv("HYDE_INPUT_TOKEN_COST", 0.15) ?? 0.15;
  const hydeOutputTokenCost =
    parseFloatEnv("HYDE_OUTPUT_TOKEN_COST", 0.6) ?? 0.6;
  const summaryInputTokenCost =
    parseFloatEnv("SUMMARY_INPUT_TOKEN_COST", 0.15) ?? 0.15;
  const summaryOutputTokenCost =
    parseFloatEnv("SUMMARY_OUTPUT_TOKEN_COST", 0.6) ?? 0.6;

  return {
    postgresUrl,
    postgresOperatorUrl,
    migrateOnStart,
    defaultCollection,
    embedUrl,
    embedModel,
    embedModelRevision,
    embedInputField,
    embedApiKey,
    embedFallbackUrl,
    embedFallbackModel,
    embedFallbackSameSpace,
    embedFallbackInputField,
    embedFallbackApiKey,
    embedExpectedDimension,
    apiToken,
    apiTokenNext,
    tls,
    tlsAllowedSpiffeIds,
    port,
    logLevel,
    tracingEnabled,
    otelExporterOtlpEndpoint,
    otelServiceName,
    defaultChunkSize,
    defaultChunkOverlap,
    rerankUrl,
    rerankModel,
    rerankApiKey,
    rerankBatchSize,
    rerankBatchConcurrency,
    rerankGlobalConcurrency,
    rerankInputSeparator,
    rerankCandidateMultiplier,
    minRerankScore,
    rerankEndpoint,
    rerankScoreTransform,
    rerankDocumentsField,
    rerankFallbackUrl,
    rerankFallbackModel,
    rerankFallbackInputSeparator,
    rerankFallbackEndpoint,
    rerankFallbackDocumentsField,
    rerankFallbackApiKey,
    rerankCascadeUrl,
    rerankCascadeModel,
    rerankCascadeTopN,
    rerankCascadeTopM,
    visualEmbedUrl,
    visualEmbedDim,
    visualEmbedToken,
    visualCandidates,
    rerankTimeBudgetMs,
    hybridSearch,
    bodyLimit,
    maxQueryChars,
    groupMaxChunksPerDocument,
    mcpPrettyJson,
    evidenceSigningKey,
    rateLimit,
    rateLimitRedisUrl,
    replicas,
    trustProxy,
    hnswEfSearch,
    hnswIterativeScan,
    hnswMaxScanTuples,
    hnswEfConstruction,
    hnswM,
    halfPrecision,
    contextPrefixSize,
    defaultFtsLanguage,
    ftsExtraLanguages,
    fetchTimeoutMs,
    statsRetentionDays,
    statsStoreRawQuery,
    statsQueryPepper,
    erasureSubjectMetadataField,
    hydeUrl,
    hydeModel,
    hydeMaxTokens,
    hydeEnableThinking,
    hydeToken,
    hydeCacheTtlSeconds,
    hydeTimeBudgetMs,
    retrieveDecomposeUrl,
    retrieveDecomposeModel,
    retrieveDecomposeToken,
    retrieveDecomposeTimeoutMs,
    retrieveDecomposeMaxTokens,
    summaryUrl,
    summaryModel,
    summaryMaxTokens,
    summaryEnableThinking,
    summaryToken,
    summaryTimeoutMs,
    summaryMaxConcurrency,
    injectionClassifierUrl,
    injectionClassifierModel,
    injectionClassifierApiKey,
    injectionClassifierTimeoutMs,
    injectionClassifierConcurrency,
    injectionScoreThreshold,
    sparseUrl,
    sparseModel,
    sparseApiKey,
    sparseVocabSize,
    tokenizeUrl,
    tokenizeApiKey,
    tokenizeEnabled,
    tokenizeTimeoutMs,
    tokenizeCacheSize,
    lateChunkingAlpha,
    rrfK,
    rrfWeightDense,
    rrfWeightFts,
    rrfFtsPartialMatch,
    rrfWeightIdentifier,
    rrfWeightSparse,
    rrfMissingZero,
    ftsRanker,
    statsFlushIntervalMs,
    streamBodyLimit,
    revisionBatchBodyLimit,
    assetStoreBackend,
    assetStoreDir,
    revisionTtlMs,
    revisionTtlSweepMs,
    sourceClaimTtlMs,
    dedupNearThreshold,
    dedupDuplicateSimilarity,
    batchWorkerEnabled,
    batchWorkerIntervalMs,
    batchWorkerBackoffMs,
    batchWorkerEmbedConcurrency,
    contextualChunkLlm,
    ftsContextualHeader,
    ftsCompoundSplit,
    contextHeaderMaxFraction,
    converter,
    semanticChunking,
    breakpointPercentile,
    chapterSplitMaxChunks,
    quantization,
    queryCacheSize,
    pgPoolMax,
    pgStatementTimeoutMs,
    oidc,
    uiBff,
    apiOidcIssuers,
    authnMode,
    authzEnabled,
    authzEnforcement,
    tenantIsolationEnabled,
    tenantRlsEnabled,
    tenantRlsRequired,
    defaultTenantId,
    apiServiceScopes,
    monitorToken: monitorToken ?? null,
    aclRequireIdentity,
    aclRequireIdentityWaiver,
    documentAclDefault,
    exposeErrorDetail,
    nodeEnv,
    transactionEnforcement,
    transactionSecret,
    transactionJwksUri,
    transactionAlgorithms,
    transactionIssuer,
    transactionAudience,
    transactionClockToleranceSeconds,
    transactionMaxTtlSeconds,
    transactionRequireBinding,
    operatorReadEnabled,
    mcp2026Path,
    mcpServiceName,
    mcpServiceVersion,
    embedInputTokenCost,
    embedOutputTokenCost,
    embedMaxClientBatchSize,
    embedFallbackInputTokenCost,
    embedFallbackOutputTokenCost,
    sparseInputTokenCost,
    sparseOutputTokenCost,
    rerankInputTokenCost,
    rerankOutputTokenCost,
    rerankFallbackInputTokenCost,
    rerankFallbackOutputTokenCost,
    hydeInputTokenCost,
    hydeOutputTokenCost,
    summaryInputTokenCost,
    summaryOutputTokenCost,
  };
}
