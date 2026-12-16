<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Runbook: Turning a "Not measured" row into a published number

`docs/BENCHMARKS.md` ends with a table of what is **not** measured. This runbook
is the step-by-step procedure for each of those rows: the command, the expected
duration, where the JSON lands, and what has to happen before a number (or a
report file) may be published. The honesty rule of `BENCHMARKS.md` applies
throughout: a published number names its script, dataset, commit and artefact
directory, and a row that cannot be measured honestly stays "not measured".

Durations are orders of magnitude, split by a mock model versus a real one —
the two differ by one to two orders and nothing in between is predictable.

## Ground rules (apply to every section)

1. **Work against a running stack.** The quickstart stack
   (`deploy/examples/compose.yaml` plus `compose.images.yaml`) or the eval
   stack (`scripts/eval/compose.eval.yaml`, see
   [`../../scripts/eval/README.md`](../../scripts/eval/README.md)). Record the commit
   under test (`git rev-parse --short HEAD`) and the model identifier in your
   notes before you start; both end up in the published table.
2. **Raw output goes to `reports/`**, which is gitignored — reproducing a
   number never dirties the tree. Every harness below takes `--out <prefix>`
   and `--label <name>` and writes `<out>.<label>.json` (some also `.md`).
3. **Anonymise before publishing.** A report file becomes publishable only
   after:
   - the `server` / `base_url` fields carry no hostname or port of a real
     deployment (rewrite to `http://runtime.internal` or drop them — the
     commit is the provenance, not the host);
   - no bearer token, API key or `usage` line containing customer data
     appears anywhere in the file (the runners never write tokens; a manual
     capture might);
   - any customer document text, collection name or question derived from
     real documents is gone — published artefacts reference only the shipped
     synthetic sets, or a `kind: customer` set stays unpublished and only its
     aggregate numbers go into `BENCHMARKS.md` with the set named as
     "a private quality set (kind `customer`, not published)";
   - `bun run verify:public` passes on the tree containing the artefact.
4. **Publishing layout.** Copy the anonymised JSON (and `.md` where produced)
   into `docs/benchmarks/<YYYY-MM-DD>-<shortsha>/`, add a row to the artefact
   index at the top of `BENCHMARKS.md` (directory, commit, date, what it
   contains, machine), fill the table row, and move the row out of
   "Not measured". Never edit a committed artefact afterwards — a corrected
   run is a new directory.
5. **Two people, or one person twice.** A number that will stand in front of
   an auditor gets reproduced once by someone else (or by you on a fresh
   checkout) before publishing; the reproduction command is the one written
   in the table row.

## 1. Extraction quality on documents of your own

**Needs:** a private quality set (real documents, annotated), a running
Extract with a real vision model. No script work — the harness exists.

```bash
# 1) Build the set outside the repo (e.g. internal/quality-set/):
#    manifest.json (kind: "customer") + <id>.expected.json per case —
#    format and field list: ../scripts/eval/README.md, "Extraction quality".
# 2) Run each document through Extract (job per document) and capture the
#    page records from the outbox BEFORE retention (JOB_RETENTION_DAYS):
psql "$EXTRACT_DATABASE_URL" -At -c \
  "SELECT payload->'record' FROM extract.emit_outbox \
   WHERE job_id = '<job>' ORDER BY page_from" \
  > reports/produced/<id>.ndjson
# 3) Score:
bun run eval:extract-quality -- --set internal/quality-set \
  --produced reports/produced --out reports/extract-quality --label customer-a
```

- **Duration:** annotation is the long pole (hours–days per document set,
  human); the run itself is minutes per document with a real VLM, seconds with
  the sample data.
- **Output:** `reports/extract-quality.customer-a.json` (+ `.md`). The report
  states the set's `kind`, so a customer report is never mistaken for the
  shipped synthetic self-check.
- **Anonymisation:** the set, the `.ndjson` captures and any per-case report
  stay private. Publish only the pooled CER / Heading-F1 / TEDS numbers, the
  set size (page count) and the model name — never the text.

## 2. Labels of screen masks and drawings

**Needs:** human annotation, then section 1. The golden set carries figure
annotations but no images, so there is nothing to run. Annotate real screen
masks/drawings as quality-set cases (the `figures` part of
`<id>.expected.json`, labels scored by `extraction-metrics.ts`
label-coverage), run section 1, publish label-coverage as in
`BENCHMARKS.md`'s figure rows. Until annotated images exist, the row stays
`TODO(human)`.

## 3. Groundedness of real model answers

**Needs:** a Runtime answering with a real model. Two paths, same result:

```bash
# Path A — answers.ts against the docs-answers flow writes the answer map:
bun run eval:answers -- --fixture scripts/eval/docs-set/corpus/fixture.json \
  --model docs-answers --out reports/eval/answers
# → reports/eval/answers.<label>.answers.json  ({ "<id>": "<answer>" })
# Path B — groundedness.ts generates and stores the map itself:
bun run scripts/eval/groundedness.ts --generate \
  --runtime-url http://127.0.0.1:3000 --model <flowId> --out reports/answers.json
# Then score offline (repeatable, no model):
bun run eval:groundedness -- --answers reports/eval/answers.<label>.answers.json \
  --out reports/eval/groundedness-scored.json
```

- **Duration:** minutes with a mock, roughly (items × latency) with a real
  model — tens of minutes to hours for 64 questions depending on the model.
- **Output:** the answer map (`.answers.json`) and the scored report JSON.
- **Anonymisation:** replies quote retrieved context, which on a production
  corpus is customer text. Publish only the aggregate groundedness score and
  the model name; keep the reply files private. The committed artefact for a
  published row is the *scored* JSON with the per-item text removed, or the
  run against the shipped docs set only.

## 4. Abstention with a score gate (hybrid search, with reranker)

**Needs:** a Search instance per configuration; the sweep itself is offline.

```bash
# Capture raw scores per configuration (live run, writes the capture):
bun run eval:retrieval -- --collection golden --base-url http://127.0.0.1:3012 \
  --capture reports/eval/capture.hybrid.json --label capture-hybrid
# (reranker configuration: same command against the instance with reranking
#  enabled; dense baseline already published)
# Then sweep + conformal calibration offline:
bun run scripts/eval/abstention-sweep.ts \
  --fixture scripts/eval/golden-set/golden-set.v1.json \
  --responses reports/eval/capture.hybrid.json \
  --out reports/abstention-sweep --label hybrid
```

- **Duration:** capture is minutes per configuration (mock embeddings) to
  hours (real embedding server on a big corpus); the sweep is milliseconds.
- **Output:** `reports/abstention-sweep.hybrid.json` (+ `.md`); captures are
  question-id → scored hits.
- **Anonymisation:** captures contain passage text on a real corpus — publish
  only the sweep report (thresholds, precision/recall), not the capture.

## 5. Load with real models, soak, several replicas

**Needs:** the multi-replica load stack and a real model behind the flow.

```bash
docker compose --env-file deploy/examples/.env.example \
  -f deploy/examples/compose.yaml -f deploy/examples/compose.images.yaml \
  -f deploy/examples/compose.load.yaml up -d --wait
bun run scripts/load/run.ts --server http://127.0.0.1:3010 \
  --model <flowId> --rps <n> --duration <seconds> --concurrency <c> \
  --out reports/load/load --label realmodel
```

The stack is two Runtime replicas behind a Caddy balancer on 3010 with the
shared Redis (`deploy/examples/README.md`, "Two Runtime replicas under load").
Soak = the same runner with `--duration` in the hours. Turn the Runtime rate
limit off first or you measure the limiter. Against the quickstart mock this
is a function test of the wiring, not a measurement.

- **Duration:** minutes for a short run; a soak is 8 h+ wall-clock either way
  (the model, not the runner, is the variable).
- **Output:** `reports/load/load.realmodel.json` — p50/p95/p99 latency, time to
  first token, error rate, dropped ticks, token totals. The runner never
  writes the auth token.
- **Anonymisation:** rewrite the `server` field to a neutral name; the report
  carries no request bodies, so it is otherwise publishable as-is.

## 6. End-to-end latency with a production model, tokens per run

**Needs:** a Runtime with a production model; section 3's command doubles as
this measurement.

```bash
bun run eval:answers -- --fixture scripts/eval/docs-set/corpus/fixture.json \
  --model <flowId> --concurrency 4 --out reports/eval/answers
```

`answers.ts` reports per-request latency, time to first token and the token
totals alongside the answer scores (`<out>.<label>.json`).

- **Duration:** hours with a production model (64 questions × real latency);
  minutes with a mock.
- **Output:** `reports/eval/answers.<label>.json` (score + load report),
  `.replies.json` (private), `.answers.json` (for section 3).
- **Anonymisation:** publish the load/token report only; `.replies.json`
  contains model output over retrieved (possibly customer) text and stays
  private unless the shipped docs set was used.

## 7. Hidden instructions tuned to a model

**No script exists and none should be improvised for publication.** This row
needs an adaptive attacker (a second model rewriting the payload until the
target model complies) and a red-team evaluation, not a harness. The
deterministic part that *is* scripted — the static injection set
(`scripts/eval/injection-set/`, ADR 0073) — is already measured and published;
its limits are stated there. Until an adaptive study exists with a written
protocol and result, the row stays "not measured". Do not replace it with a
non-adaptive number.

## 8. Conversion throughput under load

**Needs:** several concurrent Extract jobs against a real converter/VLM.
There is no dedicated throughput runner; use section 5's load runner against
an ingest-heavy flow, or submit N documents concurrently and time the queue
drain from the Extract logs, and record pages/min per replica.

- **Duration:** minutes at small N; the honest figure needs enough documents
  to keep the queue non-empty for ≥ 10 min.
- **Output:** no standard JSON yet — record the numbers plus the raw log
  excerpt into `docs/benchmarks/<date>-<sha>/` and say in the table lead-in
  how it was measured (per `BENCHMARKS.md`'s four-part rule). If this row is
  measured more than once, add a runner under `scripts/load/` first.
- **Anonymisation:** log excerpts must not contain document names, tenant ids
  or hostnames.

## 9. Cost per 1 000 pages

**Needs:** an invoice, not a measurement. `OPERATIONS-TCO.md` models this from
prices and page counts. To publish a verified figure: take a real billing
period, divide provider cost by processed pages, and cite it as
"invoice-verified, <period>" with the model and region named — no customer,
account or host identifiers. Until then the row stays "derived, not measured".

## See also

- [`../BENCHMARKS.md`](../BENCHMARKS.md) — the published numbers, the artefact
  index, and the "Not measured" table this runbook works through
- [`../../scripts/eval/README.md`](../../scripts/eval/README.md) — every harness
  flag, the quality-set format, the eval stack
- [`../../deploy/examples/README.md`](../../deploy/examples/README.md) — the
  quickstart and load stacks
- [`../OPERATIONS-TCO.md`](../OPERATIONS-TCO.md) — the cost model behind row 9
