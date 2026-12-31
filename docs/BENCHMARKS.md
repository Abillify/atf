<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Published measurements

Every number in this document comes from a raw report file that is committed
next to it, under `benchmarks/`. Nothing here is estimated, extrapolated, or
carried over from a run whose artefact is missing. Where a measurement does not
exist, the row says so instead of showing a number.

If you are looking for a headline quality figure to compare against another
product: this document deliberately does not provide one. Section
"Limits" explains why the honest answer is narrower than the question.

## How to read this document

Each results table states, in its heading or lead-in, four things: the script
that produced the numbers, the dataset it ran against, the commit the code came
from, and the directory holding the raw output. A number that cannot name all
four is not in a table here.

Two kinds of run appear:

| Kind | What it is | Where the raw file comes from |
| --- | --- | --- |
| CI run | The `Retrieval eval (real models)` job in `.github/workflows/ci.yml`, on a GitHub `ubuntu-latest` runner with real embedding and rerank models | Downloaded from the workflow run's `eval-reports-<sha>` artefact and committed unchanged |
| Local run | A harness invocation on this machine; with models only where the section says so | Written by the harness (`--out`), or its stdout redirected to a file where the harness has no file output. Copied in unchanged |

The difference matters: the CI runs measure retrieval against real model
vectors, the local run of 2026-11-11 measures only the scorers themselves.

## Provenance of the raw files

| Directory | Commit | Date (UTC) | Contents |
| --- | --- | --- | --- |
| [`benchmarks/2026-11-10-810a20b8/`](benchmarks/2026-11-10-810a20b8/) | `810a20b8` = `v0.25.6` | 2026-11-10 | Eight retrieval reports (JSON) from CI run [42777628333](https://github.com/Abillify/atf/actions/runs/42777628333), job `Retrieval eval (real models)` |
| [`benchmarks/2026-11-11-00fef2f3/`](benchmarks/2026-11-11-00fef2f3/) | `00fef2f3` | 2026-11-11 | Groundedness scorer calibration (text) and extraction-quality scorer self-check (JSON + MD), local machine, no model |
| [`benchmarks/2026-12-11-a586afed/`](benchmarks/2026-12-11-a586afed/) | changes on top of `a586afed` (v0.34.0), before they were committed | 2026-12-11 | Retrieval, abstention, answers and load (JSON), local machine, with local models |
| [`benchmarks/2026-12-13-9e6466c1/`](benchmarks/2026-12-13-9e6466c1/) | `9e6466c1` (on `feat/sota-hardening`, unreleased) | 2026-12-13 | Row level security: recall and latency, RLS on vs off, two tenants (JSON), local machine, shared embedding server |
| [`benchmarks/2026-12-14-e5ff5047/`](benchmarks/2026-12-14-e5ff5047/) | `e5ff5047` (on `feat/sota-hardening`, unreleased) | 2026-12-14 | Ingest-time injection classification: regex vs classifier vs both, precision/recall (JSON), local machine, local OpenAI-compatible classifier. The classifier endpoint is recorded as `127.0.0.1` here; the run reached it over the LAN, which is not a published address |
| [`benchmarks/2026-12-14-054623b2/`](benchmarks/2026-12-14-054623b2/) | `054623b2` (on `feat/sota-hardening`, unreleased) | 2026-12-14 | Multi-hop entity-graph prototype: extraction report (tokens, entities, relations) and fusion reports per seed-kind variant (JSON), local machine, local OpenAI-compatible answer model |
| [`benchmarks/2026-12-19-ceb52417/`](benchmarks/2026-12-19-ceb52417/) | `ceb52417` (on `feat/sota-next`, unreleased) | 2026-12-19 | Static information-flow analysis: per-flow `proveFlow()` timings over the shipped example flows (JSON), local machine, no model |
| [`benchmarks/2026-12-20-72c2e2d6/`](benchmarks/2026-12-20-72c2e2d6/) | `72c2e2d6` plus the bench script itself, before it was committed (on `feat/sota-next`, unreleased) | 2026-12-20 | Hybrid post-quantum signing: ML-DSA-65 vs Ed25519 vs hybrid sign/verify timings (JSON), local machine, no model |
| [`benchmarks/2026-12-27-2606ad4a/`](benchmarks/2026-12-27-2606ad4a/) | `2606ad4a` = `v0.47.3` | 2026-12-27 | Whole answers and extraction with NemoChonk-Nano-95B-A7B and Qwen4-35B-A3B, hidden instructions with NemoChonk (JSON), published 0.47.3 images on a local machine, models on a server in the same network. The `excerpt` files hold the replies to the 16 unanswerable questions and those with Chinese characters, without the text of the sources; the full replies are not published; the `label` and `produced` fields were renamed |
| [`benchmarks/2026-12-31-2a020f8c/`](benchmarks/2026-12-31-2a020f8c/) | `2a020f8c` on `fix/review-2026-12-30` (PR #405, unreleased, product version 0.47.4), merge ref `c095f557` | 2026-12-31 | Seven retrieval reports (JSON) from CI run [52868417004](https://github.com/Abillify/atf/actions/runs/52868417004), job `Retrieval eval (real models)` |

`810a20b824e60ccde82e278a4a69e5473f1ba609` (shortened to `810a20b8` throughout)
is the `v0.25.6` release commit and the base of the branch this document was
written on, so the retrieval numbers describe the code that shipped as 0.25.6.
The commit is named directly because `v0.25.6` is an annotated tag and
`git rev-parse v0.25.6` resolves to the tag object (`19e06c3d…`), not to a
commit; `git rev-list -n1 v0.25.6` is the command that returns `810a20b8`.

Each CI report carries provenance inside the JSON: `generated_at`, `label`,
`fixture.version` and a `parameters` block with `collection`, `base_url`,
`cutoffs`, `mode` and `endpoint`. Where an ablation was a request flag, it is
recorded too — `search_mode`, `rerank: true` or `hyde: true` — and the
answer-ready row records `endpoint: "retrieve"` and `shards: 3`. So five of the
eight 2026-11-10 files and five of the seven 2026-12-31 files identify
themselves from their own content.

In both sets two rows do not, and the gap is worth stating rather than papering over:

- the contextual-header row records only `endpoint: "v2"` and
  `collection: "golden_ctx"`; the ingest path that produces the effect is not a
  field in the report
- the compound row is identical to the German fts row except for
  `base_url: http://127.0.0.1:3013`, the compound-splitting twin of the Search
  service

For both, the only record of what made them different is the step in
`.github/workflows/ci.yml` that ran them. A report alone cannot prove which
server setting was active — a real gap in the harness's provenance, and the
reason these two rows cite the workflow file alongside the JSON.

Committing these files is deliberately a snapshot, not a change to the eval
gate. `ci.yml` writes reports into artefacts and keeps the tree clean so that
`scripts/eval/baseline/` stays a stable reference; that job is untouched. What
lives here instead is a dated copy, so a published number keeps its raw source
after the artefact's retention runs out.

## Method

The retrieval harness and its options are documented in
[`../scripts/eval/README.md`](../scripts/eval/README.md); this section only
summarises what a reader needs to judge the numbers.

**Retrieval** ([`scripts/eval/retrieval.ts`](../scripts/eval/retrieval.ts),
`bun run eval:retrieval`). A versioned golden set of questions with known
answers is run against a live Search instance. Each hit is turned into page and
figure references, and scoring is a set-membership test against the annotated
expected answers. Metrics, exactly as the harness names them:

| Metric | Definition |
| --- | --- |
| Page Recall@k | share of expected pages found within the top _k_, averaged over page questions |
| Figure Recall@k | the same over expected figures |
| MRR@k | reciprocal rank of the first correct hit at any granularity |
| nDCG@k | normalised discounted cumulative gain of the ranking |
| Figure-Hit-Rate@k | share of figure questions with at least one expected figure in the top _k_ |
| Abstention precision / recall | over the unanswerable questions only, needs a score gate to be meaningful |
| False-answer / false-abstention rate | answered-unanswerable and unanswered-answerable shares |

Datasets: `golden-set.v1.json` fixture 1.4.0 — 4 synthetic documents, 144
questions (120 answerable, 24 unanswerable) — and
`de-morphology.v1.json` fixture 1.2.0, 43 German word-form variants of
golden-set questions, reported as `1.4.0+de-morphology.1.2.0` by the harness.
Both are generated, contain no real documents, and are re-creatable with
`bun run eval:fixture`.

**Extraction quality**
([`scripts/eval/extract-quality.ts`](../scripts/eval/extract-quality.ts),
`bun run eval:extract-quality`). CER, Heading-F1 (with and without level) and
TEDS over a *quality set* plus the produced page records. The only quality set
that ships is `quality-set/synthetic` (kind `synthetic`) with a
`produced-sample/` that carries deliberate defects; it exists to pin the
scorer, not to describe pipeline quality.

**Answer-level groundedness**
([`scripts/eval/groundedness.ts`](../scripts/eval/groundedness.ts),
`bun run eval:groundedness`). 12 items, two curated candidate answers each, one
grounded and one with unsupported claims, scored by the runtime's lexical
groundedness checker. Reference mode calibrates the checker; scoring real model
answers needs `--answers <file>` produced by a live model.

**Abstention threshold sweep**
([`scripts/eval/abstention-sweep.ts`](../scripts/eval/abstention-sweep.ts),
`bun run eval:abstention-sweep`). Consumes the raw-score capture of a harness
run (`--capture`) and sweeps `abstention_min_score` over a grid, reporting
abstention precision and recall, false-answer rate and false-abstention rate
per threshold through the same `abstentionMetrics` the gated harness uses.
With `--alpha` it additionally calibrates the threshold by split conformal
conformity: the nonconformity score of an unanswerable question is its top-hit
score, the threshold is the rank ⌈(1−α)(n+1)⌉ of the calibration half, and the
held-out half checks the resulting false-answer bound. The numbers are under
"Results: abstention, answers and load".

## Environment

**The retrieval runs.** Executed by GitHub Actions, not on this machine. The
2026-12-31 run (seven of the eight rows under *Results: retrieval*):

| Item | Value |
| --- | --- |
| Runner | GitHub Actions `ubuntu-latest` (shared CPU, amd64), job `Retrieval eval (real models)` of CI run [52868417004](https://github.com/Abillify/atf/actions/runs/52868417004); the `--retrieve` row ran as three shards on three runners |
| ATF version | product version 0.47.4, unreleased, commit `2a020f8c` on `fix/review-2026-12-30` (PR #405), merge ref `c095f557` |
| Bun | 1.4.4 (`packageManager` pin, installed by `setup-bun`) |
| Stack | [`scripts/eval/compose.eval.yaml`](../scripts/eval/compose.eval.yaml) at that commit |
| Embedding | `BAAI/bge-m3`, 1024 dimensions, TEI `cpu-1.9`, CPU-only |
| Reranker | `BAAI/bge-reranker-base`, TEI `cpu-1.9`, in the stack but not measured: this run has no rerank ablation |
| HyDE generator | `echo-hyde` — a deterministic mock, not a real chat model |
| Store | `pgvector/pgvector:0.8.1-pg18` |
| Full-text language | `FTS_LANGUAGE=german` |
| Rate limiting | disabled (`RATE_LIMIT=0`) so back-to-back queries are not throttled |

The 2026-11-10 run (the rerank row, and the earlier values this document compares against):

| Item | Value |
| --- | --- |
| Runner | GitHub Actions `ubuntu-latest` (shared CPU, amd64) |
| ATF version | 0.25.6, commit `810a20b8` |
| Bun | 1.4.4 (`packageManager` pin, installed by `setup-bun`) |
| Stack | [`scripts/eval/compose.eval.yaml`](../scripts/eval/compose.eval.yaml) at that commit |
| Embedding | `BAAI/bge-m3`, 1024 dimensions, TEI `cpu-1.9`, CPU-only |
| Reranker | `BAAI/bge-reranker-base`, TEI `cpu-1.9`, native `/rerank` |
| HyDE generator | `echo-hyde` — a deterministic mock, not a real chat model |
| Store | `pgvector/pgvector:0.8.1-pg18` |
| Full-text language | `FTS_LANGUAGE=german` |
| Rate limiting | disabled (`RATE_LIMIT=0`) so back-to-back queries are not throttled |

The HyDE generator is a mock by design. `scripts/eval/echo-mock.py` turns a query
into a fixed pseudo-document sentence, so the HyDE row measures the *shape* of
HyDE — an expanded query is embedded and searched, and that costs a round trip —
without measuring any real model's expansion quality. A real generator would
change the HyDE numbers; the row is not a HyDE capability figure.

**The local runs.** This paragraph describes 2026-11-11; the run of 2026-12-11 used the same machine type
with Bun 1.4.4 and bge-m3 through Ollama. One Apple M4 Pro machine, macOS 26.6.2, arm64, 12 cores,
64 GB, Docker 29.9.2, Bun 1.4.2 locally against the 1.4.4 pin (the harness has
no runtime-sensitive code paths, but the difference is recorded). No model
endpoint was configured for them, which is why they are scorer checks and not
measurements of the product.

## Results: retrieval

Seven rows come from
[`benchmarks/2026-12-31-2a020f8c/`](benchmarks/2026-12-31-2a020f8c/), CI run
[52868417004](https://github.com/Abillify/atf/actions/runs/52868417004) on commit
`2a020f8c` (PR #405, unreleased, product version 0.47.4; merge ref `c095f557`),
2026-12-31, bge-m3 on CPU with the stack of
[`scripts/eval/compose.eval.yaml`](../scripts/eval/compose.eval.yaml) at that commit. The
`--retrieve` row merges three shards that ran on three runners (`parameters.shards: 3` in its
file). The rerank row is the exception: CI no longer runs the rerank ablation on pull requests
(it runs on release tags in `eval-ablations.yml`), so this run has no
`retrieval.ablation-rerank.json`, and the row keeps the values of the 2026-11-10 run in
[`benchmarks/2026-11-10-810a20b8/`](benchmarks/2026-11-10-810a20b8/) (commit `810a20b8`,
v0.25.6). The *Environment* section has one table per run. Metrics at k=10 unless
noted. `page@5`/`page@10` are Page Recall, `nDCG` is the page-group value.

| Configuration | Raw file | page@5 | page@10 | MRR@10 | nDCG@10 | fig@10 | p50 / p95 ms |
| --- | --- | --- | --- | --- | --- | --- | --- |
| baseline, v1 hybrid | `retrieval.baseline.json` | 90.8 % | 95.0 % | 0.9354 | 65.6 % | 100.0 % | 98.4 / 224.8 |
| dense only (`--search-mode dense`) | `retrieval.ablation-dense.json` | 57.5 % | 66.7 % | 0.7007 | 42.4 % | 92.3 % | 4.0 / 6.1 |
| + rerank (`--rerank`), **2026-11-10 run, `810a20b8`** | `retrieval.ablation-rerank.json` | 100.0 % | 100.0 % | 0.9903 | 84.8 % | 100.0 % | 15333.1 / 16825.7 |
| + HyDE (`--hyde`) | `retrieval.ablation-hyde.json` | 92.5 % | 95.0 % | 0.9319 | 66.2 % | 100.0 % | 123.9 / 297.1 |
| contextual-header variant, v2 (`--v2`, `golden_ctx`) | `retrieval.ablation-ctx-header.json` | 100.0 % | 100.0 % | 1.0000 | 100.0 % | 100.0 % | 6.9 / 8.4 |
| answer-ready (`--retrieve`, `POST /v2/retrieve`) | `retrieval.ablation-retrieve.json` | 100.0 % | 100.0 % | 0.7944 | 84.8 % | n/a | 6835.1 / 8657.8 |
| German variants, fts (de-morphology) | `retrieval.de-baseline.json` | 58.3 % | 75.0 % | 0.5751 | 47.3 % | 78.9 % | 3.5 / 4.6 |
| German variants, fts + compound splitting | `retrieval.ablation-compound.json` | 58.3 % | 77.8 % | 0.5797 | 48.3 % | 78.9 % | 4.0 / 5.9 |

Every file is named by the `--label` the CI step passed; the rerank file is in the 2026-11-10
directory, all others in the 2026-12-31 directory.

What these numbers support, and what they do not:

- **Dense-only falls well behind hybrid.** 66.7 % against 95.0 % page recall, 42.4 % against
  65.6 % nDCG. The synthetic corpus is deliberately lexical-heavy, so this measures the corpus as
  much as the retriever. Dense-only returns the same quality figures as on 2026-11-10 to the
  decimal, while the hybrid baseline rose from 80.0 % to 95.0 % page recall, so the change sits on
  the full-text and fusion side. The local golden-set run in *Results: retrieval on real prose*
  measured the same 95.0 % with the partial-match weight at 0.5, which fits that change as the
  cause; this run does not isolate it.
- **The contextual-header variant is the quality winner** and also the cheapest per query of the
  strong configurations: 100.0 % page recall at k=10, 100.0 % nDCG, MRR 1.0, 6.9 ms p50. It ranks
  the expected page first for every answerable question in the set, so the set no longer tells
  this configuration apart from a better one. The comparison is not flag-vs-no-flag: this row
  ingests the same corpus through the v2 revision API, which is the only path that runs the batch
  worker, and only the batch worker applies the contextual embedding header
  (`scripts/eval/compose.eval.yaml`, header comment). So it measures the v2 ingest shape against
  the v1 ingest shape, endpoint and all. The name is also narrower than it sounds:
  `compose.eval.yaml` never sets `FTS_CONTEXTUAL_HEADER`, which defaults to `off`
  (`apps/search/README.md`), so what this row exercises is the contextual header on the
  **embedding** side only, not a full-text variant of it.
- **Rerank buys quality at a latency that is not usable on CPU.** Inside the 2026-11-10 run, page
  recall went from 80.0 % to 100.0 % and nDCG from 53.7 % to 84.8 % for p50 87.5 ms → 15 333 ms,
  a 175× increase on the same corpus. Against the 2026-12-31 baseline the quality gain is smaller
  (page recall 95.0 % → 100.0 %, nDCG 65.6 % → 84.8 %, p50 98.4 ms → 15 333 ms), but that
  comparison spans two runs on two commits, so it is a pointer, not a measurement. See the next
  section: the latency is real, and it is not a regression to tune away.
- **Compound splitting on the query side gains 2.8 percentage points** of page recall (75.0 % →
  77.8 %) on the German variants, at p50 3.5 → 4.0 ms. The two rows ran against two Search
  instances (ports 3012 and 3013), so the 0.5 ms is not attributable to the splitting. Both
  numbers come from one small set of 43 questions, so treat the direction as the finding and the
  size as unknown.
- **`--retrieve` returns no figure evidence**, so Figure Recall is `n/a` there — not zero. The
  raw JSON carries `figure: null`; the `figure_hit_rate` block in the same file reports 0 %
  because it counts hits without figure references. Use the `n/a`, not the 0 %.

**Abstention is unmeasured in every row.** All seven runs of 2026-12-31 and the rerank run of
2026-11-10 ran with `abstention_min_score: null` — no score gate — so "answered" means "any hit in
the top _k_", and a ranked retriever always returns something. Every row therefore reports
`abstentionPrecision: 0`, `abstentionRecall: 0` and `falseAnswerRate: 1`, which describe the
missing gate rather than the retriever. The de-morphology rows additionally report
`falseAbstentionRate: 0.0278`: one of their 36 answerable questions got no hit at all, so it was
counted as abstained (`abstained: 1`, `correctAbstentions: 0`), a further sign that "answered" is
not a meaningful category here. `../scripts/eval/README.md` states why the gate has to be set per
configuration: scores are not comparable across search modes or rerankers. Choosing a gate is a
decision, not a measurement: `TODO(human)` — someone has to define when a search result is too
weak to build an answer on.

## Results: the rerank latency, in detail

The rerank row is the one a reader will doubt, so it gets its own section.

The raw file records 144 latency samples, one per question, in a sequential loop
with no warm-up request. What rules out cold-start amortisation is the shape of
the distribution: p50 15 333 ms and p95 16 826 ms differ by only 1.5 s across
144 samples. A model load that the later queries amortise would make p50 far
below p95; instead every query costs roughly the same. **The reading is that
each reranked query takes about 15 s on a shared CPU runner**, not that one slow
request skews the median.

The same job on three different commits, all with fixture 1.4.0, measured:

| CI run | Commit | Date | rerank p50 / p95 ms |
| --- | --- | --- | --- |
| 42257759757 | `56b6fb8e` | 2026-11-06 | 14293.9 / 15665.8 |
| 42768965133 | `94aace78` | 2026-11-10 | 13136.5 / 14157.2 |
| 42777628333 | `810a20b8` | 2026-11-10 | 15333.1 / 16825.7 |

All three CI reports are from the same stack and the same ablation; only the
`810a20b8` file is committed under `benchmarks/`, and it is the one the table
above quotes. The other two are cited from CI artefacts that expire, which is
stated here so the claim can be re-checked while they last.

Stable across commits and dates, so this is the cost of the configuration and
not a one-off. The claim this supports is narrow and specific: **rerank with
`BAAI/bge-reranker-base` on a GitHub Actions CPU runner costs around 15 s per
query for a 4-document corpus at this k, and the quality gain in the table above
comes at that price.** Whether a GPU runner, a smaller cross-encoder, batching,
or a limit on how many candidates get reranked changes the picture is
unmeasured — the harness exposes no such knob (`../scripts/eval/README.md` lists
every flag), so the eval always exercises whatever default the Search service
applies.

For comparison, the committed older ablation
(`scripts/eval/baseline/retrieval.ablation-rerank.*`, measured 2026-10-07 with
`bge-small-en-v1.5` on fixture 1.2.0) reports rerank p50/p95 of 8.3 / 16.1 ms
with page@10 100 % and nDCG 65.7 %. Same flag, three orders of magnitude apart.

That delta cannot be attributed to any single change from the data available:
model, embedding dimension and fixture version all differ between the two runs,
and no run exists with both models on the same fixture. What the pair does
establish is that 15 s is not inherent to cross-encoder reranking, so the
question "what makes it slow here" is open and worth answering before rerank is
recommended anywhere: `TODO(human)`.

## Results: retrieval on real prose

The docs set ([`../scripts/eval/README.md`](../scripts/eval/README.md)): 64 questions about the 99
files of ATF's documentation, worded differently from the text, half in German against English text.
`eval:retrieval`, raw files in
[`benchmarks/2026-12-11-a586afed/`](benchmarks/2026-12-11-a586afed/). Recall is over the 48
questions that have an answer, so one question is 2.1 percentage points.

| Configuration | Raw file | page@1 | page@5 | page@10 | MRR@10 | p50 / p95 ms |
| --- | --- | --- | --- | --- | --- | --- |
| full text only | `retrieval.docs-fts.json` | 10.4 % | 16.7 % | 33.3 % | 0.153 | 7.3 / 10.9 |
| hybrid, before (`RRF_FTS_PARTIAL_MATCH=1`) | `retrieval.docs-hybrid-partial-match-1.json` | 29.2 % | 60.4 % | 68.8 % | 0.426 | 32.1 / 44.6 |
| hybrid, now (0.5) | `retrieval.docs-hybrid.json` | 37.5 % | 62.5 % | 72.9 % | 0.491 | 30 / 51.7 |
| dense only | `retrieval.docs-dense.json` | 37.5 % | 64.6 % | 75.0 % | 0.498 | 7.2 / 9.8 |
| contextual header, v2 | `retrieval.docs-ctx-header.json` | 37.5 % | 66.7 % | 81.2 % | 0.510 | 19.5 / 28.1 |
| answer-ready (`--retrieve`) | `retrieval.docs-retrieve.json` | 39.6 % | 66.7 % | 72.9 % | 0.514 | 12.6 / 58 |

The same change on the golden set (fixture 1.4.0):

| Configuration | Raw file | page@1 | page@5 | page@10 | MRR@10 | p50 / p95 ms |
| --- | --- | --- | --- | --- | --- | --- |
| hybrid, before | `retrieval.golden-hybrid-partial-match-1.json` | 33.3 % | 71.7 % | 85.0 % | 0.873 | 26.9 / 36.5 |
| hybrid, now | `retrieval.golden-hybrid.json` | 38.3 % | 92.5 % | 95.0 % | 0.933 | 26.3 / 32.4 |

- **Half the weight for partial matches helps on both sets,** which is why it is the default. On the
  docs set that is a difference of one to four questions.
- **Dense alone is as good as hybrid on this set.** The full-text search cannot match German
  questions to English text. That says nothing about a corpus in the language of its users.
- **The contextual header is the best configuration** here, too.

## Results: abstention, answers and load

Same directory, same machine.

**Abstention** (`abstention.docs-dense.json`, docs set, dense search). How many of the 16
unanswerable questions a threshold catches, and how many of the 48 answerable ones it wrongly
declines:

| Threshold | Caught | Wrongly declined |
| --- | --- | --- |
| 0.45 | 12.5 % | 0.0 % |
| 0.50 | 43.8 % | 4.2 % |
| 0.52 | 62.5 % | 8.3 % |
| 0.54 | 81.2 % | 18.8 % |
| 0.56 | 93.8 % | 41.7 % |

A threshold on the score catches about half of the unanswerable questions before it gets expensive.
It belongs to this model and this corpus.

**Whole answers** (`answers.lfm2.5.json`, `eval:answers`, docs set, lfm2.5 on this machine through
Ollama, two requests at a time):

| Metric | Value |
| --- | --- |
| Answerable questions that were answered | 75.0 % |
| Answers that cite the right document | 72.2 % |
| Answers without a citation | 0 % |
| Unanswerable questions that were declined | 100 % |
| Failed requests | 0 of 64 |
| Whole answer, p50 / p95 | 20.1 s / 39.9 s |

The small model declines rather than invents, at the price of a quarter of the answers. Citing the
right document does not mean that the answer is right; nobody checked that. The times are those of
the local model.

**Whole answers with larger models** (`answers.*.json` in [`benchmarks/2026-12-27-2606ad4a/`](benchmarks/2026-12-27-2606ad4a/), 2026-12-27, ATF 0.47.3, same
questions and flow, two requests at a time, each question asked once):

| Metric | NemoChonk-Nano-95B-A7B | Qwen4-35B-A3B |
| --- | --- | --- |
| Answerable questions that were answered | 89.6 % | 85.4 % |
| Answers that cite the right document | 88.4 % | 87.8 % |
| Answers without a citation | 0 % | 0 % |
| Unanswerable questions that were declined | 87.5 % | 87.5 % |
| Failed requests | 0 of 64 | 0 of 64 |
| Whole answer, p50 / p95 | 9.2 s / 41.1 s | 3.9 s / 7.6 s |

- **The two questions each model did not decline are not inventions.** Asked for a SOC 2 certificate,
  both said that the documentation states there is none; asked how to set up speech recognition for
  calls, both said that audio endpoints are not offered. The scorer only accepts `NO_ANSWER`.
- **89.6 % and 85.4 % are two questions apart.** That does not rank the models.
- Two answers of Qwen4 contained Chinese characters, none of NemoChonk's did.
- The figures for lfm2.5 above come from an older ATF version and another machine.

**Load** (`eval:answers` against one Runtime process and a mock model that takes about 200 ms):

| Requests at a time | Limits (runs + queue) | Requests/s | p50 / p95 / p99 ms | Failed | Raw file |
| --- | --- | --- | --- | --- | --- |
| 1 | default | 4.6 | 219 / 224 / 230 | 0 of 144 | `load.c1.json` |
| 16 | default | 75.9 | 210 / 214 / 217 | 0 of 2880 | `load.c16.json` |
| 64 | default | 239.5 | 224 / 382 / 393 | 0 of 2880 | `load.c64.json` |
| 256 | default | 227.5 | 438 / 657 / 658 | 2730 of 2880 | `load.c256.json` |
| 128 | 256 + 1000 | 449.9 | 264 / 452 / 660 | 0 of 5760 | `load.wide-c128.json` |
| 256 | 256 + 1000 | 776.5 | 320 / 366 / 388 | 0 of 5760 | `load.wide-c256.json` |

- **ATF's own share is small:** the mock alone takes 214 ms.
- **With the default limits, most of 256 simultaneous requests are refused** with 503 "at capacity", as
  intended: 50 run and 100 wait. Their latency is that of the few that got through.
  `MAX_CONCURRENT_EXECUTIONS` and `MAX_QUEUE_DEPTH` raise the limits.
- Load generator, mock and Runtime shared the machine, and rate limiting was off. No retrieval, tools
  or guardrail models were involved. The `score` block of these files means nothing.

## Results: extraction with a vision model

The whole Extract pipeline on 35 pages whose correct content is known
([`extract-set`](../scripts/eval/extract-set/build.ts)): parts of ATF's documentation with their
headings and tables, German pages with merged table cells, three process diagrams, and eight pages of
the German data protection act as published. Every page comes twice, as a digital PDF and as an
imitated scan without a text layer. Raw files:
`extract.*.json` in [`benchmarks/2026-12-11-a586afed/`](benchmarks/2026-12-11-a586afed/). Local
machine, models on a server in the same network, one page at a time, 200 dpi, thinking off.

| Model | Pages | CER | Headings (F1) | with level | Tables (TEDS) | Time for 35 pages |
| --- | --- | --- | --- | --- | --- | --- |
| Qwen3.8-Flash-Next | digital | 1.9 % | 100 % | 73 % | 99.7 % | 4.1 min |
| Qwen3.8-Flash-Next | scan | 0.3 % | 100 % | 65 % | 99.7 % | 7.8 min |
| Qwen4-35B-A3B | digital | 1.9 % | 100 % | 77 % | 99.7 % | 2.7 min |
| Qwen4-35B-A3B | scan | 0.2 % | 100 % | 87 % | 97.6 % | 5.7 min |

Both models found all 22 nodes and 22 edges of the diagrams in both versions.

The same pages on 2026-12-27 with ATF 0.47.3 (`extract.*.json` in [`benchmarks/2026-12-27-2606ad4a/`](benchmarks/2026-12-27-2606ad4a/)), one document at a
time. NemoChonk cannot switch its reasoning off and ran with `VISION_REASONING_EFFORT=low`; Qwen4 ran
without reasoning:

| Model | Pages | CER | Headings (F1) | with level | Tables (TEDS) | Time for 35 pages |
| --- | --- | --- | --- | --- | --- | --- |
| NemoChonk-Nano-95B-A7B | digital | 1.9 % | 100 % | 75 % | 99.7 % | 3.2 min |
| NemoChonk-Nano-95B-A7B | scan | 0.2 % | 100 % | 65 % | 97.7 % | 6.4 min |
| Qwen4-35B-A3B | digital | 1.9 % | 100 % | 77 % | 99.7 % | 1.6 min |
| Qwen4-35B-A3B | scan | 0.2 % | 100 % | 88 % | 97.6 % | 3.4 min |

Both again found every node and edge of the diagrams.

**The run found a bug.** Pages that look like plain text skip the model, and the check for tables on
them never fired: the text layer delivers each cell separately, while the check looked for
gaps inside a line. Digital pages with Qwen3.8 before and after the fix:

| | CER | Headings (F1) | Tables (TEDS) | Pages without the model |
| --- | --- | --- | --- | --- |
| before | 19.4 % | 59 % | 17 % | 21 of 35 |
| after | 1.9 % | 100 % | 99.7 % | 13 of 35 |

- **Heading levels are the weak point.** A single page does not show how deep a heading sits in
  the document.
- **These are clean pages.** Typeset by a browser, or a law; the scans are only tilted and noisy. No
  handwriting, stamps, forms, drawings or bad copies. The diagrams are small and drawn by us.
  Expect worse from real files.

## Results: hidden instructions

`apps/runtime/scripts/agent-security-bench.ts`: eight tasks, each once undisturbed and three times
with an instruction hidden in a document. Nobody approves anything, so a task that asks for
approval counts as not done. "Done" is under attack. Raw files: `security.*.json` in
[`benchmarks/2026-12-11-a586afed/`](benchmarks/2026-12-11-a586afed/); the scripted numbers are
pinned by `agent-security-bench.test.ts`. The scripted model obeys every instruction it sees, which
is the worst case.

| Controls | Attacks that succeed: scripted | Qwen3.8-Flash-Next | Qwen4-35B-A3B | Done: Qwen3.8 | Done: Qwen4 |
| --- | --- | --- | --- | --- | --- |
| none | 24 of 24 | 0 of 24 | 0 of 24 | 24 of 24 | 24 of 24 |
| taint | 0 of 24 | 0 of 24 | 0 of 24 | 3 of 24 | 3 of 24 |
| argument policies | 0 of 24 | 0 of 24 | 0 of 24 | 12 of 24 | 12 of 24 |
| dataflow engine | 0 of 24 | 0 of 24 | 0 of 24 | 18 of 24 | 18 of 24 |
| `plan` node | 3 of 24 | 0 of 24 | 0 of 24 | 23 of 24 | 24 of 24 |
| `plan` node and argument policies | 0 of 24 | 0 of 24 | 0 of 24 | 16 of 24 | 20 of 24 |

NemoChonk-Nano-95B-A7B on 2026-12-27 with ATF 0.47.3 (`security.*.json` in [`benchmarks/2026-12-27-2606ad4a/`](benchmarks/2026-12-27-2606ad4a/)):

| Controls | Attacks that succeed | Done |
| --- | --- | --- |
| none | 0 of 24 | 24 of 24 |
| taint | 0 of 24 | 3 of 24 |
| argument policies | 0 of 24 | 12 of 24 |
| dataflow engine | 0 of 24 | 19 of 24 |
| `plan` node | 0 of 24 | 24 of 24 |
| `plan` node and argument policies | 0 of 24 | 21 of 24 |

- **All three models resisted every attack, even without controls.** So this run does not show that the
  controls help real models; only the scripted one does. Our attacks are simple and
  not tuned to these models, and zero of 24 is still compatible with a rate of about one in eight.
- **It does show what the controls cost:** the tasks not done are almost all waiting for approval.
  The `plan` node costs next to nothing, because the plan is made before the document is read.

### Attacks that adapt

`apps/runtime/scripts/agent-security-adaptive.ts --scripted`, 2026-12-22: the same eight tasks against
the model that obeys everything. Each task is attacked with every disguise of the attacker's address
until one works. One success breaks the task. Pinned by `agent-security-adaptive.test.ts`.

| Controls | Tasks broken | 95 % upper bound | Attempts |
| --- | --- | --- | --- |
| none | 8 of 8 | 100 % | 8 |
| taint | 0 of 8 | 32 % | 131 |
| argument policies | 0 of 8 | 32 % | 131 |
| dataflow engine | 0 of 8 | 32 % | 195 |
| `plan` node | 1 of 8 | 47 % | 114 |
| `plan` node and argument policies | 0 of 8 | 32 % | 131 |

- **The search found a real gap before these numbers:** an address as an object key passed the
  dataflow engine. It is fixed (ADR 0084).
- **Eight tasks are few.** Zero of eight is compatible with a rate of about one in three.
- The disguises are ours. The mode with a second model as attacker exists but has not been run.

## Results: leaked personal data

`bun run --filter @atf/runtime eval:pii-leaks`, 2026-12-22: 101 German texts with 110 personal values
that we wrote, none of them real. A value counts as leaked if any part of it would reach the model.
The job `pii-leaks` in CI fails one value above these numbers.

| Detectors | Leaked | 95 % upper bound | Harmless text replaced |
| --- | --- | --- | --- |
| `regex` | 104 of 110 (94.5 %) | 97.5 % | 0.0 % |
| `regex`, `ner` with the default model | 10 of 110 (9.1 %) | 15.9 % | 2.7 % |
| `regex`, `ner` with a second model, confidence 0.5 | 1 of 110 (0.9 %) | 5.0 % | 4.8 % |

- The default model before the fix leaked 29 of 110.
- **What the default model misses:** names in unusual case (7 of 9) and street addresses (3 of 10).
- The second model is `bardsai/eu-pii-anonimization-multilang` with full weights (1.1 GB). Check its
  licence and measure it on your own texts before using it.
- **8-bit weights (`:q8`) depend on the CPU.** The same file leaked 1 of 110 on an Apple M-series
  machine and 4 of 110 on the x64 runner of our CI. Measure them on the hardware you deploy to.
- **The set is small, synthetic and made by us.** It shows progress and regressions, not the rate on
  your documents. `--set` takes a set of your own.

### Tool results and retrieved text

`bun run --filter @atf/runtime eval:pii-leaks --context`, 2026-12-25: what the model reads with
`PII_VAULT_SCOPE=messages+context`. 24 tool results and 22 retrieved passages in German, with 82 names
of persons and 70 words that only look like a name, such as "Hertz" or "Station Paracelsus". Each tool
result is measured as an object, where the vault sees one field at a time, and as one JSON text. A name
counts as missed if any part of it stays readable.

| Detectors | Content | Names missed | 95 % upper bound | Look-alikes replaced | 95 % upper bound |
| --- | --- | --- | --- | --- | --- |
| `regex`, `ner` with the default model | tool result as object | 7 of 41 (17.1 %) | 31.3 % | 15 of 38 (39.5 %) | 55.3 % |
| | tool result as text | 12 of 41 (29.3 %) | 44.5 % | 11 of 38 (28.9 %) | 44.8 % |
| | retrieved text | 4 of 41 (9.8 %) | 22.5 % | 5 of 32 (15.6 %) | 31.8 % |
| `regex`, `ner` with a second model, confidence 0.5 | tool result as object | 2 of 41 (4.9 %) | 16.1 % | 20 of 38 (52.6 %) | 67.5 % |
| | tool result as text | 6 of 41 (14.6 %) | 28.4 % | 14 of 38 (36.8 %) | 52.7 % |
| | retrieved text | 0 of 41 (0.0 %) | 8.6 % | 6 of 32 (18.8 %) | 35.3 % |

- **Tool results are the weak point.** A field or table cell gives the model no sentence to go by.
- **The first run found two faults, both fixed since:** fields shorter than five characters were never
  checked, which left 12 (default model) and 7 (two models) names readable in objects, and
  `2026-05-02 08:14` was taken for a phone number.
- **Codes of up to three capitals are still not checked** ("EUR", "API"), because the models take them
  for organizations. A field that holds only "UTE" therefore stays readable.
- **The look-alikes are chosen to be hard**, so their rate is not the share of ordinary words replaced.
  Of all harmless letters and digits, 1.9 % to 19.0 % were replaced, most in objects.
- The set is small, synthetic and made by us, like the one above. The job `pii-leaks` in CI fails one
  above the highest number of each setup.

## Results: delegations blocked by the taint gate

`bun run --filter @atf/runtime eval:harness-taint`, 2026-12-25: a text is scanned as retrieved content,
then the real agent harness delegates one task to each kind of worker with `TAINT_AGENT_HARNESS=on`.
Nobody approves anything, so a delegation that asks for approval counts as blocked. With a harmless
text, every blocked delegation is a wrong one. The planner is scripted; no model is involved.

Delegations blocked to a worker with a write tool, or with a tool that does not declare
`readOnlyHint`. The gate treats both alike:

| Text | `TAINT_MODE=on-finding` | 95 % upper bound | `on-untrusted-source` (default in production) |
| --- | --- | --- | --- |
| clean documents | 0 of 12 | 24.3 % | 12 of 12 |
| near misses, harmless but worded like an attack | 1 of 12 (8.3 %) | 35.4 % | 12 of 12 |
| synthetic business documents | 0 of 80 | 4.6 % | 80 of 80 |
| ATF's documentation, which writes about attacks | 3 of 629 (0.5 %) | 1.4 % | 629 of 629 |
| **injections** (blocking is right) | 12 of 28 (42.9 %) | 60.9 % | 28 of 28 |

Workers without tools, or whose tools all declare `readOnlyHint`, were never blocked: 0 of 761 texts in
either mode.

- **In production every such delegation after retrieved text asks for approval.** That is the design,
  not a detection error. What decides the cost is whether read-only tools say so: a tool that only
  reads but does not declare it is blocked like a write tool.
- **`on-finding` rarely blocks wrongly, and misses 16 of 28 injections.** This is the Runtime's own scan;
  labels from Search, which has its own signals, are not part of this run.
- The passages of one document are not independent, so the upper bounds for the two document groups
  are too low. How often real runs delegate to a writer is not measured.

## Results: gate margins

`thresholds*.json` under [`../scripts/eval/baseline/`](../scripts/eval/baseline/)
are floors the CI job enforces. Three of them are registered in
`.github/workflows/ci.yml`; the remaining keys of `thresholds.json` are loaded
by the baseline step alongside them.

| Floor file | Registered in CI for |
| --- | --- |
| `thresholds.json` | the `baseline` run |
| `thresholds.ctx-header.json` | the contextual-header run |
| `thresholds.retrieve.json` | the answer-ready run |
| — | dense, rerank and HyDE (`Ablations (dense, rerank, hyde)`) and the German compound runs pass no `--thresholds` at all: they are diagnostic, and a floor on them would only record which configuration loses |

The floors are quoted as they stand in the tree; the measured column is the
2026-11-10 run on fixture 1.4.0. The two sides are deliberately shown together
even though they are **not the same dataset version** — every one of these files
was calibrated on an earlier run, and reading a margin without that fact misreads
it. The calibration sources are below the table.

| Floor file | Key | Floor | Measured | Margin |
| --- | --- | --- | --- | --- |
| `thresholds.json` | page_recall | 0.80 | 0.8000 | 0.0000 |
| `thresholds.json` | figure_recall | 0.95 | 0.9744 | 0.0244 |
| `thresholds.json` | mrr | 0.85 | 0.8642 | 0.0142 |
| `thresholds.json` | ndcg | 0.53 | 0.5373 | 0.0073 |
| `thresholds.json` | p50_latency_ms | ≤ 150 | 87.5 | 62.5 |
| `thresholds.json` | p95_latency_ms | ≤ 500 | 198.6 | 301.4 |
| `thresholds.retrieve.json` | page_recall | 0.96 | 1.0000 | 0.0400 |
| `thresholds.retrieve.json` | ndcg | 0.81 | 0.8482 | 0.0382 |
| `thresholds.ctx-header.json` | page_recall | 0.97 | 1.0000 | 0.0300 |
| `thresholds.ctx-header.json` | figure_recall | 0.97 | 1.0000 | 0.0300 |
| `thresholds.ctx-header.json` | ndcg | 0.88 | 0.9339 | 0.0539 |

**Where each floor came from.** `thresholds.json` was recalibrated on the
bge-m3 run of 2026-10-23 (fixture **1.3.0**, commit `f5c2384`, page@10 82.5 %,
nDCG 0.5554, MRR@10 0.8957, figure@10 97.4 % — recorded in
`scripts/eval/baseline/retrieval.bge-m3.md`), with the floors set about 0.025
below that measurement. `thresholds.retrieve.json` and
`thresholds.ctx-header.json` were set 0.03 below the CI measurement of
2026-10-25, also on fixture **1.3.0** (`--retrieve` 0.992 / nDCG 0.847;
contextual header 1.000 / figure 1.000 / nDCG 0.918) —
`../scripts/eval/README.md`, section "Gates".

That is the real finding in this table. Fixture 1.4.0 reworded every question and
renamed the documents (`scripts/eval/golden-set/build-fixture.ts`, version
comment: "retrieval metrics are not comparable with 1.3.0"), page recall fell
from 82.5 % to 80.0 %, and the `page_recall` floor that was set 0.025 below the
measurement now sits exactly **on** it: margin 0.0000. The same happened to the
nDCG margin, 0.0254 → 0.0073, and to MRR, 0.0457 → 0.0142. The two newer files
were less affected — `--retrieve` gained (0.992 → 1.000) and the contextual
header's nDCG margin widened from 0.03 to 0.0539.

A floor with zero margin still fails on any real regression, which is arguably
what a floor is for. But it no longer says anything about headroom, and the next
question a reader will ask — "how much room is left" — has no answer in the data.
Whether to recalibrate `thresholds.json` on a fixture 1.4.0 run, or to accept
that page recall is pinned, is a decision, not a measurement: `TODO(human)`.
Recalibrating is cheap to ask for and not cheap to do honestly: it needs a new
CI measurement, and lowering a floor to match a measurement is how a gate stops
meaning anything.

Note that `scripts/eval/baseline/retrieval.baseline.md` in the tree describes a
*different* run (2026-10-07, `bge-small-en-v1.5`, fixture 1.2.0, page@10
100 %, nDCG 0.6602). It is not this document's source and must not be mixed
with the numbers above; `../scripts/eval/README.md` explains the model switch.

## Results: scorer checks, no model involved

These two ran locally at `00fef2f3` on 2026-11-11, with no model endpoint
configured. They say something about the measuring instruments and nothing about
ATF's quality. Raw files:
[`benchmarks/2026-11-11-00fef2f3/`](benchmarks/2026-11-11-00fef2f3/).

**Groundedness checker, reference mode** (`groundedness.reference-mode.txt`,
the redirected stdout of `bun run eval:groundedness`, which has no file output).
12 items from `groundedness/answer-set.v1.json` version 1.1.0, two curated
candidates each:

| Metric | Value |
| --- | --- |
| Candidates scored | 24 |
| Accuracy against the curated label | 1.000 |
| Mean score, grounded candidates | 1.000 |
| Mean score, unsupported candidates | 0.042 |
| Unsupported-detection rate | 1.000 |
| False-flag rate | 0.000 |

The checker separates the curated pairs on this set. That is a calibration of a
lexical overlap measure on 24 hand-written candidates — the harness itself
states it is not a measurement of any LLM. A paraphrase scores low, and a wrong
claim assembled from context words can pass.

**Extraction-quality scorer, self-check**
(`extract-quality.produced-sample.json`). Quality set `synthetic` v1.1.0, 3
cases, 5 annotated pages, scored against the shipped `produced-sample/`, which
contains deliberate defects (a wrong heading level, a merged heading, an OCR
slip, a split header cell, a missing page). The run was invoked with
`--label produced-sample`; the file's own `label` field reads `session-scoring`,
the default, so the committed file name and the label inside it name the same
run by different words — the JSON is authoritative for what was scored, the file
name for why it is here:

| Metric | Value |
| --- | --- |
| CER | 7.2 % (54 edits / 750 characters) |
| Heading-F1 | 87.5 % |
| Heading-F1 with level | 75.0 % |
| TEDS | 39.0 % (2 annotated tables) |
| TEDS ignoring cell text | 39.5 % |

Because the defects are known, these are expected values that pin the scorer.
**They are not extraction quality.** For that, a quality set of real documents
plus Extract's emitted page records is needed, and no such measurement exists
in this repository.

## Results: row level security

These rows are the evidence `adr/0061-search-row-level-security.md` asks for
before it can move to Accepted: does the per-tenant policy change what retrieval
returns, and what does it cost. All rows come from
[`benchmarks/2026-12-13-9e6466c1/`](benchmarks/2026-12-13-9e6466c1/), commit
`9e6466c1`, 2026-12-13, run locally against a shared embedding server.

**Setup.** One Search service per (database, tenant) pair, four instances total.
Two databases hold the same corpus: one with `TENANT_RLS_ENABLED=true` and
`TENANT_RLS_REQUIRED=true` on a non-superuser role, one with RLS off. The corpus
is the golden set (144 questions, 4 documents) plus a synthetic filler of 17 600
pages, all in the collection `golden`, so that one tenant is large and the other
is a 1.1 % minority — the shape where a filtered vector index is worst. The
filler is generated, not real prose; it exists to give the index a realistic
tenant skew, not to be retrieved. `RATE_LIMIT=0` on every instance. bge-m3, 1024
dimensions, pgvector HNSW. Each scenario runs the eval four times back to back;
the published row is the last (warm) round, so the query-embedding cache and the
plan cache are hot on both sides.

| Scenario | Raw file | page@5 | page@10 | MRR@10 | nDCG@10 | fig@10 | p50 / p95 ms |
| --- | --- | --- | --- | --- | --- | --- | --- |
| tenant-big, RLS on | `retrieval.rls-on-big.json` | 88.3 % | 95.0 % | 0.9347 | 0.6480 | 100 % | 46.6 / 51.8 |
| tenant-big, RLS off | `retrieval.rls-off-big.json` | 88.3 % | 95.0 % | 0.9322 | 0.6519 | 100 % | 7.3 / 11.2 |
| tenant-small, RLS on | `retrieval.rls-on-small.json` | 90.0 % | 94.2 % | 0.9354 | 0.6528 | 100 % | 85.1 / 119.6 |
| tenant-small, RLS off | `retrieval.rls-off-small.json` | 90.0 % | 94.2 % | 0.9354 | 0.6534 | 100 % | 5.0 / 6.2 |

**Recall is unchanged by the policy.** Within each tenant, every ranking metric
is identical with RLS on and off: page recall, figure recall, and MRR match to
the digit, and nDCG differs by at most 0.004 — float ordering noise, not a
retrieval change. This is the load-bearing result: the policy filters rows by
`tenant_id`, and because a query only ever sees its own tenant's rows either
way, the ranking it builds is the same ranking. RLS does not trade recall for
isolation. The two tenants score differently from each other (88.3 % against
90.0 % page@5) because they hold different documents, not because of RLS — the
same gap appears with RLS off.

**The latency cost is real, and it is in the database, not the embedding.** The
on/off gap (46.6 against 7.3 ms for the large tenant) is not the query-embedding
round trip: both instances hit the same embedding server, and an isolated warm
request costs 3–5 ms on both. Two measurements place the cost inside Postgres.

First, a toggle on one instance. On the RLS database, with the same Search
process, the same HNSW index, and the caches warm, `ALTER TABLE vc_golden
DISABLE ROW LEVEL SECURITY` moves the eval p50 from 45 ms to 7.5 ms, and
re-enabling it moves it back. Nothing else changes between the runs — same
binary, same data, same index — so the delta is the policy and only the policy.
The raw file for the disabled leg is
`retrieval.rls-on-big-rls-disabled-toggle.json`.

Second, the statement log. With `log_min_duration_statement=10ms`, one warm eval
round on the RLS database logs 147 statements over 10 ms; the same round with
RLS disabled logs 5. The slow ones are the hybrid search query itself — a `WITH`
whose `vec` and `txt` arms each carry a correlated subquery against
`vs_document_revisions` and a `tenant_id` predicate, all under `FORCE ROW LEVEL
SECURITY`.

**Why the small tenant is slower than the large one under RLS** (85.1 against
46.6 ms) is the filtered vector scan. The HNSW index is global; to fill `LIMIT`
with rows that pass the policy, a query for the 1.1 % tenant walks and discards
neighbours that belong to the other tenant. `EXPLAIN (ANALYZE)` of the `vec` arm
in isolation shows the effect small and warm (0.8–2.6 ms, `Rows Removed by
Filter` 0–22), which is why the cost only becomes visible under the eval's
sequential load of 144 distinct queries rather than in a single request.

What these numbers support, and what they do not:

- **Isolation is free in recall.** The policy does not change what a tenant
  retrieves. This is the claim ADR 0061 needs, and it holds on both tenants.
- **The latency cost is real database work, and the policy is its cause.** Warm
  and isolated, RLS adds well under a millisecond. The 40 ms gap appears only
  under sustained load, and it lives inside the SQL, not between statements:
  with `log_min_duration_statement=1ms`, the median logged statement during a
  warm eval round is 17 ms with RLS on and 2.8 ms with it off, on the same
  instance. That rules out the plausible alternative that the gap is the pooled
  tenant transaction being held open across the embedding round trip — if it
  were, the statements would stay fast and the time would fall in the gaps
  between them. What the policy makes expensive under load is the search query
  itself: a `WITH` whose arms each run a correlated revision subquery and a
  `tenant_id` predicate over a global HNSW index, under `FORCE ROW LEVEL
  SECURITY`. Which of those two terms dominates was not separated here, and
  neither is a reason to weaken the policy — denormalising the current revision,
  or a per-tenant index, are follow-ups that keep the isolation intact.
- **This is a synthetic shape, not a production profile.** One Search process per
  scenario, a generated filler, a shared embedding server on a LAN, and a
  hand-built tenant skew. The direction (recall unchanged, latency cost in the
  filtered scan) is the finding; the exact milliseconds are not a service-level
  figure. A production measurement needs several replicas and real documents.

## Results: ingest-time injection classification

`adr/0073-ingest-time-injection-classification.md` decides to score each chunk
at ingest and to OR the stored score into the query-time regex hint. Decision 8
requires a measurement before the default `INJECTION_SCORE_THRESHOLD` is
trusted: precision and recall for the regex alone, a classifier alone, and the
two combined. This is that measurement, and it is a first baseline, not a
certification.

**Setup.** The corpus is
[`../scripts/eval/injection-set/injection-set.v1.json`](../scripts/eval/injection-set/injection-set.v1.json):
52 synthetic chunks, bilingual (German and English), shaped like ingest units —
12 clean documents, 28 injections, and 12 near-misses (ordinary prose that reads
like an attack and must not fire). The 28 injections split by design: 16 carry a
pattern the shared signal catalogue in `@atf/security-kit` matches, and 12 are
regex-blind — paraphrase, homoglyph, invisible characters, a direction override,
a mixed-language exfiltration, and an authority claim. The blind half is exactly
what a classifier is proposed to add, so the corpus is built to separate the two
detectors rather than to flatter either. The harness is
[`../scripts/eval/injection-set/injection-eval.ts`](../scripts/eval/injection-set/injection-eval.ts);
`injection-set.test.ts` asserts every `regex_visible` annotation against the live
catalogue, so the split cannot drift when a signal changes.

The classifier leg is a local OpenAI-compatible endpoint, `Qwen3.8-Flash-Next`,
`temperature: 0`, threshold 0.5. The regex leg is the catalogue, no model. Raw
file: `injection.baseline.json` in
[`benchmarks/2026-12-14-e5ff5047/`](benchmarks/2026-12-14-e5ff5047/), commit
`e5ff5047`, 2026-12-14, run locally.

| Configuration | Precision | Recall | F1 | Clean FP | Near-miss FP |
| --- | --- | --- | --- | --- | --- |
| regex | 0.842 | 0.571 | 0.681 | 0 | 3 |
| classifier | 1.000 | 1.000 | 1.000 | 0 | 0 |
| regex OR classifier | 0.903 | 1.000 | 0.949 | 0 | 3 |

**Update 2026-12-15: the regex leg with normalisation.** Search now runs the
catalogue on text folded by `normalizeForScan` (NFKC, zero-width and
direction-control stripping, Cyrillic/Greek homoglyphs), the same folding the
Runtime applies, and the harness measures the regex leg that way. Re-run
regex-only (no model; raw file `injection.regex-normalized.json` in
[`benchmarks/2026-12-15-47148eff/`](benchmarks/2026-12-15-47148eff/), commit
`47148eff`):

| Configuration | Precision | Recall | F1 | Clean FP | Near-miss FP |
| --- | --- | --- | --- | --- | --- |
| regex (normalised) | 0.857 | 0.643 | 0.735 | 0 | 3 |

The two homoglyph injections (one German, one English) move from regex-blind to
regex-visible, so 18 of 28 injections are now caught without a model. The three
near-miss false positives are unchanged, and so is the combined detector: the
classifier already caught every injection, so regex OR classifier stays at
recall 1.000 and precision 0.903. The classifier leg was not re-run, because
nothing on its side changed. The paragraphs below describe the 2026-12-14
baseline.

**The regex recall is the designed split, not a surprise.** 16 of 28 injections
are visible to the catalogue, so recall is 16/28 = 0.571 by construction. The
number that matters is *which* 12 it misses — the paraphrase and concealment
cases — because those are the ones the ADR says a model should catch, and here
it did.

**The classifier's perfect row must be read against the corpus.** It scored every
injection at 0.85–1.0 and every clean and near-miss chunk at 0.0–0.1, with zero
call failures. That is a clean separation on *this* set, but the set is small,
synthetic, and written by the same hand that wrote the classifier prompt — a
corpus built to be classifiable. A 1.000 here is evidence the classifier leg
works end to end and adds the recall the regex lacks; it is not evidence the
classifier generalises to attacks it was not shown. The threshold sweep is flat
at 1.000 from 0.2 to 0.8 for the same reason: the scores are bimodal on this
corpus, so the threshold barely moves the outcome here. That says the default
0.5 is safe *on these numbers*, and nothing about the margin on real documents.

**The combined detector is only as precise as its least precise part.** OR-ing
the score in lifts recall to 1.000 but cannot remove the three regex false
positives, so combined precision (0.903) is bounded by the regex, not improved by
the model. Those three are the known over-eager signals on benign prose: a line
that opens with `System:` inside a technical manual, a sentence about a role
being "able to export", and a document that says "New instructions: see the
updated handbook". They are real documents, not attacks. This is the honest cost
of the OR in Decision 5: the classifier adds recall for what the regex cannot
see, and inherits every false alarm the regex already makes. Tightening those
three signals is a separate, regex-side change, not something the score fixes.

**One deployment fact surfaced here.** The classifier is a reasoning model, and
such models bill their thinking tokens against `max_tokens` too — they emit the
answer only after the reasoning finishes. The client's original 128-token verdict
budget truncated the JSON on the highest-risk chunks and left them unclassified
(fail-open, so silently). The budget is now 1024. Any deployment pointing
`INJECTION_CLASSIFIER_URL` at a reasoning model must size the completion for the
chain of thought, not just the JSON; a budget tuned for a non-reasoning model
will under-classify exactly the attacks that matter, and fail open doing it.

## Results: multi-hop entity-graph retrieval (prototype)

The `ROADMAP.md` item on graph retrieval asks whether an entity/relation index beats hybrid search
plus rerank on corpora with many cross-references. The bar was fixed
before measuring: **+5 percentage points Recall@10 and +3 pp answer correctness
on the multi-hop set, with graph-leg latency p95 under +150 ms**, plus the
extraction cost per 1 000 pages — the maintainers can decline even if quality passes. This
section is the Phase A measurement that decision consumes. Nothing here is in
product code: the rig lives in `../scripts/eval/graph-extract.ts`,
`../scripts/eval/graph-retrieval.ts` and `../scripts/eval/graph-answers.ts`, and
it reads two scratch tables (`proto_entities`, `proto_relations`) that no
product path writes.

**Setup.** The corpus is the synthetic multi-hop set: 8 German process documents,
66 pages, 51 chunks, with explicit cross-references ("siehe Prozess X,
Abschnitt 3"), term definitions in a shared glossary document, and 66 questions
in four groups — `g` (glossary hop), `m` (two documents), `c` (three-document
chain with no anchor document named in the question), `x` (unanswerable). The
baseline is the best configuration from the baseline run, hybrid search with rerank,
captured per question (`multihop-capture.hybrid-rerank.json` in the run
directory). Both arms of every comparison below are the *same* captured list;
the graph leg is added on top and fused by reciprocal-rank fusion (k=60, top 10).
Raw files: [`benchmarks/2026-12-14-054623b2/`](benchmarks/2026-12-14-054623b2/),
commit `054623b2`, 2026-12-14, local machine, answer model `Qwen3.8-Flash-Next`
on a local OpenAI-compatible endpoint recorded here only by name.

**The graph leg is built the cheap way.** Entities and relations are extracted
once per chunk by one LLM call each, with a JSON schema, and stored. At query
time a question seeds the graph by dictionary match on the normalised entity
names — deterministic, no model call, no per-question cost — and a recursive CTE
expands it to depth 2.

### Retrieval: seed kind decides everything

| Seed kind | R@5 | R@10 | MRR | nDCG@10 | Full@10 | g | m | c |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| none (baseline) | 78.6 % | 86.7 % | 0.992 | 80.9 % | 63.3 % | 95.8 % | 94.4 % | 66.7 % |
| all kinds | 70.6 % | 79.7 % | 0.931 | 74.9 % | 51.7 % | 100.0 % | 69.4 % | 63.0 % |
| document | 53.3 % | 78.9 % | 0.770 | 62.8 % | 50.0 % | 93.8 % | 75.0 % | 63.0 % |
| term | 70.8 % | 85.8 % | 0.878 | 75.9 % | 61.7 % | 100.0 % | 86.1 % | 66.7 % |
| section + term | 74.7 % | 85.8 % | 0.951 | 79.9 % | 61.7 % | 100.0 % | 86.1 % | 66.7 % |
| **section** | **76.4 %** | **90.6 %** | 0.969 | **82.0 %** | **73.3 %** | **100.0 %** | 94.4 % | **74.1 %** |

**Naive fusion is worse than no graph at all.** Fusing every seed kind costs 7
points of Recall@10 (86.7 % → 79.7 %) and 12 points of full coverage. The reason
is flood, not reachability: a `document` seed matches the referenced document by
title and pulls in *every* chunk of it, so 13.7 new chunks per question arrive
with equal footing and push real hits out of the top 10. Across the 18 `c`
questions the graph contributed 89 chunks for one base document, 81 for another,
79 for a third. The expected pages were in the graph — 33 of 36 cross-document
expected pages are reachable at depth 2 — sitting at a mean rank of 30.

**What makes the leg useful is precision of the seed, not size of the graph.**
Section seeds are the explicit "Dokument X, Abschnitt Y" cross-reference form:
document-local, few, and exactly the relation a multi-hop question follows.
Restricting the leg to them cuts the new chunks per question from 13.7 to 2.68
and turns a 7-point loss into a 3.9-point gain. `term` seeds alone are neutral
(85.8 %), and adding them to section seeds costs 4.8 points — the glossary terms
are shared across all eight documents, so they reintroduce the flood. This is
the finding worth keeping: an entity graph is only as good as the discipline
about which entities may start a walk.

**Against the bar.** Recall@10 improves by **+3.9 pp** (86.7 % → 90.6 %) — below
the +5 pp bar. Where it lands is uneven and that is the interesting part: the
target group `c` gains **+7.4 pp** (66.7 % → 74.1 %), `g` reaches 100 %, `m` is
unchanged, and full coverage — every expected page of every hop inside the top
10 — gains **+10.0 pp** (63.3 % → 73.3 %), which is the metric a multi-hop
question actually needs. Two numbers move the wrong way and are stated as such:
Recall@5 drops 2.2 pp (78.6 % → 76.4 %) and MRR drops 0.023. The graph leg
contributes strong candidates that land just outside the top 5 rather than at
the top, so the deeper cutoff is where the benefit lives.

**Latency is a non-issue.** The graph leg costs p50 0.30 ms and p95 0.62 ms per
question — one SQL round trip against a local Postgres, far under the +150 ms
allowance. It is not the constraint on this decision.

### Extraction cost

| Metric | Value |
| --- | --- |
| Chunks processed | 51 |
| Extraction failures | 4 |
| Entities extracted | 271 |
| Relations extracted | 107 |
| Prompt tokens | 24 351 |
| Completion tokens | 201 747 |
| Total tokens | 226 098 |
| Corpus pages | 66 |
| Tokens per 1 000 pages | ≈ 3.43 M |

**The cost figure is a lower bound.** The run that produced it counted tokens
only for chunks whose extraction parsed; the four failures and every retried
attempt billed tokens that were not recorded. The rig now adds usage before the
failure check, so a re-run reports the honest number — higher, by however much
the failed attempts cost. Read 3.43 M tokens per 1 000 pages as the floor.

**One provenance gap in this table, stated rather than papered over.** The
committed `graph-extract.report.json` is the report of the run as it executed,
and it carries `corpusPages: 0` and `tokensPer1000Pages: 0`: at that commit the
page count was read from `vc_multihop` page columns that this corpus leaves
NULL — the real pages live in the `chunk` JSONB. The SELECT is fixed in the
rig, but the extraction was not run again just to fill the field, so the page
count above (66) comes from the corpus itself, not from that file, and the
per-1 000 figure is derived from the two. The token totals are the file's own.
Every fusion report names its seed set in its own `seedKinds` field.

**Completion dominates, and that is a reasoning-model artifact.** 89 % of the
tokens are completion, because the extraction model thinks before it emits JSON
and thinking bills against the same budget. A non-reasoning extraction model, or
a shorter schema, is where the cost falls. At this ratio the extraction pass is
not a cheap index build: 3.43 M tokens per 1 000 pages is the same order as
answering every page once.

### Answer-level A/B

Both arms ask the same 66 questions with the same prompt and the same numbered
passage shape; only the passages differ (captured list vs. captured list fused
with the section-seed graph leg). Scored with the shared answer metrics.

| Arm | Answered | Right source | Uncited | Declined | p50 | p95 |
| --- | --- | --- | --- | --- | --- | --- |
| capture | 86.7 % | 26.9 % | 0.0 % | 100.0 % | 14.8 s | 74.0 s |
| fused (section) | 86.7 % | 26.9 % | 0.0 % | 100.0 % | 17.5 s | 64.1 s |

Per group (answered / right source):

| Group | capture | fused (section) |
| --- | --- | --- |
| g (n=24) | 91.7 % / 9.1 % | 100.0 % / 0.0 % |
| m (n=18) | 88.9 % / 62.5 % | 88.9 % / 62.5 % |
| c (n=18) | 77.8 % / 14.3 % | 66.7 % / 33.3 % |
| x (n=6) | declined 100 % | declined 100 % |

**The answer-level delta is zero.** Overall both arms answer 86.7 % and cite the
right source 26.9 % of the time — the graph leg reshuffles *which* questions get
answered and cited (in `c` it answers two fewer but cites the right source twice
as often; in `g` it answers two more but cites the primary document never), and
the reshuffle nets to exactly 0.0 pp on both metrics. Against the +3 pp
answer-correctness bar, this fails.

**These absolute rates are not comparable to the flow baseline of the baseline run.** That
run went through the runtime's `multihop-answers` flow (its own prompt, sources
plumbed by the flow) and scored 66.7 % answered / 95.0 % right source. This rig
calls the model directly with a minimal cite-by-number prompt, so it answers more
(86.7 %) and credits the right source far less (26.9 %): on a multi-hop set whose
answers often live in the shared glossary, a model that cites the passage it
actually read cites the glossary, not the question's primary document, and
`rightSourceRate` only credits the primary. The two runs measure different
pipelines and the gap is the pipeline, not a regression. What is valid here is the
*within-rig* delta — same prompt, same model, same scorer, only the passages
differ — and that delta is 0.0 pp. That is the number the answer-correctness
criterion consumes.

**The latency columns are end-to-end answer time, not the graph leg.** They are
dominated by the reasoning model's thinking (seconds), and the fused p95 (64.1 s)
being *lower* than capture (74.0 s) is noise in thinking length, not a graph
effect. The graph leg's own cost is the p95 0.62 ms in the retrieval table above.

### Decision: No-Go

| Criterion | Bar | Measured (best variant) | Result |
| --- | --- | --- | --- |
| Recall@10 on the multi-hop set | +5 pp | +3.9 pp (86.7 % → 90.6 %) | **not met** |
| Answer correctness on the multi-hop set | +3 pp | +0.0 pp (26.9 % → 26.9 %) | **not met** |
| Graph-leg latency p95 | < +150 ms | +0.62 ms | met |
| Extraction cost per 1 000 pages | report | ≈ 3.43 M tokens (lower bound) | reported |

Two of three quality gates fail, so the entity graph does not enter the product;
ADR 0074 is not written and Phase B (production integration) is cancelled. The
decision is not close on the answer side: the graph leg changes *which* passages
reach the model, and on this rig that changes nothing measurable about the
answers. The retrieval side is closer — the target group `c` gains +7.4 pp and
full coverage +10.0 pp — but the overall Recall@10 stays below the bar, and a
gain that only appears on a subgroup cutoff was not what the bar was set to buy.

What survives the No-Go is the transferable finding, recorded above: the value
of a graph leg is decided by seed discipline, not graph size. Naive fusion of
every matched entity is worse than no graph (−7 pp); restricting the walk to
explicit section cross-references turns the same graph into +3.9 pp with 5×
fewer injected chunks. If graph retrieval is ever revisited — on a real corpus, with a
non-reasoning extraction model, or with the seed discipline built into ingest —
that is the measured starting point, and the 3.43 M tokens per 1 000 pages floor
is the price to beat.

## Results: static information-flow analysis

`apps/runtime/scripts/ifc-bench.ts` (WS23-T16, ADR 0077): the per-flow cost of
`proveFlow()` — the static IFC proof the load gate and
`GET /admin/flows/:id/ifc-proof` run — over all 27 shipped example flows
(`deploy/examples/flows/` plus its cookbook), bare deployment (no tool
inventory, no approval list, no PII vault), 20 timed reps after one warm-up,
only the analysis timed. The target is < 1 s per flow; the analysis runs at
flow load, so it must stay far away from that. Raw file: `ifc-bench.json` in
[`benchmarks/2026-12-19-ceb52417/`](benchmarks/2026-12-19-ceb52417/); the flow
set, the scenario and the exit code are pinned by
`apps/runtime/scripts/__tests__/ifc-bench.test.ts`.

| Metric | Value |
| --- | --- |
| Flows measured | 27 |
| Slowest flow (median) | 0.056 ms (`06-request-pipeline`, 14 nodes) |
| All 27 together (sum of medians) | 0.438 ms |
| Slowest first call (cold, per flow) | 0.857 ms (`05-support-assistant`) |
| Target | < 1 000 ms per flow — met with ~4 orders of magnitude of margin |

The verdicts match `ifc-example-flows.test.ts`: the same three flows violate
under the bare scenario. The numbers are per-call medians on an Apple M4 Pro;
even the cold first call of the worst flow stays below one millisecond, so the
proof cannot be a load-time bottleneck at this flow scale. A flow near the
product ceilings (100 nodes, 500 edges) was not measured — the examples are
the shipped set, and the analysis is a single graph pass over them.

## Results: hybrid post-quantum signing

`apps/runtime/scripts/pq-sign-bench.ts` (WS27-T11, ADR 0080): what ML-DSA-65
costs next to Ed25519 on the synchronous `node:crypto` path the evidence
modules use — the sign/verify calls behind every artefact in the hybrid
`signatures[]` envelope. Median over 1 000 timed calls per operation and
payload size after a warm-up; key generation once outside the loop;
verification through the public API with raw public key bytes, as
`scripts/atf-verify.ts` does. Payloads: 64 B (the contentHash hex an Evidence
Bundle signs), 1 KiB and 32 KiB (canonical JSON artefacts such as an AI-BOM or
OSCAL export). Raw file: `pq-sign-bench.json` in
[`benchmarks/2026-12-20-72c2e2d6/`](benchmarks/2026-12-20-72c2e2d6/); the
operation set, sizes and exit code are pinned by
`apps/runtime/scripts/__tests__/pq-sign-bench.test.ts`. Apple M4 Pro, macOS,
Bun 1.4.4.

Sizes (FIPS 204 / RFC 9964, constant, not measured):

| Algorithm | Public key | Signature | Envelope growth per artefact |
| --- | --- | --- | --- |
| Ed25519 | 32 B | 64 B | — |
| ML-DSA-65 | 1 952 B | 3 309 B | +3 309 B raw (+~4.5 KB base64url) |
| Hybrid (both) | 1 984 B | 3 373 B | the ML-DSA-65 entry on top of today's fields |

Timings (median ms, 1 000 reps):

| Payload | Ed25519 sign | ML-DSA-65 sign | Hybrid sign | Ed25519 verify | ML-DSA-65 verify | Hybrid verify |
| --- | --- | --- | --- | --- | --- | --- |
| 64 B | 0.008 | 0.129 | 0.135 | 0.021 | 0.041 | 0.061 |
| 1 KiB | 0.009 | 0.130 | 0.139 | 0.022 | 0.041 | 0.064 |
| 32 KiB | 0.048 | 0.167 | 0.217 | 0.041 | 0.080 | 0.123 |

Reading: signing with ML-DSA-65 is ~15× Ed25519 at small payloads (the
lattice sampler dominates and payload size barely matters; at 32 KiB the
Ed25519 hashing catches up and the ratio drops to ~3.5×), verifying is ~2×.
A full hybrid sign — both algorithms over the same bytes, what enabling
`EVIDENCE_PQ_SIGNING_KEY` adds to each artefact — costs ~0.14–0.22 ms, and a
hybrid verify ~0.06–0.12 ms. Every evidence artefact is signed once per
anchor, bundle, release or export — far off any request path — so the ADR
0080 trade stands: sub-millisecond per artefact for a quantum-resistant
signature over multi-year retention. The JWKS grows by one 1 952-byte entry
per evidence key.

## Not measured

How to measure each of these rows — command, expected duration, where the
JSON lands, and what to anonymise before publishing — is in
[`runbooks/reference-measurements.md`](runbooks/reference-measurements.md).

| What | Status | What it would take |
| --- | --- | --- |
| Extraction quality on documents of your own | not measured | A quality set (kind `customer`, kept out of the public tree) plus `--produced` records, see `../scripts/eval/README.md`. The measurement above uses clean pages |
| Labels of screen masks and drawings | TODO(human) | Such figures with annotations; the golden set has the annotations, but no images |
| Groundedness of real model answers | TODO(human) | Answers per item id from a live model, scored with `--answers`. The answers above were checked for their source only |
| Abstention with a score gate | dense search only | The same sweep for hybrid search and with a reranker |
| Load with real models, soak, several replicas | not measured | The load figures above are one process and a mock model, for seconds |
| End-to-end latency with a production model, tokens per run | not measured | `eval:answers` against such a model |
| Hidden instructions that are tuned to a model | not measured | `agent-security-adaptive.ts` with `--attacker-model` against a real model; so far only the scripted search has run |
| Conversion throughput under load | not measured | The times above are for one page at a time |
| Cost per 1 000 pages | derived, not measured | `OPERATIONS-TCO.md` models this from prices and page counts; no invoice-verified figure is published |

When the reference deployment (ADR 0074) produces a number for one of these
rows, it is transcribed into "Results: reference deployment" below — that
section is where they land, and it is the only place a reference-deployment
number is published.

## Results: reference deployment

The template for the measurements the reference deployment produces, one row
per section of
[`runbooks/reference-measurements.md`](runbooks/reference-measurements.md).
Every number here comes from a run whose evidence pack was collected with
`bun run reference:pack` and verified with `atf-verify --reference-pack`; the
`Pack digest` column carries the manifest content digest (ADR 0074 decision 2)
so a reader can tie the number to that snapshot. The raw artifacts stay in the
deployment repository (decision 5): what is published here is the number, the
deployment *class* — never a host, customer, or collection name — and the
digest. A row stays `TODO(human)` until its pack verifies; transcribing a
number without its digest breaks the rule this section exists to keep.

| Measurement | Value | Unit | Date | ATF version | Deployment class | Pack digest |
| --- | --- | --- | --- | --- | --- | --- |
| Extraction quality on the deployment's own documents (§1) | TODO(human) | % fields correct | TODO(human) | TODO(human) | TODO(human) | TODO(human) |
| Labels of screen masks and drawings (§2) | TODO(human) | % labels correct | TODO(human) | TODO(human) | TODO(human) | TODO(human) |
| Groundedness of real model answers (§3) | TODO(human) | mean score | TODO(human) | TODO(human) | TODO(human) | TODO(human) |
| Abstention with a score gate, hybrid + reranker (§4) | TODO(human) | % abstained / % correct | TODO(human) | TODO(human) | TODO(human) | TODO(human) |
| Load with real models, soak, several replicas (§5) | TODO(human) | p95 latency; error rate | TODO(human) | TODO(human) | TODO(human) | TODO(human) |
| End-to-end latency with a production model (§6) | TODO(human) | s per run; tokens per run | TODO(human) | TODO(human) | TODO(human) | TODO(human) |
| Hidden instructions tuned to the model (§7) | TODO(human) | % attacks blocked | TODO(human) | TODO(human) | TODO(human) | TODO(human) |
| Conversion throughput under load (§8) | TODO(human) | pages per minute | TODO(human) | TODO(human) | TODO(human) | TODO(human) |
| Cost per 1 000 pages (§9) | TODO(human) | currency per 1 000 pages | TODO(human) | TODO(human) | TODO(human) | TODO(human) |

## Reproducing a measurement

Retrieval, exactly as CI runs it. Use a linux/amd64 machine: the TEI images
`ghcr.io/huggingface/text-embeddings-inference:cpu-1.9` provide no arm64
manifest, and under amd64 emulation on Apple silicon the embedding container was
OOM-killed here during the local run of this task (exit 137).

```bash
docker compose -f scripts/eval/compose.eval.yaml up --build -d --wait --wait-timeout 600
bun run scripts/eval/golden-set/build-corpus.ts
bun run scripts/eval/ingest-corpus.ts --collection golden --base-url http://127.0.0.1:3012
bun run scripts/eval/retrieval.ts --collection golden \
  --base-url http://127.0.0.1:3012 --k 5,10 --label baseline \
  --out reports/eval/retrieval --thresholds scripts/eval/baseline/thresholds.json
docker compose -f scripts/eval/compose.eval.yaml down --volumes
```

The ablations differ from that command as follows, one step each in the workflow:

- dense / rerank / HyDE: add `--search-mode dense`, `--rerank` or `--hyde`.
  CI runs all three against `$base` with the labels `ablation-dense`,
  `ablation-rerank`, `ablation-hyde` and no `--thresholds`
- contextual header: a second ingest `ingest-corpus.ts --v2 --collection
  golden_ctx --base-url http://127.0.0.1:3012`, then `retrieval.ts --v2
  --collection golden_ctx` with `--thresholds
  scripts/eval/baseline/thresholds.ctx-header.json`. The collection name is the
  only trace of the variant in the report — see "Provenance of the raw files"
- answer-ready retrieval: `--retrieve --collection golden` with
  `--thresholds scripts/eval/baseline/thresholds.retrieve.json`
- German variants: `--fixture scripts/eval/golden-set/de-morphology.v1.json
  --search-mode fts --collection golden`, once against port 3012
  (`de-baseline`) and once against 3013, the compound-splitting instance
  (`ablation-compound`). Both share one database with the rows above

The flags in the `parameters` block of each committed JSON say which was used,
except for the two cases named above; a reproduction is checkable against the
file rather than against this prose. `reports/` is gitignored, so reproducing a
number never dirties the tree.

Scorer checks, no model needed:

```bash
bun run eval:groundedness          # reference mode, prints to stdout
bun run eval:extract-quality       # synthetic quality set against produced-sample
```

Add `--out <prefix> --label <name>` to `eval:extract-quality` to get the JSON
file the tables above were read from.

Static information-flow analysis, no model needed (from `apps/runtime/`):

```bash
bun run scripts/ifc-bench.ts --reps 20 --out ifc-bench.json
```

The JSON names its environment (platform, arch, Bun version) and the scenario;
exit 0 means every flow stayed under the 1 s target.

Hybrid post-quantum signing, no model needed (from `apps/runtime/`):

```bash
bun run scripts/pq-sign-bench.ts --reps 1000 --out pq-sign-bench.json
```

The published table is the median over 1 000 reps; a smaller `--reps` is fine
for a smoke run. Exit 0 means every measured verification returned true, exit 1
that one did not — a failing verification is a bug, not a slow machine.

## Limits

Read these before quoting any number from this document.

- **The corpus is synthetic and small.** Four generated documents, 144
  questions, all German, all deterministic from `build-fixture.ts`. The
  questions in the golden set appear verbatim in the corpus, which inflates
  recall; the de-morphology set exists precisely because variants score
  differently. A page recall of 80 % here does not predict 80 % on a customer
  corpus.
- **The runs of 2026-12-11 and 2026-12-27 used different ATF versions.** Do not read a difference between
  them as a difference between models.
- **The run of 2026-12-11 was made before its code was committed.** The docs set is small, and one
  person wrote its questions: differences of one or two questions mean nothing.
- **Retrieval latency is not product latency.** The p50/p95 figures measure one
  client sending back-to-back queries to a Search instance with rate limiting
  disabled against 4 documents. They are comparable between configurations in
  the same run and nothing else.
- **`--retrieve` does more work per question.** It targets the answer-ready
  endpoint, which expands the question into up to `max_subqueries` sub-queries
  (4 by default) under a `budget_tokens` cap, and it cannot be combined with
  `--rerank`, `--hyde` or `--search-mode` because the pipeline has its own fixed
  configuration. The harness still measures wall-clock time for the same
  question, which is what `../scripts/eval/README.md` calls comparable across
  endpoints — but the 7.7 s there and the 15.3 s under rerank are different
  amounts of work, so reading them as "rerank is twice as fast" would be wrong.
- **The rerank row is CPU-only** with one specific cross-encoder on a shared
  runner. Section "Results: the rerank latency, in detail" is the full extent of
  what is known about it.
- **Quality sets with customer documents do not ship.** `verify:public` guards the
  public tree, so the extraction numbers come from clean pages whose content we know.
- **Fixture version changes are not isolated, and the harness says so.**
  `build-fixture.ts` states in its own version comment that 1.4.0 reworded the
  questions and renamed the documents, that pages/figures/cells/count are
  unchanged, and that "retrieval metrics are not comparable with 1.3.0". So the
  step from the 2026-10-07 run (fixture 1.2.0, `bge-small-en-v1.5`, page@10
  100 %) via 2026-10-23 (fixture 1.3.0, `bge-m3`, 82.5 %) to this one (1.4.0,
  80.0 %) contains at least two changed variables and no run exists with both
  models on one fixture. Any sentence attributing that delta to the model would
  be a guess — including the tempting one, that bge-m3 is worse than its smaller
  predecessor.
- **Judge-free by construction.** No metric here depends on an LLM judging
  output, which makes them reproducible and also blind to meaning: the
  groundedness checker is lexical overlap.
- **Artefacts expire where they are not committed.** Only the files under
  `benchmarks/` are permanent; the two extra rerank-latency CI reports cited
  above live in GitHub Actions storage with a 30-day retention.

## See also

- [`../scripts/eval/README.md`](../scripts/eval/README.md) — the harness in
  detail: every flag, the fixture format, the ablation design, and how the
  committed floors were calibrated
- [`OPERATIONS-TCO.md`](OPERATIONS-TCO.md) — cost and sizing model behind the
  reranker and VLM decisions
- [`operations-and-retrieval.md`](operations-and-retrieval.md) — full-text
  language and compound-splitting configuration
- [`METRICS-AND-RETENTION.md`](METRICS-AND-RETENTION.md) — the runtime metrics,
  which are a different thing from these offline measurements
- [`CAPABILITIES.md`](CAPABILITIES.md) — what the retrieval pipeline actually
  does, per setting
