<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 46. Verifiable claim-level grounding

Date: 2026-12-08

## Status

Accepted (2026-12-09). Implemented as tasks T3.2–T3.5 (claim decomposition,
verifier backends, answer-stage modes, receipt attestation); the shape below
is what landed. Depends on [ADR-0029](0029-verifiable-execution-receipts.md) (receipt
payload and COSE envelope) and on the structured-output judge plus the
calibration tooling landed as tasks T2.2/T2.3.

## Context

Groundedness today answers a different question than the one an auditor asks.
`checkGroundedness` (`apps/runtime/src/graph/groundedness.ts:250`) splits the
answer into sentences and, for each sentence, counts which fraction of its
content tokens appears anywhere in the union of all retrieved source tokens. A
sentence is "grounded" at a support fraction of 0.6, the answer passes at a
share of 0.7. That is lexical containment, not entailment, and it has three
properties that make it unusable as evidence:

1. **It cannot say "contradicted".** A sentence that the sources refute scores
   exactly like a sentence the sources confirm — the tokens are there either
   way. The one output dimension is `supported | unsupported`.
2. **It is bag-of-words.** "The contract was terminated in 2024" is fully
   supported by a source containing "the 2024 contract renewal was approved".
   Word order, negation and numbers-as-relations are invisible to it.
3. **Its granularity is the sentence, and its unit of proof is nothing.** The
   `unsupported` list carries the sentence text and a support fraction
   (`SentenceVerdict`, line 190). Nothing records *which* passage was
   consulted, so a downstream reader cannot re-check a verdict without
   re-running the check against the same retrieval results — which are not
   retained.

The gate is also structurally blind to citations even though the platform has
them. `CitationRegistry` assigns every retrieved document a global 1-based
number `[n]`, and `CitationEvidence` carries `document_id`, `chunk_id`,
`char_start`/`char_end`, `page` and `section`. The groundedness gate never sees
any of it: `postprocessAttempt` (`graph/handlers/llm-attempt-postprocess.ts:1240`)
builds `sources: string[]` by concatenating `state.toolResults` and tool
messages, and the answer's own `[n]` markers are not parsed. So the answer
cites, and the gate checks something else entirely.

The `llm` scorer (`checkGroundednessLlm`, line 447) already reaches for a real
judgement — `generateObject` with `{ score, unsupportedClaims, reasoning }` —
but it returns a single score for the whole answer (`checkedSentences: 1`), it
has no failure handling at all (a judge outage or a `NoObjectGenerated` throws
out of `evaluate`, through `postprocessAttempt`, and becomes an *attempt*
error), and its verdict is not attributable to any passage either.

Meanwhile the two pieces a real design needs have just landed. T2.3 gave us a
judge protocol with a version, model id and prompt hash on every verdict
(`eval/llm-judge.ts`, `JUDGE_VERSION`), plus a pairwise mode. T2.2 gave us
`judge calibrate` (Cohen's κ, Spearman's ρ) and a split-conformal threshold
computation in `scripts/eval/abstention-sweep.ts` (`conformalThreshold`, rank
`⌈(1−α)(n+1)⌉`). A per-claim verdict is the first groundedness output that can
be calibrated at all, because it is a categorical label rather than a float
nobody agreed on.

What is *not* in the repo, verified: no NLI or entailment code, no TEI
`/predict` call (only `/rerank`, `/tokenize`, `/embed`), no claim or
groundedness field in `DecisionReceiptPayload` (version 1), and no
`abstain`-style behaviour in the runtime — `abstain` exists only in the eval
scripts as a property of a *question*, never as a runtime answer mode.

## Decision

### 1. The unit of proof is the atomic claim, not the sentence

The answer is decomposed into claims (`graph/claims/decompose.ts`, T3.2). Each
claim carries `id`, `text`, `char_span` into the answer, and the `citation_markers`
(`[n]`) that appear inside it. Decomposition is deterministic over sentences
first; an LLM decomposer (`generateObject`) is used only when
`GROUNDING_DECOMPOSER_MODEL` is set. Sentences are not claims: a compound
sentence with two citations becomes two claims, so that one unsupported conjunct
cannot vouch for the other.

Claims keep their `char_span` because the answer is what the user received, and
a receipt that says "3 of 11 claims unsupported" has to be checkable against
the bytes of that answer.

### 2. Three verdicts, and `unverifiable` is not a synonym for `unsupported`

Per claim: `supported`, `contradicted`, `unverifiable`.

- `supported` — the cited evidence entails the claim.
- `contradicted` — the cited evidence states otherwise. This is a *different
  user-facing outcome* from "no evidence": it means the model got it wrong
  against material it had, which is the failure a reviewer most needs to see.
- `unverifiable` — no cited evidence, no usable evidence, or the verifier
  declined. Sub-causes are distinguished in the trace, never merged into
  `contradicted`.

The existing binary `passed`/`score` output stays exactly as it is for
`GROUNDEDNESS_TYPE=lexical|semantic|llm`. The three-way verdict exists only
under the new type (see §6).

### 3. A `ClaimVerifier` interface with three backends

```
verify(claim, evidence[]) → { verdict, score, evidence_span }
```

`evidence_span` names the passage that carried the verdict, so a verdict is
re-checkable without re-running retrieval.

- **`nli-http`** — a classification endpoint serving premise/hypothesis pairs
  (e.g. TEI `/predict`), configured by `GROUNDING_NLI_URL` and
  `GROUNDING_NLI_MODEL`, called through `egressFetch` (R2.10 — raw `fetch` is
  pinned out of `apps/runtime/src` by `bun run check:raw-fetch`) with an
  `AbortSignal.timeout(...)` like the citation-check client
  (`routes/citation-impact.ts:205`).
- **`llm`** — the existing judge, with a per-claim structured-output schema
  instead of the whole-answer one.
- **`lexical`** — `checkGroundedness` reused as the emergency backend, so the
  claims path can always produce *something* and never has to be the reason a
  request fails.

**Local NLI first, LLM as fallback.** This is a cost decision and it is the
point of the ordering: an NLI call is a small fixed-size POST per
(claim, evidence) pair and runs on the same class of hardware the reranker
already occupies; an LLM judge is a full generation per claim, on the token
meter, and it is the same model family that produced the answer — which makes it
a weak witness against its own output. `llm` is the fallback for deployments
that run no local classifier, not the default choice.

### 4. Verifier failure is a policy, not an exception

`GROUNDING_FAIL_MODE=open|closed`, default `open`.

- `open` — a verifier error yields `unverifiable` for the affected claims and
  the answer is delivered. The existing `llm` scorer's behaviour (throw, become
  an attempt error, retry, possibly fail the flow) is explicitly *not* carried
  over: an unavailable classifier must not turn into a 500 for an answer that
  was already generated and streamed.
- `closed` — claims that could not be verified count against the ratio, so a
  verifier outage degrades into abstention rather than silence.

`open` is the default because it matches the current gate, which treats
"no sources" as a pass (`noSources: true`, `score: 1`) precisely so grounding
never blocks a flow it cannot assess.

### 5. Abstention is calibrated, not hand-set

`GROUNDEDNESS_MODE` gains `abstain`. When the ratio of `supported` claims falls
below the threshold, a configurable abstention answer replaces the answer,
carrying the reason and the sources. `annotate` (trace and metric only) and
`block` (append the footer) keep today's behaviour; `block` is extended to list
claims rather than sentences.

The threshold is not a number we invent. `scripts/eval/abstention-sweep.ts`
already computes a split-conformal threshold at a target error rate α from a
calibration set, and `judge calibrate` reports κ/ρ between judge and human
labels. The ADR's position: **an `abstain` threshold is only shippable if it was
produced by that sweep against a labelled set for that deployment's flows**, and
the reported α, the set version and the resulting κ/ρ go into the release notes
with it. A threshold chosen by intuition is a knob that will be set to whatever
makes the demo look good.

### 6. Opt-in, additive, and off where it matters

`GROUNDEDNESS_TYPE` gains the value `claims`. The default stays `lexical`. The
claims path runs only when `GROUNDEDNESS_ENABLED=true` **and**
`GROUNDEDNESS_TYPE=claims`. Neither deployment repository enables the gate — one
sets `GROUNDEDNESS_ENABLED=false` explicitly, the other leaves it at its
default — so the gate is not even constructed there (`createGroundednessGate`
returns `undefined` when `enabled !== true`) and the cost of this feature is
zero. Every new variable is absent-by-default.

### 7. The receipt section is optional, hashed, and does not bump the version

`DecisionReceiptPayload` gains an optional `grounding` field, `null` when the
feature is off: `verifier` (type and model), `claims[]` with `claim_hash`
(sha256 over the claim text), `verdict`, `score`, `evidence_ref` (source,
document id, chunk id, span) and `evidence_hash`, plus `supported_ratio`.

`DECISION_RECEIPT_VERSION` stays **1**. Reading `receipts/types.ts` and
`scripts/atf-verify.ts` settles it: the version JSDoc says "bump on
*incompatible* field changes", and an added optional field is not one —
`atf-verify`'s receipt mode verifies the COSE signature and (optionally) the
Merkle inclusion proof, then decodes the payload CBOR map only for display
against a fixed summary key list. It re-hashes no payload field and tolerates
unknown keys. Bumping the version would invalidate every existing receipt for a
change that provably does not.

The PII rule of the module holds: the section carries hashes, ids, spans,
verdicts and ratios — never claim text and never evidence text. That is why
`claim_hash` and `evidence_hash` exist instead of the strings themselves, and it
is why `--check-evidence <file>` is an *optional* flag on `atf-verify`: a
verifier who possesses the passages can confirm the hashes, and one who does
not still gets a signature-valid, self-consistent receipt.

### 8. Streaming behaves as it does today, and we say what that means

The gate runs in `postprocessAttempt`, after the last token is streamed and
before `sendFinish`; in `block` mode the footer is written into the still-open
stream via `runtime.onToken`. There is no incremental scoring and no
stream-specific skip, and the claims path inherits that exactly. The
consequence is stated plainly rather than hidden: **in `abstain` mode the user
has already seen the answer when the decision to withhold it is made.** For a
streamed response, `abstain` therefore appends the abstention notice — it
cannot retract text that was already sent. Only a non-streamed response can be
replaced outright. Nodes with `config.outputSchema` are out of scope:
`llm-structured.ts:33` states that no groundedness gate applies there, and this
ADR does not change that.

## Consequences

- **What this makes possible for the first time:** a signed statement of the
  form "this answer contained 11 claims; 9 were supported against chunk
  `X@rev7` chars 120–640, 1 contradicted it, 1 had no cited evidence", which a
  third party can check against the hashes without trusting the runtime's
  logs — and which can be scored against human labels with the κ/ρ tooling
  that already exists.
- **Cost becomes a first-order knob.** Per-claim verification multiplies the
  number of verifier calls by claims × evidence pairs. The NLI-first ordering
  and `maxSourceChunks`-style caps are the containment; the `llm` backend on a
  long answer is genuinely expensive and the documentation will say so.
- **`contradicted` needs a consumer.** Control renders `groundedness` today as
  score/passed/unsupported counts; a three-way verdict plus per-claim hashes is
  a richer object than that panel shows. Surfacing it is follow-up work, not
  part of this decision — the trace and the receipt carry it first.
- **Known limits, stated rather than discovered later.**
  - Claim decomposition is itself a judgement. A deterministic sentence splitter
    under-splits compound claims; an LLM decomposer can merge or invent. The
    decomposer's identity must appear in the trace so a verdict can always be
    read as "relative to this decomposition".
  - Verifying a claim only against the evidence the answer *cited* measures
    citation consistency, not truth: a claim can be `supported` by a passage
    that is itself wrong, and a correct claim with a missing citation comes out
    `unverifiable`.
  - `evidence_hash` binds a passage at a revision. Sources move: the citation
    index and `POST /v2/citations/check` already model `changed`/`removed`, and
    a grounding receipt ages the same way a citation does. `atf-verify` will
    report a hash mismatch as "the evidence is no longer what it was", not as a
    forged receipt.
  - Multilingual and morphologically rich text is where the `lexical` fallback
    is weakest (the eval corpus has a whole German-morphology set for this
    reason); a deployment that falls back to `lexical` under `claims` gets a
    weaker verdict distribution and should expect `unverifiable` to be inflated.
  - Adversarial input can *game a low bar*: an answer padded with short,
    trivially-supported claims raises `supported_ratio` without being better.
    The ratio is therefore reported alongside the claim count, never alone.
- **Nothing changes for anyone who does not opt in.** Defaults untouched,
  existing `lexical`/`semantic`/`llm` behaviour byte-identical, existing
  receipts verify unchanged, and the two deployment repositories see no effect
  because the gate is not constructed there.
