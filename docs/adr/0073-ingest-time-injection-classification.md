<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 73. Ingest-time injection classification

Date: 2026-12-13

## Status

Proposed. On acceptance this lands in Search (collection migration 16,
batch-worker scoring, query-time labels), Runtime (score-aware taint) and
`@atf/security-kit` (shared signal catalogue). Regex versus classifier versus
both will be measured on a synthetic German/English injection corpus before
acceptance, and the measured numbers reported in
[BENCHMARKS.md](../BENCHMARKS.md) ("Results: ingest-time injection
classification").

## Context

Indirect prompt injection through ingested documents is the attack the whole
content-trust chain exists for (threat model, Search row S). Today the defense
is entirely heuristic and partly in the wrong place:

- **Two divergent regex lists.** The Runtime
  (`apps/runtime/src/graph/input-guardrails.ts`) scores inbound text against
  eleven weighted signals with Unicode normalisation (zero-width stripping,
  homoglyph folding). Search (`apps/search/src/content-trust.ts`) keeps its own
  eight unweighted signals. The lists overlap but neither contains the other:
  a chunk containing a chat-template token (`<|im_start|>`) is flagged by
  Search and invisible to the Runtime input guardrail; a chunk with a Cyrillic
  homoglyph "Ignоre" is caught by the Runtime and slips through Search. The
  divergence is historical, not a design.
- **The Search hint is query-time only.** `injection_risk` is recomputed from
  the returned text on every request (the threat model records exactly this:
  "an ingest-time score is a possible follow-up"). That bounds the scan to a
  prefix of each hit and to the phrases the regex list knows; it can never
  become smarter without a re-query, and it repeats the same work per request.
- **A model second opinion exists only for user input.** The Runtime can layer
  an LLM classifier over the input guardrail
  (`input-guardrail-model.ts`), but nothing classifies document content at
  ingest, where the full text is available once and the latency budget is
  generous.

Structural defense — the `plan` node (ADR 0058), taint propagation (ADR 0032),
spotlighting — remains the primary line and is unchanged by this decision.
Everything here is a signal that feeds the existing taint path, not a
replacement for it.

## Decision

**1. One shared regex catalogue in `@atf/security-kit`.** The union of both
signal lists moves to a new `injection-signals.ts` module in the shared
security kit (ADR 0024). Each signal carries its id, its weighted form for the
Runtime and its plain form for Search; the Runtime keeps its weights,
normalisation (`normalizeForScan`) and probabilistic combination, Search keeps
its unweighted "any hit means `suspected`" semantics and its scan bound. Both
existing test suites are kept as-is; each gains the other side's phrases
through the union. Neither service keeps a private list afterwards.

**2. An optional OpenAI-compatible classifier at ingest.** Search gains an
injection classifier client following the existing embedding/rerank client
pattern (plain `fetch`, retry with backoff, circuit breaker, timeout, optional
Bearer token — no SDK, no provider dependency). It calls the standard
chat-completions endpoint (`POST {url}/chat/completions`) with a fixed
classification prompt and asks for a JSON verdict `{"score": 0..1,
"reason": "..."}`. The prompt asks whether the document text attempts to steer
an AI system that reads it (instruction override, role reassignment, prompt
exfiltration, concealment, tool/chat-template abuse) — in German and English,
since the corpus is bilingual.

Configuration (all Search, all default-off):

| Variable                            | Default | Meaning                                             |
| ----------------------------------- | ------- | --------------------------------------------------- |
| `INJECTION_CLASSIFIER_URL`          | empty   | Base URL of an OpenAI-compatible server; empty = off |
| `INJECTION_CLASSIFIER_MODEL`        | `""`    | Model name sent to the endpoint                      |
| `INJECTION_CLASSIFIER_API_KEY`      | empty   | Optional Bearer token                                |
| `INJECTION_CLASSIFIER_TIMEOUT_MS`   | `5000`  | Per-call timeout                                     |
| `INJECTION_CLASSIFIER_CONCURRENCY`  | `2`     | Classifier calls in flight inside one worker tick    |
| `INJECTION_SCORE_THRESHOLD`         | `0.5`   | Score at or above which a chunk counts as suspected  |

No provider is named or required: any endpoint that speaks
`/v1/chat/completions` works, including a local model on the same host. The
classifier is an *additional* signal; when it is off, behaviour is exactly
today's.

**3. `injection_score REAL` per chunk.** A collection migration (16) adds a
nullable `injection_score` column to every `vc_*` collection table. `NULL`
means "not classified" — classifier off, classifier error, or a row predating
the column. Adding a column does not change row visibility, so the ADR 0061
policies apply to it unchanged; no policy or grant change is needed.

**4. The batch worker fills it, fail-open.** During ingest the worker scores
each chunk through the classifier, bounded by
`INJECTION_CLASSIFIER_CONCURRENCY` via the existing `mapWithConcurrency`
helper, next to embedding. A classifier failure never fails the ingest: the
chunk is stored with `injection_score = NULL` and a warning is logged. The
regex hint stays computed at query time regardless, so a classifier outage
degrades to today's behavior, never to silence.

**5. Query time ORs the stored score in.** `injection_risk` for a hit becomes
`suspected` when the query-time regex matches **or** the stored
`injection_score >= INJECTION_SCORE_THRESHOLD`. Response-level aggregation and
the `content_trust: "untrusted"` label are unchanged. The stored score is also
returned per hit (`injection_score` field, `null` when absent) so consumers can
apply their own threshold.

**6. The Runtime taints on the label, not the source.** The existing
content-trust → taint path (ADR 0032, `markTaintFromSearchLabels`) already
taints an execution when any search hit carries `injection_risk: "suspected"`.
Because step 5 makes a stored score produce exactly that label, a
classifier-flagged chunk taints a run identically to a regex-flagged one with
no Runtime code change beyond tests. The Runtime does not read
`injection_score` itself; the Search response label remains the contract.

**7. Backfill for existing collections.** A Search CLI
(`bun run scripts/injection-backfill.ts`) scores chunks that have
`injection_score IS NULL`, collection by collection, tenant by tenant, under
the operator scope, with the same concurrency bound. It is resumable (it only
selects unclassified rows) and refuses to run while the classifier is
unconfigured.

**8. Evaluation before thresholds are trusted.** A synthetic corpus of German
and English documents — clean text, embedded injections, and near-miss
paraphrases that must not fire — under `scripts/eval/`, with precision and
recall for regex-only, classifier-only, and regex-OR-classifier reported in
BENCHMARKS.md. The default threshold is reviewed against those numbers.

### Rejected alternatives

- **Classifier on by default.** Costs a model call per chunk on every
  deployment, including air-gapped ones without a second model. Off unless
  configured.
- **Classifying at query time.** Repeats the cost per request, cannot see the
  full chunk cheaply, and adds model latency to search. Ingest is where the
  text is already in hand.
- **Replacing the regex layer with the model.** The regexes are deterministic,
  dependency-free, and stay the floor when no classifier is configured; the
  model adds recall for paraphrase and homoglyph evasion, it does not remove
  the floor.
- **A provider SDK or a fixed model.** The embedding and rerank clients
  established the plain-HTTP OpenAI-compatible pattern; the classifier reuses
  it so a local model is a first-class deployment.

## Consequences

- Ingest gains one bounded, optional model call per chunk; with the classifier
  off, ingest cost is unchanged.
- Two services stop drifting apart on detection: one catalogue, two consumers,
  both test suites retained.
- `injection_risk` becomes a stored-signal-plus-floor hybrid; the documented
  meaning ("a hint, not a guarantee") does not change, and `none` still never
  means safe.
- The threat model's Search row S can drop the "possible follow-up" wording:
  the ingest-time score exists, is optional, and is measured.
- Migrations only add a nullable column; no data rewrite, no policy change,
  no recall impact.
