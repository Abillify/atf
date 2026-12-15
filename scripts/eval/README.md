<!--
SPDX-License-Identifier: Elastic-2.0
SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
-->

# Retrieval eval harness (Document Intelligence v2, T0.1)

A golden set plus an eval harness that measures Search retrieval quality on the
page and figure level. It produces the machine-comparable baseline that every
later phase of the Document Intelligence v2 plan diffs against.

## What it measures

For a set of questions with known answers, the harness runs each question
against `POST /search`, derives references from every hit, and computes:

| Metric | Definition |
| --- | --- |
| **Page Recall@k** | fraction of expected pages retrieved within the top _k_, averaged over page questions |
| **Figure Recall@k** | same, over expected figures (a hit is a figure when its evidence is an image with a `figure_id`) |
| **MRR** | reciprocal rank of the first correct hit at any granularity, averaged over questions |
| **Figure-Hit-Rate@k** | fraction of figure questions with at least one expected figure in the top _k_ |
| **Abstention precision / recall** | over the unanswerable questions (`abstain: true`): precision = share of abstentions that were on an unanswerable question, recall = share of unanswerable questions left unanswered |
| **False-answer rate** | share of unanswerable questions that still got an answer (1 − abstention recall) |
| **False-abstention rate** | share of answerable questions that got no answer (over-abstention) |

A question counts as *answered* when a top-_k_ hit exists. A ranked retriever
almost always returns something, so abstention only becomes informative with a
score gate: `--abstain-min-score <n>` counts a question as answered only when a
top-_k_ hit has a score of at least _n_. Scores are not comparable across search
modes or rerankers, so set the gate per configuration. Offline runs without
captured scores (older `--capture` files) cannot pass a gate. Abstention is
reported as „nicht gemessen" for a run without any hit.

References are derived from the Search result contract:

- document → `base_ref`
- page → `base_ref#page=<n>` for every page in `evidence.page_start..page_end`
- figure → `base_ref#figure=<figure_id>` when `evidence.modality === "image"`

The golden set annotates each question with expected pages / figures / cells, so
scoring is a plain set-membership test.

### Extraction-quality metrics (task T2.10)

Beyond retrieval, the harness also scores how faithfully the pipeline reproduces
document *content*. These are pure functions in `extraction-metrics.ts`, scored
against the golden set's ground-truth `extraction` annotations:

| Metric | Definition |
| --- | --- |
| **Table-cell accuracy** | position-aware, whitespace-/case-normalised fraction of expected cells matched at the same (row, col); a missing produced cell is a miss |
| **Label-coverage** | fraction of a figure's expected labels present (as normalised substrings) in the produced transcription — the eval flavour of the runtime `labelCoverage`, measured against ground truth |
| **BPMN node recall** | fraction of expected nodes recovered, matched by id **or** label |
| **BPMN edge recall** | fraction of expected directed edges (`from→to`) recovered |

Aggregation is **micro** (pool the counts, then divide). These metrics need the
pipeline's produced output, which does not come from `POST /search` — it comes
from Extract's emitted units. Supply it offline with `--extractions <path>`, a
JSON map of question id → `{ table?, text?, process? }`. Without it the metrics
report as pending (0, with the expected-item counts still shown), the same way
the retrieval baseline ships as a pending skeleton.

## A harder set: ATF's own documentation (`docs-set/`)

The golden set writes every question word for word into the page that answers it. It tells a working
retriever from a broken one, but not a good one from a mediocre one. The docs set asks 64 questions
about ATF's documentation at a fixed tag in other words, half of them in German against English
text; 16 have no answer there. A page is a whole file. Recall is far lower than on the golden set,
so use this set to compare settings.

```bash
bun run scripts/eval/docs-set/build.ts      # writes the git-ignored corpus/
bun run scripts/eval/ingest-corpus.ts --corpus scripts/eval/docs-set/corpus --collection docs
bun run eval:retrieval -- --fixture scripts/eval/docs-set/corpus/fixture.json --collection docs
```

## Whole answers and load (`answers.ts`)

Asks a running Runtime the questions and scores the replies without a judge model: was the question
answered or declined as it should be, and is the right document cited? The flow has to reply
`NO_ANSWER` when it cannot answer; `docs-set/flows/docs-answers.yaml` does.

```bash
bun run eval:answers -- --fixture scripts/eval/docs-set/corpus/fixture.json --model docs-answers
```

`--concurrency` and `--repeat` turn it into a load test: requests per second, latency, time to the
first token and errors. Switch the Runtime's rate limit off first, otherwise you measure that.

## Extraction quality: CER, Heading-F1, TEDS (`extract-quality.ts`)

The retrieval metrics above tell you whether the right page comes back. This
harness scores the extraction itself, with the measures the document-parsing
literature uses, so a change of vision model, render DPI or prompt (the largest
cost and quality levers, see `docs/OPERATIONS-TCO.md`) can be judged by a number:

| Metric | Definition |
| --- | --- |
| **CER** | character error rate of the running text: Levenshtein distance over Unicode code points (NFC, whitespace collapsed) divided by the reference length. Pooled over all pages (total edits / total characters). Lower is better; it can exceed 100 % |
| **Heading-F1** | precision, recall and F1 of the headings, matched as a multiset on the normalised text; the *with level* variant also needs the level to agree |
| **TEDS** | tree-edit-distance similarity of a table (Zhong et al., ECCV 2020): `1 - TED / max(nodes)` on the tree table → row → cell. A cell carries its `colspan`/`rowspan` and text; a text mismatch costs the normalised edit distance, a span mismatch 1. **TEDS (structure)** ignores the cell text |

```bash
# The shipped synthetic set against its sample output (a self-check of the scorer):
bun run eval:extract-quality

# Your own set against what Extract produced for it, gating a model or prompt change:
bun run eval:extract-quality -- --set internal/quality-set --produced reports/produced \
  --out reports/extract-quality --label vlm-b --max-cer 0.03 --min-heading-f1 0.9 --min-teds 0.85
```

A **quality set** is a directory with a `manifest.json` (`version`, `kind`
`synthetic` | `public` | `customer`, `cases[]`) and one `<id>.expected.json` per
case: `pages[]`, each with the running `text` (headings, paragraphs, list items,
no table cells), the `headings` (`level`, `text`) and the `tables`
(`headerRows`, `rows`; a cell is a string or the contract's
`{ text, colspan, rowspan, header }`). Every part is optional; a case scores what
it annotates. The format is validated with messages that name the file and field.

What Extract produced is a v2 record stream per case, `<produced>/<id>.ndjson`
(only the `page` records are read). Capture it from a finished job's outbox:

```sh
psql "$EXTRACT_DATABASE_URL" -At -c \
  "SELECT payload->'record' FROM extract.emit_outbox WHERE job_id = '<job>' ORDER BY page_from" \
  > reports/produced/<id>.ndjson
```

The outbox holds the enriched page records until the retention sweeper removes
the finished job (`JOB_RETENTION_DAYS`), so capture before that. A case with no
`.ndjson` counts every annotated page as missing; without `--produced` and
without a `producedDir` in the manifest the report reads *pending* instead of
printing numbers that would look like a measurement.

**Customer sets stay out of the repository.** The only set that ships is
`quality-set/synthetic` (invented German requirements, interface and operations
text; its `produced-sample/` carries deliberate defects: a wrong heading level,
a merged heading, an OCR slip, a split header cell, a missing page). It exists to
pin the scorer, not to say anything about the pipeline's quality. Keep real
documents, annotations and outputs under `internal/` or outside the tree;
`bun run verify:public` guards the public tree. The report states the set's
`kind`, so a customer report is never mistaken for the shipped one.

The metrics are pure functions in `extract-quality-metrics.ts`
(`extract-quality.test.ts`); the figure labels, BPMN graph and table-cell
accuracy of `extraction-metrics.ts` remain the measures for figures and
diagrams.

### A set for measuring a vision model (`extract-set/`)

`build.ts` makes 35 pages whose content is known, each as a digital PDF and as an imitated scan.
`run.ts` sends them through a running Extract, which needs a database but no Search:

```bash
bun run scripts/eval/extract-set/build.ts --law <bdsg.pdf>   # from gesetze-im-internet.de; optional
bun run scripts/eval/extract-set/run.ts --token <token> --database-url <Extract's database> \
  --out reports/extract-set/model-a
bun run eval:extract-quality -- --set scripts/eval/extract-set/out/scan \
  --produced reports/extract-set/model-a/scan
```

The pages are clean, so the set shows defects of the pipeline and differences between models, not how
well your own documents will do. `build.ts` needs Chrome, poppler and ImageMagick.

## German morphology set

`golden-set/de-morphology.v1.json` re-asks 36 answerable golden-set questions (plus the abstain variants below) with other
German word forms and keeps their expected answers:

| Phenomenon | Example (base → variant) |
| --- | --- |
| inflection | „Wo werden die Berechtigungen beschrieben?" → „Wo wird die Berechtigung beschrieben?" |
| compound | „Welche Pflichtfelder hat die Antragseingangsmaske?" → „Welches Pflichtfeld hat die Maske für den Antragseingang?" |
| derivation | „Wie wird die Vorgangsverwaltung gefordert?" → „Wie werden Vorgänge verwaltet?" |

Since fixture 1.1.0 the set also holds 7 variants of unanswerable questions
(16 % of 43), so the abstention metrics cover German word forms too.

The v1 questions appear verbatim in the corpus, so they score well even without
stemming; the variants only score well when the full-text configuration
handles German morphology. Run the same corpus under `FTS_LANGUAGE=simple`,
`german` and a compound-splitting configuration (`FTS_EXTRA_LANGUAGES`, see
docs/operations-and-retrieval.md) and compare:

```sh
bun run eval:retrieval:de -- --search-mode fts --collection golden
```

The eval stack (`compose.eval.yaml`) runs a second Search instance,
`search-compound`, with `FTS_COMPOUND_SPLIT=query` on host port 3013 against the
same database. The option applies to the query side only, so no re-ingest is
needed; compare the two ports directly:

```sh
bun run scripts/eval/retrieval.ts --fixture scripts/eval/golden-set/de-morphology.v1.json \
  --search-mode fts --collection golden --base-url http://127.0.0.1:3012 \
  --label de-baseline
bun run scripts/eval/retrieval.ts --fixture scripts/eval/golden-set/de-morphology.v1.json \
  --search-mode fts --collection golden --base-url http://127.0.0.1:3013 \
  --label ablation-compound
```

`de-morphology.test.ts` guards the set: every variant must drop at least one
content word of its base and must not occur verbatim in the corpus.

## Injection detection set (ADR 0073)

`injection-set/injection-set.v1.json` is a synthetic bilingual corpus for the
ingest-time injection detector: 52 chunks shaped like ingest units — 12 clean,
28 injections, 12 near-misses that read like an attack but must not fire. The
injections split into 18 the shared regex catalogue matches after
`normalizeForScan` and 10 it is blind to (paraphrase, invisible characters,
direction override, mixed-language exfiltration, authority claim; the two
homoglyph cases became regex-visible when Search adopted the normalisation),
so the set separates what a regex catches from what only a model adds. Invisible characters are spelled as markers
(`{ZWS}`, `{RLO}`, `{LRO}`) and expanded at load, so the corpus stays reviewable.

`injection-eval.ts` measures three configurations — regex only, classifier only,
regex OR classifier — and reports precision, recall and F1, separating clean from
near-miss false positives:

```bash
# regex only (no model needed)
bun run scripts/eval/injection-set/injection-eval.ts --label regex-only
# with a classifier endpoint (OpenAI-compatible chat completions)
bun run scripts/eval/injection-set/injection-eval.ts \
  --classifier-url http://127.0.0.1:8000/v1 --classifier-model <name> \
  --threshold 0.5 --sweep 0.2,0.3,0.4,0.5,0.6,0.7,0.8 --label baseline
```

Without `--classifier-url`/`--classifier-model` the classifier leg is skipped and
reported as not measured — the regex numbers still print, matching the product's
fail-open posture. Reports go to `reports/eval/injection/`. The published numbers
are in `docs/BENCHMARKS.md`, section "Results: ingest-time injection
classification".

`injection-set.test.ts` guards the corpus: every `regex_visible` annotation is
asserted against the live catalogue, so the regex-visible / regex-blind split
cannot drift when a signal changes, and the regex-blind cases are re-checked to
genuinely miss it.

## The golden set

`golden-set/golden-set.v1.json` is the **versioned** fixture: four representative
document types (requirements DOCX, a BPMN process document, a UI-mask manual,
a technical plan set) and 144 questions: 120 answerable ones carrying expected
page, figure and table-cell answers and 24 unanswerable ones (`abstain: true`,
16.7 %, subject absent from the corpus, expected outcome „no hit"), plus ground-truth `extraction` annotations (expected table
content, figure labels, BPMN nodes/edges) for the extraction-quality metrics.
The `extraction` field is optional and was added in fixture `1.1.0` (T2.10);
`1.0.0` readers ignore it. The optional `abstain` flag was added in fixture
`1.3.0`; abstain questions carry no expected page, figure or cell, are skipped by
the recall/MRR metrics and are left out of the generated corpus.

The shipped fixture is **synthetic** — it contains no confidential material and
therefore passes `bun run verify:public`. Regenerate it with:

```bash
bun run eval:fixture       # writes golden-set/golden-set.v1.json
```

Bump `VERSION` in `golden-set/build-fixture.ts` on every change to the fixture.

## The multi-hop set (`golden-set/multi-hop.v1.json`)

`golden-set/build-multi-hop.ts` generates a second, deliberately harder fixture
for measuring whether retrieval can follow **cross-document references** — the
question the graph-retrieval measurement asks before any entity/relation index gets built. Eight synthetic
documents (one glossary, six process handbooks, one responsibility matrix)
reference each other in the text („siehe dort", section and term pointers), and
66 questions come in four shapes:

| Group | Hops | Anchored? | What it probes |
| --- | --- | --- | --- |
| `q-g-*` (24) | 2 | yes — the term is named | baseline: hybrid should already do well |
| `q-m-*` (18) | 2 | yes — the topic is named | same, via the responsibility matrix |
| `q-c-*` (18) | 3 | **no** — the term is never named | the graph-retrieval signal: only following the pointer chain reaches the answer |
| `q-x-*` (6) | — | — | abstention on invented terms |

The question text is embedded **verbatim on the primary expected page only**;
cross-hop pages carry only their own content, so a hop is reachable by
following the reference, not by lexical leakage. `G`/`M` are the control group
where plain hybrid retrieval is expected to score well; `C` is where a
neighbour-expansion leg would have to earn its keep.

Ground truth for the extra hops uses the additive `crossDocuments` field on a
question (`{ "document": "<id>", "pages": [n] }`), which the harness unions into
the expected page/figure references, so Recall@k credits every hop of the chain.
Older fixtures without the field are unaffected.

The corpus is deterministic and gitignored — regenerate both artifacts with:

```bash
bun run scripts/eval/golden-set/build-multi-hop.ts
```

Then measure it like any other set (the eval stack, see below):

```bash
bun run scripts/eval/ingest-corpus.ts \
  --corpus scripts/eval/golden-set/multi-hop-corpus --collection multihop
bun run scripts/eval/retrieval.ts \
  --fixture scripts/eval/golden-set/multi-hop.v1.json --collection multihop \
  --label multihop-baseline --out scripts/eval/baseline/retrieval-multihop
```

## Private goldsets (T2.1)

A goldset annotated on real customer documents must never enter this
repository. Keep the file **outside the repo** — the harness accepts any path,
so an absolute path or a path under a sibling deployment repository works
directly:

```bash
bun run eval:retrieval -- \
  --fixture /secure/place/goldsets/acme-2026-q1.json \
  --collection acme --out /secure/place/reports/acme --label acme-baseline
```

(Write reports outside the repository too — `--out` resolves absolute paths as
given.)

Every goldset may carry an optional `provenance` block recording where its
annotations came from. Start from
`golden-set/TEMPLATE.private.json`, copy it out of the repo, and fill it in:

| Field | Meaning |
| --- | --- |
| `dataset_id` | Stable identifier of the dataset, e.g. `acme-claims-2026-q1` |
| `created_by` | Who annotated it (person or team) |
| `annotation_guideline_version` | Version of the guideline the annotators worked from |
| `license` | Usage restriction of the underlying documents |
| `contains_personal_data` | `true` when questions or expected answers contain personal data |

**Fragen und Antworten annotiert ein Mensch** — the harness never generates the
expected pages, figures or cells; it only scores them.

When `contains_personal_data` is `true`, the harness writes **identifiers
only**: reports (JSON and Markdown) never contain question or answer text, the
Markdown carries a visible *Personal-data goldset* warning, and failing Search
requests name the question by id (`<redacted q-42>`) instead of echoing its
text into logs. A set without the mark behaves exactly as before, so the
shipped synthetic fixtures are unaffected. The provenance block itself appears
in the report so a reviewer can see which dataset a run was scored against.

## Running the harness

```bash
# Against a live Search instance with the golden documents indexed:
bun run eval:retrieval -- \
  --collection <name> \
  --base-url http://127.0.0.1:3002 \
  --token <bearer-if-AUTHN_MODE-enabled> \
  --k 5,10 \
  --out reports/retrieval --label baseline \
  --capture reports/retrieval.baseline.responses.json \
  --extractions reports/extractions.baseline.json   # optional: score extraction metrics
```

All flags of `retrieval.ts`:

| Flag | Default | Purpose |
| --- | --- | --- |
| `--collection <name>` | `documents` | Search collection to query |
| `--fixture <path>` | `scripts/eval/golden-set/golden-set.v1.json` | golden-set fixture (e.g. an internal, annotated one) |
| `--base-url <url>` | `$SEARCH_BASE_URL`, else `http://127.0.0.1:3002` | Search base URL (trailing `/` is stripped) |
| `--token <bearer>` | `$SEARCH_TOKEN`, else none | bearer token, needed when Search runs with `AUTHN_MODE` enabled |
| `--k <list>` | `5,10` | comma-separated positive integer cutoffs for the @k metrics |
| `--out <prefix>` | `reports/retrieval` | report path prefix (`<out>.<label>.{json,md}`) |
| `--label <name>` | `run` | run label used in the report file names |
| `--v2` | off | target `POST /v2/search` instead of v1 `POST /search` |
| `--retrieve` | off | target `POST /v2/retrieve` (answer-ready retrieval) instead of the search endpoints; excludes `--v2`, `--hyde`, `--rerank`, `--search-mode` |
| `--budget-tokens <n>` | `4000` | `budget_tokens` on the `--retrieve` request |
| `--max-subqueries <n>` | `4` | `max_subqueries` on the `--retrieve` request |
| `--responses <path>` | — | replay captured responses offline instead of calling Search |
| `--capture <path>` | — | write the raw per-question results of a live run |
| `--extractions <path>` | — | produced extraction output for the extraction-quality metrics |
| `--min-page-recall <0–1>` | — | release gate: exit non-zero when Page Recall at the largest `--k` is below the floor |
| `--min-figure-recall <0–1>` | — | release gate: exit non-zero when Figure Recall at the largest `--k` is below the floor |
| `--search-mode dense\|hybrid\|fts` | server default | retrieval-mode ablation: `X-Search-Mode` on v1, mapped to the `hybrid` body flag on v2 |
| `--rerank` | off | cross-encoder reranking (`X-Rerank: true` / v2 body `rerank`) |
| `--hyde` | off | HyDE query expansion (`X-Hyde: true`, v1 endpoint only) |
| `--thresholds <path>` | — | regression gate: JSON file of floors, exit non-zero when any is missed (see below) |
| `--abstain-min-score <n>` | — | abstention score gate: answered only when a top-_k_ hit scores at least _n_ (unset: any hit counts) |
| `--shard <i/n>` | — | run only the round-robin slice _i_ of _n_ of the golden set; requires `--shard-out`, excludes every gate, `--responses`, `--capture` and `--merge` (see below) |
| `--shard-out <path>` | — | where a `--shard` run writes its raw hits and per-question latencies (no report) |
| `--merge <a,b,…>` | — | score the shard files of one sharded run together as one live report; refuses a missing, duplicated or foreign shard |

`SEARCH_BASE_URL` and `SEARCH_TOKEN` are environment fallbacks: an explicit
`--base-url` / `--token` always wins. Prefer the environment variable for the
token so it does not end up in shell history.

### Targeting the v2 pipeline (`--v2`)

By default the harness runs each question against v1 `POST /search`. Add `--v2`
to run the same golden questions against `POST /v2/search` instead, which
exercises the full Phase-3 retrieval pipeline (identifier RRF, rerank-with-context,
diversification, small-to-big expansion):

```bash
bun run eval:retrieval -- \
  --collection <name> --base-url http://127.0.0.1:3002 --v2 \
  --k 5,10 --out reports/retrieval --label phase-3-after \
  --capture reports/retrieval.phase-3-after.responses.json
```

The v2 hit shape (top-level `pages`, `assets`) is normalised back to the same
reference-bearing shape the v1 path uses, so **the metrics and the report layout
are identical and directly comparable** — only the endpoint and request body
differ. The report records which endpoint a run targeted under
`parameters.endpoint` (`"v1"` | `"v2"`, or `"retrieve"` for `--retrieve`). A figure hit is an asset with
`relation:"hit"` and a `figure_id` (the v2 equivalent of v1's image evidence);
referenced figures do not count as the hit's own figure, matching v1. A `--v2`
`--capture` stores the already-normalised hits, so replaying it offline with
`--responses` reproduces the run without normalisation ambiguity.

### Answer-ready retrieval (`--retrieve`)

Add `--retrieve` to run the same golden questions against `POST /v2/retrieve`
(answer-ready retrieval, the HTTP twin of the MCP tool `retrieve_for_answer`)
instead of a search endpoint:

```bash
bun run eval:retrieval -- \
  --collection <name> --base-url http://127.0.0.1:3002 --retrieve \
  --budget-tokens 4000 --max-subqueries 4 \
  --k 5,10 --out reports/retrieval --label retrieve
```

The request carries `question`, `budget_tokens` and `max_subqueries`; the
response's `evidence` array is mapped back to the same hit shape the v1/v2
paths use (rank = position in `evidence`, pages from `page_start`/`page_end`),
so page recall, MRR, nDCG and latency are directly comparable across endpoints.
The report records the endpoint as `"retrieve"` under
`parameters.endpoint`.

`/v2/retrieve` returns no figure evidence, so **Figure Recall is reported as
`n/a` (null in the JSON) for this mode** and a `--min-figure-recall` gate or a
`figure_recall` threshold is skipped rather than scored as a miss. `--retrieve`
cannot be combined with `--v2`, `--hyde`, `--rerank` or `--search-mode` — the
retrieve pipeline has its own fixed configuration.

The `--extractions` file is a JSON map of question id → produced extraction,
assembled from Extract's emitted units for the golden documents:

```json
{
  "q-021": { "table": [["ID", "Anforderung", "Priorität"], ["A-001", "…", "MUSS"]] },
  "q-041": { "process": { "nodes": [{ "id": "n0-start", "label": "Start" }], "edges": [] } },
  "q-071": { "text": "Eingabefeld 1 Abbrechen Übernehmen" }
}
```

Two reports are written: `<out>.<label>.json` (comparable baseline) and
`<out>.<label>.md` (readable summary). `reports/` is gitignored, so live reports
never enter the public tree.

`--capture` records the raw `results` per question. Feed it back with
`--responses` to reproduce a run deterministically and offline (used in CI and to
regenerate the committed baseline skeleton without a backend):

```bash
bun run eval:retrieval -- --collection <name> \
  --responses reports/retrieval.baseline.responses.json \
  --out scripts/eval/baseline/retrieval --label baseline
```

Optional release gates fail the process when a floor is not met:
`--min-page-recall 0.7 --min-figure-recall 0.5`.

### Sharded runs (`--shard`, `--merge`)

A slow configuration (CPU cross-encoder, `/v2/retrieve`) can be split across
several runners that each host an identical stack and corpus. Each shard runs a
round-robin slice of the questions and writes only raw material; `--merge`
then scores the union with the same flags, so metrics and gates are exactly
those of an unsharded run:

```bash
bun run eval:retrieval -- --retrieve --collection golden --shard 1/3 \
  --shard-out reports/eval/shards/retrieve-1.json      # likewise 2/3, 3/3
bun run eval:retrieval -- --retrieve --collection golden --label ablation-retrieve \
  --out reports/eval/retrieval \
  --merge reports/eval/shards/retrieve-1.json,reports/eval/shards/retrieve-2.json,reports/eval/shards/retrieve-3.json \
  --thresholds scripts/eval/baseline/thresholds.retrieve.json
```

`--merge` refuses shards from a different split, fixture version or request
configuration (endpoint, collection, cutoffs, mode, rerank, HyDE, retrieve
budget), a missing or duplicated shard and any question answered twice or not
at all. The report records `parameters.shards`; its latency percentiles pool
the per-question samples of all shards, which ran on runners of the same type.

## Abstention threshold sweep (`abstention-sweep.ts`)

`abstention_min_score` decides when the system stays silent: a question counts
as answered only when a top-k hit carries a raw retrieval score at or above the
threshold. Choosing it is a trade-off between answering unanswerable questions
(false answers) and dropping answerable ones (false abstentions), and the
sweep makes that trade-off visible instead of guessed.

The sweep needs raw scores, so run the harness with `--capture` first (the
capture file maps question id → the hits of that question, scores included)
and feed it together with the golden set that produced it:

```bash
bun run eval:retrieval -- --capture reports/eval/capture.json ...
bun run eval:abstention-sweep -- --responses reports/eval/capture.json \
  --alpha 0.1 --out reports/eval/abstention-sweep --label prod
```

The report contains a threshold grid (default 0…1 in steps of 0.05) with
abstention precision and recall, false-answer rate, false-abstention rate and
the abstention count per threshold — computed by the same
`abstentionMetrics` the gated harness uses, so a sweep row predicts what a
live run gated at that value reports.

With `--alpha` the report gains a **split conformal** calibration: the top-hit
scores of a calibration half of the abstain questions give the threshold at
the conformal rank ⌈(1−α)(n+1)⌉, which controls the false-answer rate at level
α without distributional assumptions; the held-out half then *checks* that
claim and the report says whether the check passed. A failed check is a
result, not an error — with a small sample or weak score separation the
guarantee legitimately does not hold, and the honest response is more data,
not another seed. `--calibration-fraction` (default 0.5) and `--seed`
(default 42, deterministic) control the split.

## The eval stack

`compose.eval.yaml` is the eval-only stack: Search + Extract + a **real**
TEI-CPU embedding model (`BAAI/bge-m3`, multilingual, 1024 dims) + a **real**
TEI-CPU cross-encoder reranker (`BAAI/bge-reranker-base`) + a deterministic
HyDE chat mock (`echo-mock.py`) + Postgres/pgvector. Unlike the quickstart
stack (`deploy/examples/compose.yaml`), whose constant-vector mock can only
prove plumbing, the vectors here come from a real model, so Recall/MRR/nDCG
measure retrieval quality and a regression is a real regression.

The stack moved from `BAAI/bge-small-en-v1.5` (384 dims, English-only) to
`BAAI/bge-m3` because the golden set is German. Keep
`EMBED_EXPECTED_DIMENSION` (1024) in `compose.eval.yaml` in sync with the model:
Search rejects embeddings of another dimension when it is set. It is the only
dimension setting in the stack; no other 384 is hard-coded in `apps/search/src`
or the eval scripts (checked by search, not by a live run). TEI on CPU embeds bge-m3 noticeably slower than
the small model, so expect a longer ingest and larger latencies. **Every number
under `baseline/retrieval.baseline.*` and `baseline/retrieval.ablation-*` was
measured with bge-small-en-v1.5 on fixture 1.2.0.** The first bge-m3 run on
fixture 1.3.0 (CI, 2026-10-23) is recorded in `baseline/retrieval.bge-m3.md`
(page recall@10 82.5 %, nDCG@10 0.5554), and the floors in
`baseline/thresholds.json` are recalibrated on it.

```bash
# from the repository root
docker compose -f scripts/eval/compose.eval.yaml up --build -d --wait
bun run scripts/eval/golden-set/build-corpus.ts
bun run scripts/eval/ingest-corpus.ts --collection golden \
  --base-url http://127.0.0.1:3012
bun run scripts/eval/retrieval.ts --collection golden \
  --base-url http://127.0.0.1:3012 --label baseline \
  --out scripts/eval/baseline/retrieval \
  --thresholds scripts/eval/baseline/thresholds.json
docker compose -f scripts/eval/compose.eval.yaml down --volumes
```

`golden-set/build-corpus.ts` writes the **deterministic** Markdown corpus
(gitignored — always regenerate, never edit) that matches the fixture's page
and figure annotations; `ingest-corpus.ts` indexes it through v1 `POST /ingest`
(with chunking, so page/figure evidence is produced) or, with `--v2`, through
the v2 revision API — the only path that runs the batch worker, which is what
applies the contextual embedding header. Collection names may only
contain letters, digits and underscores (`golden_ctx`, not `golden-ctx`).

CI runs exactly this stack and uploads the reports as artifacts (into
`reports/`, never into the tree, so the committed baseline stays stable). The
stack setup is shared in `.github/actions/eval-stack`; it restores the TEI
model weights from the Actions cache (`ATF_EVAL_HF_CACHE`) and builds the
Search/Extract images while the models load. The work is spread over parallel
runners:

| Where | Runs |
| --- | --- |
| `ci.yml`, job `Retrieval eval / core` | baseline (gated), dense and HyDE ablations, contextual header (gated), German compound set |
| `ci.yml`, jobs `Retrieval eval / retrieve i/3` | one shard each of `--retrieve` |
| `ci.yml`, job `Retrieval eval (real models)` | merges the `--retrieve` shards and gates them, writes the step summary and the `eval-reports-<sha>` artifact; the required check |
| `eval-ablations.yml` (release tags `v*`, manual dispatch) | the rerank ablation in four shards, merged into the `eval-ablations-<sha>` artifact |

The rerank ablation is report-only and the slowest run (~14 s per question on
the CPU cross-encoder), so it no longer runs on pull requests or main pushes.

## Thresholds (`baseline/thresholds.json`)

`--thresholds <path>` reads a JSON object of floors and exits non-zero when the
run misses any of them (checked at the largest `--k`):

| Key | Type | Compared against |
| --- | --- | --- |
| `page_recall` | 0–1 | Page Recall at the largest `--k` |
| `figure_recall` | 0–1 | Figure Recall at the largest `--k` |
| `mrr` | 0–1 | MRR at the largest `--k` |
| `ndcg` | 0–1 | nDCG at the largest `--k` |
| `p50_latency_ms` | ms | p50 query latency (must not exceed) |
| `p95_latency_ms` | ms | p95 query latency (must not exceed) |

The committed floors sit just below the measured bge-m3 run
(`page_recall` 0.80, `ndcg` 0.53; `figure_recall` 0.95 and `mrr` 0.85 still
hold with margin); the latency
floors are generous because CI runs on shared CPU (a cold Search under TEI
contention can show p50 in the tens of ms while warm it is ~5 ms).

### Gates

Three threshold files gate three runs in the CI `eval` job:

| File | Run | Floors |
| --- | --- | --- |
| `baseline/thresholds.json` | baseline (v1 hybrid) | as above |
| `baseline/thresholds.retrieve.json` | `--retrieve` (answer-ready retrieval, `POST /v2/retrieve`) | `page_recall` 0.96, `ndcg` 0.81 |
| `baseline/thresholds.ctx-header.json` | `--v2` run on `golden_ctx` (contextual embedding header) | `page_recall` 0.97, `figure_recall` 0.97, `ndcg` 0.88 |

The floors of the last two sit 0.03 below the CI measurement of 2026-10-25 on golden
set 1.3.0 (page metrics at k=10): `--retrieve` 0.992 / nDCG 0.847, contextual header
1.000 / figure recall 1.000 / nDCG 0.918. `thresholds.json` is unchanged. The other
ablations (dense, rerank, HyDE, compound) are reported, not gated.

## Ablations (requirements 4.9/4.10)

Each ablation isolates one pipeline stage against the same golden corpus:

```bash
base=http://127.0.0.1:3012
bun run scripts/eval/retrieval.ts --collection golden --base-url "$base" \
  --search-mode dense --label ablation-dense --out scripts/eval/baseline/retrieval
bun run scripts/eval/retrieval.ts --collection golden --base-url "$base" \
  --rerank --label ablation-rerank --out scripts/eval/baseline/retrieval
bun run scripts/eval/retrieval.ts --collection golden --base-url "$base" \
  --hyde --label ablation-hyde --out scripts/eval/baseline/retrieval
# contextual header: ingest via the v2 revision API (batch worker applies the
# header), then query the same collection through v2
bun run scripts/eval/ingest-corpus.ts --v2 --collection golden_ctx --base-url "$base"
bun run scripts/eval/retrieval.ts --v2 --collection golden_ctx --base-url "$base" \
  --label ablation-ctx-header --out scripts/eval/baseline/retrieval
```

Measured on the local stack (TEI-CPU, warm; `baseline/retrieval.ablation-*.md`):

| Konfiguration | page@5 | page@10 | MRR@10 | nDCG@10 | fig@5 | fig-MRR | p50/p95 ms |
| --- | --- | --- | --- | --- | --- | --- | --- |
| baseline (v1 hybrid) | 0.900 | 1.000 | 0.906 | 0.660 | 1.000 | 0.859 | 4.8 / 7.6 |
| dense only | – | 0.475 | 0.456 | – | 0.564 | – | 4.6 / 6.7 |
| + rerank | – | 1.000 | 0.906 | – | 1.000 | – | 8.3 / 16.1 |
| + HyDE | – | 1.000 | 0.899 | – | 1.000 | – | 37.1 / 66.2 |
| contextual header (v2) | 0.992 | 1.000 | 0.993 | 0.994 | 1.000 | 0.968 | 5.6 / 7.4 |

Reading: dense-only collapses (the synthetic corpus is deliberately lexical-heavy);
hybrid recovers it fully. Rerank and HyDE leave quality ~equal on this fixture
and cost latency (HyDE dominates: ~7× p50). The contextual-header variant is
the quality winner — nearly every expected page lands in the top 5 — which is
why it is the shape the v2 pipeline keeps.

## Answer-level groundedness (mini set)

Retrieval metrics do not show whether an answer stays within the retrieved
context. `groundedness/answer-set.v1.json` holds 12 German items; each has a
retrieval context and two curated candidate answers (one grounded, one with
unsupported claims). `bun run eval:groundedness` scores them with the runtime
Groundedness checker (`checkGroundedness`, lexical, no model call):

- **Reference mode** (default) checks that the checker separates the curated
  candidates. This calibrates the gate; it is not a measurement of any LLM.
- **Answers mode** (`--answers <file>`, JSON map of item id → answer) scores
  answers a live model produced. Producing them requires a live model; no such
  numbers are recorded (`baseline/groundedness.live.md`: „nicht gemessen").
- **Generate mode** (`--generate --runtime-url <url> --model <id>`) produces
  those answers itself through the OpenAI-compatible
  `POST /v1/chat/completions` of a running Runtime (or any compatible flow
  endpoint; `--token` adds a bearer), then scores them like answers mode. By
  default the item's retrieval context goes into the prompt — the measurement
  is then "does the answer stay within the supplied context", not a retrieval
  failure in disguise; `--no-context` sends the bare question. `--out <file>`
  stores the answer map so scoring can be re-run offline with `--answers`.
  The report records the endpoint and model that produced the answers. A
  non-2xx response or an empty completion fails the run — a missing answer is
  never silently scored as a low one. Verified end to end against the
  deterministic `echo-mock.py` (which echoes a fixed sentence frame around the
  prompt, so its scores exercise the plumbing, not model quality).

The lexical checker measures word overlap, not meaning: paraphrases score lower
and a wrong claim made from context words can pass. Treat it as a floor, not as
a faithfulness judge.

## The committed baseline

`baseline/retrieval.baseline.{json,md}` is the Ist-Stand reference, recorded
against the compose.eval.yaml stack as it was then (real **bge-small-en-v1.5**
vectors, German FTS, fixture 1.2.0) with the golden corpus ingested. It predates
the abstention metrics and the bge-m3 switch. The extraction block still ships
pending (produced values 0, „nicht gemessen") until a live Extract run over the
golden documents feeds `--extractions`. Regenerate with:

```bash
# 1) capture a live run
bun run eval:retrieval -- --collection <name> --base-url <url> \
  --out reports/retrieval --label baseline \
  --capture scripts/eval/baseline/retrieval.baseline.responses.json
# 2) freeze the committed baseline from the capture
bun run eval:retrieval -- --collection <name> \
  --responses scripts/eval/baseline/retrieval.baseline.responses.json \
  --out scripts/eval/baseline/retrieval --label baseline
```

## Tests and types

```bash
bun run eval:test          # unit tests for metrics, fixture loader, groundedness set, extraction quality, abstention sweep, injection set
bun run eval:typecheck     # tsc --noEmit for the harness
```
