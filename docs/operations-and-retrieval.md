# Operations and retrieval boundaries

## Production check

With `NODE_ENV=production`, `loadConfig()` and `checkProductionReadiness()` run before the
database connection and the HTTP listener start. The gate requires
`AUTHZ_ENFORCEMENT=required`, `TRANSACTION_ENFORCEMENT=required`, a transaction HMAC key of at
least 32 characters (when HS256 is accepted) or an https `TRANSACTION_JWKS_URI` (for ES256/EdDSA;
preferred, see [ADR-0035](adr/0035-asymmetric-transaction-tokens-audience-per-service.md)), a
non-empty issuer and audience, a TTL of at most 900 seconds, and — when
static credentials are used — a fixed service tenant plus the operational scopes
`vectorsearch.read`, `vectorsearch.write`, `vectorsearch.delete`, `vectorsearch.admin`,
`vectorsearch.acl.manage`, and `vectorsearch.metrics`. In production every OIDC issuer must
declare `audience` and `scopesClaim`; tenant isolation comes from `tenantClaim` or, when that
claim is absent, from the server-side `DEFAULT_TENANT_ID`. An issuer may also declare
`grantScopes` — a space- or comma-separated list appended to every verified token from that
issuer, for a machine client whose provider cannot be given the full scope set. That widens
access without the provider's knowledge, so granting at the provider stays the preferred route
and tenant isolation must remain on; see the SECURITY note on `ApiOidcIssuerConfig`. Secrets
belong exclusively in the secret manager and must never appear in logs or in readiness output.

## Transaction and hash contract

Transaction envelope v1 binds tenant, scopes, and groups as canonical sets.
An optional `sessionId` is compared only with the verified bearer's session claims
(`sid`, `session_id`); Gate's own MCP request id is never treated as an authenticated session.
Runtime omits `sessionId` for servers with `tokenExchange`, because the exchanged token does not
carry the caller's IdP session.
For the same servers, `userId` is the `sub` of the exchanged token rather than the caller's login
`sub`: the IdP mints the exchanged subject per target provider (subject mode), and Search and Gate
compare `userId` against the bearer they verify.
`actionContractHash` is the preferred 64-hex claim for the input action contract supplied by the
orchestrator. `evidenceContractHash` is accepted only as a compatible input alias. Both claims
are canonicalised to lowercase internally and in responses. When both are present they must be
identical case-insensitively; otherwise the envelope is rejected fail-closed. Responses name
this input value unambiguously as `actionContractHash`. `evidencePackHash` is a response field
only and is never a permitted envelope claim.

`verified_evidence_pack` returns response schema v2 and computes `evidencePackHash` separately:
SHA-256 over the schema, collection, query hash, temporal scope, effective retrieval parameters,
and the evidence IDs, ranks, scores, and snapshot hashes. `retrievedAt` and raw content are not
part of this reproducible hash input. The hash proves which data bytes and parameters were
delivered — not the truth, completeness, or trustworthiness of the source.
`provenance.documentVersion` (`{ label?, date?, source }`) reports the version stored with the
item's revision and is absent when none is stored. It is not part of `snapshotHash`, `evidenceId`
or `evidencePackHash`; only the optional pack signature covers it. `provenance.version` keeps its
meaning: a metadata string, else the modification time.

## Data minimisation

Search statistics store their query digest in `vs_search_stats.query_hash`: HMAC-SHA-256 with
`STATS_QUERY_PEPPER` when configured, plain SHA-256 otherwise. The legacy `query` column is
written only when `STATS_STORE_RAW_QUERY=true` and stays `NULL` by default; global migration 9
moves already-hashed legacy rows into `query_hash` and deletes rows that may still carry raw
query text. Raw queries, qrels, and evidence content must not be copied into operator logs,
metric labels, or tickets. Bound statistics retention with `STATS_RETENTION_DAYS`.

## Retrieval quality and versions

Document revisions may carry a nullable `valid_from` business timestamp. It is stored as `TIMESTAMPTZ` on every chunk; existing rows and ingests without the field use `COALESCE(valid_from, created)` as their effective start. API timestamps must be RFC 3339 date-times with an explicit timezone. `include_all_versions=false` without `valid_at` retains the legacy `is_latest` behavior; `true` without `valid_at` returns all revisions. With `valid_at`, `true` keeps all revisions introduced by that instant, while `false` deterministically selects the greatest effective start per logical document and keeps every chunk of that selected revision. No `valid_to` interval is inferred: earlier revisions remain eligible in the all-versions mode.

Collection schema 11 adds this column and the tenant/base-reference temporal index. Query timestamps remain bind parameters in dense, binary, FTS, sparse, and hybrid branches, and tenant/ACL predicates continue to apply to the final rows. Evaluation reports its normalized `valid_at`; verified evidence binds the selected temporal mode and instant into its provenance hash.

The lexical branch is PostgreSQL full-text search using `ts_rank_cd` (normalisation flag 32: rank/(rank+1))
and an OR-combined `to_tsquery`: each distinct term of the query becomes a quoted operand joined
by `|`, so a natural-language question like "Wie hoch ist die Miete im Mietvertrag" produces
lexical hits on any of its terms instead of requiring all of them (which left the branch empty
and degraded hybrid search to pure vector search). Within the lexical list, chunks that contain
every query term rank first; the remaining OR matches follow by score. This keeps precise
questions precise while natural-language questions still find partial matches.
The branch is fused via RRF with the dense
branch and an optional SPLADE `sparsevec` branch. Only ParadeDB pg_search is supported for
`FTS_RANKER=bm25`; other BM25 extensions fall back to `ts_rank_cd`. Where pg_search is detected,
the lexical branch uses `content ||| ?` (already OR semantics) with `paradedb.score(id)` instead. Because the tsquery is built from plain tokens (letters and digits), the
`websearch_to_tsquery` operators are **not** available any more: `"quoted phrases"`, `-exclusion` and
`OR` in the query text are ordinary terms, and `E-Mail` is searched as `E | Mail`. Exact matches belong
in `filter`/identifier lookups, not in the query string. A very long query ORs every distinct term, which
widens the candidate set the ranker scores; keep prompts that are pasted into the query reasonably
short, and `EXPLAIN` the lexical branch on a real collection if latency matters. "Late chunking" here means an alpha blend of chunk and whole-document embeddings,
not token-level late chunking.

`POST /evaluations/retrieval` authorises exactly `body.collection`; a differing `X-Collection`
header has no effect. Per request the limits are 100 queries, 100 qrels per query, 2,000 qrels in
total, plus string length limits. `deadline_ms` is capped at 300 seconds and `concurrency` at 8;
connection loss and deadline expiry are honoured fail-closed between upstream and database steps.
By default the same hybrid and candidate-multiplier defaults apply as in the production search
path; `hybrid`, `include_all_versions`, and `candidate_multiplier` are stated explicitly in both
the request and the result.

Qrels remain in memory. For versionable golden sets a client may send `dataset_version`, and the
response then additionally carries a deterministic `dataset.hash`. Optional `baseline` minimum
values produce a machine-readable `release_gate.passed`. Datasets and baselines must be version
controlled, reviewed, and tenant-bound outside this service. There is deliberately no new
persistent administrative data store, and no claim that the service signs golden sets.

### v2 retrieval tuning knobs

The Document Intelligence v2 index (`/v2/search`, batch worker) exposes these knobs. Change one
at a time and measure the effect with the retrieval harness in
[`scripts/eval`](../scripts/eval/README.md) (`--v2`) against a reviewed golden set.

| Knob | Env / option | Default | Trade-off |
| --- | --- | --- | --- |
| Chunk lower bound | `minChunkTokens` (batch worker) | 350 | Smaller gives more precise but less self-contained units; larger gives more context per unit and coarser hits |
| Chunk upper bound | `maxChunkTokens` (batch worker) | 500 | Caps chunks and table row groups; also the budget the contextual header fraction is measured against |
| Dense RRF weight | `RRF_WEIGHT_DENSE` | 1.0 | Higher lets semantic similarity dominate the fusion |
| Full-text weight of partial matches | `RRF_FTS_PARTIAL_MATCH` | 0.5 | Higher helps a search for one rare word among others, lower helps questions in other words than the text |
| Full-text RRF weight | `RRF_WEIGHT_FTS` | 1.0 | Higher lets lexical overlap dominate |
| Identifier RRF weight | `RRF_WEIGHT_IDENTIFIER` | 1.0 | Higher pulls units containing an exact code such as `WE-01/A` further up; the list only joins when the query carries an identifier. All three at 1.0 is the unweighted ranking |
| Candidate multiplier | `RERANK_CANDIDATE_MULTIPLIER` | 4 | Candidate pool is `limit × multiplier` before rerank, diversification and collapse fill the window; higher buys recall headroom for more compute |
| Header share | `CONTEXT_HEADER_MAX_FRACTION` | 0.15 | Share of the chunk budget the contextual header may use; higher embeds more placement, leaves less room for content |
| Contextual LLM sentence | `CONTEXTUAL_CHUNK_LLM` | `false` | Adds a model-written placement sentence per chunk; richer headers, but vectors are no longer byte-reproducible and each chunk costs a text-LLM call |
| Per-section cap | `DEFAULT_SECTION_CAP` (`rerank-context.ts`) | 3 | Maximum hits per section path *within one document* — the same `section_path` in different documents has its own budget, so identically named chapters across documents are no longer dropped. `≤ 0` disables the cap; the table/figure collapse (also per document: the same `table_id`/`figure_id` in two documents are two objects) still runs |
| Expansion budget | `budget_chars` (request) | 4000 | Character budget of small-to-big expansion; higher adds surrounding context and longer answers, `truncated` reports dropped units |

## German full-text search

The lexical (FTS) side of hybrid search uses a PostgreSQL text search configuration per
collection. `FTS_LANGUAGE` sets it for new collections and defaults to `german`: Snowball
stemming, so "Vertrag" finds "Verträge" and "Mieter" finds "Mietern". The old default
`simple` did no stemming at all. Identifier matching (article numbers, codes such as
`WE01A`) is unaffected: it has its own `simple` index.

`FTS_LANGUAGE` only applies to collections created after it was set. Switch an existing
collection, which recomputes its stored vectors in one set-based UPDATE:

```sh
bun run --filter @atf/search fts:language <collection> german
```

**Compound words.** No built-in configuration splits compounds, so "Vertrag" does not find
"Mietvertrag". That needs a Hunspell dictionary with compound rules in PostgreSQL's
`tsearch_data` directory, which the stock image does not ship. With the `.dict`/`.affix`
files of a German Hunspell dictionary installed as `de_de` (for example via a derived
PostgreSQL image), create a configuration once:

```sql
CREATE TEXT SEARCH DICTIONARY german_hunspell (
  TEMPLATE = ispell, DictFile = de_de, AffFile = de_de, StopWords = german
);
CREATE TEXT SEARCH CONFIGURATION german_compound (COPY = german);
ALTER TEXT SEARCH CONFIGURATION german_compound
  ALTER MAPPING FOR asciiword, word, hword, hword_part, hword_asciipart
  WITH german_hunspell, german_stem;
```

Then start Search with `FTS_EXTRA_LANGUAGES=german_compound` (and `FTS_LANGUAGE=german_compound`
to make it the default) and switch existing collections with `fts:language`. Startup refuses a
name in `FTS_EXTRA_LANGUAGES` that `pg_ts_config` does not contain.

## Schema, provenance, and reindex or cutover

Global schema version 2 adds `allowed_groups` and nullable provenance columns additively.
Collection schema 8 adds group ACL structures and transactionally replaces an existing sparse
index with `USING hnsw (sparse_vector sparsevec_ip_ops)`. This sparse-only rebuild does not alter
the global or dense provenance (`indexBuildVersion`, `indexAlgorithm`, `indexParameters`): known
existing values are preserved, and unknown legacy values stay `NULL`. No separate sparse
provenance is claimed. Startup migrations run under an advisory lock and abort on error. The
transactional sparse index rebuild is rollback-safe but blocking, so it must be scheduled in a
maintenance window for large collections.

New collections persist `EMBED_MODEL` and `EMBED_MODEL_REVISION` (falling back to the model
name), along with the index build version, algorithm, and parameters. Write and search requests
that contradict the recorded model or revision are rejected, which rules out a silent in-place
mix of incompatible embeddings. Legacy collections with unknown (`NULL`) provenance are not
retroactively labelled as current; they stay fail-closed until they have been reindexed into a
new collection in a controlled way.

The safe path, with no hidden in-place rebuild:

1. Create a new versioned collection and ingest it completely with the new model revision.
2. Verify ACL and tenant isolation, then run the versioned golden set against the approved
   baseline using identical retrieval parameters.
3. Pause write traffic briefly; rename the old collection to a retention name using the existing
   rename API, then rename the validated collection to the canonical name.
4. Run a smoke test, release write traffic, and delete the old collection only after the rollback
   and retention period has elapsed.

The two rename steps are not a single database transaction spanning both HTTP calls. The
maintenance window is therefore mandatory. An online atomic alias cutover would be a larger
architectural change, and this document does not pretend otherwise.

## Telemetry

`/metrics` exports HTTP request and error counters, an in-flight gauge, and a
`vectorsearch_http_request_duration_seconds` histogram with `_bucket`, `_sum`, and `_count`.
Labels use only the HTTP method, the canonical Express route, and the status class; unknown paths
are collapsed into `__unmatched__`. Prometheus label values are escaped. The endpoint requires the
dedicated `vectorsearch.metrics` scope. Do not expose it publicly.

## Incident and deployment runbook

1. For authorization or transaction incidents, block traffic, trace `executionId` and
   `invocationId` through the structured logs, and rotate the affected credentials according to
   the operator process.
2. On sparse-branch failure, check upstream and circuit-breaker status. Do not change a quality
   assumption without running an evaluation.
3. Before every production deployment, run the following from the monorepo root:
   `bun run verify:public && bun run supply-chain:check && bun run typecheck && bun run test && bun run build`.
   In addition, the exact release image and its SBOM must be scanned for known vulnerabilities in
   the deployment system.
4. PostgreSQL 18 Compose profiles mount the volume at `/pg` and set `PGDATA=/pg/18/data`. An
   existing volume from the earlier `/var/lib/postgresql/data` mount must not be started directly
   against the new layout: take a verified backup first, migrate via `pg_upgrade` or dump and
   restore into a fresh `/pg` volume, and switch over only after a restore smoke test.
