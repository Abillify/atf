// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Claim verification (`src/graph/claims/verify.ts`)
 *
 * Second building block of ADR-0046. {@link ./decompose.ts} turns an answer
 * into assertions; this module decides, per assertion, whether the retrieved
 * evidence supports it, contradicts it, or cannot say. The three-way verdict is
 * the whole point: lexical containment (the existing
 * {@link ../groundedness.ts | checkGroundedness} scorer) cannot distinguish
 * "the sources confirm this" from "the sources say the opposite", because both
 * leave the same tokens behind. A reviewer needs that distinction, and only a
 * categorical verdict can be calibrated against human labels (T2.2).
 *
 * Three backends behind one interface, in the order the factory prefers them:
 *
 *   - `nli-http` — a premise/hypothesis classifier (e.g. TEI `/predict`),
 *     reached through the Egress_Guard. A small fixed-size POST per claim on
 *     the hardware the reranker already occupies. Preferred: it is cheap, it is
 *     not the model that produced the answer, and its verdict is reproducible.
 *   - `llm` — the existing judge with a per-claim structured-output schema. The
 *     fallback for deployments running no local classifier; it is a full
 *     generation per claim on the token meter, from the same model family that
 *     wrote the answer, which makes it a weak witness.
 *   - `lexical` — `checkGroundedness` reused as the emergency backend, so the
 *     claims path can always produce something and is never the reason a
 *     request fails. It can never report `contradicted`, only
 *     `supported`/`unverifiable`, and says so in its own `model` string.
 *
 * Two rules hold everywhere in this file:
 *
 *   1. **A verifier failure is a policy, never an exception.** `failMode`
 *      `open` (default) records `unverifiable` and lets the answer through —
 *      matching the existing gate, which treats "no sources" as a pass.
 *      `closed` counts unverifiable claims against the ratio, so an outage
 *      degrades into abstention rather than silence. Nothing here throws.
 *   2. **A verdict names the passage that produced it.** `evidence_span`
 *      carries the source/document/chunk identity, so a verdict can be
 *      re-checked without re-running retrieval.
 *
 * No `any` at module boundaries.
 */

import type { Logger } from "../../observability/logger.js";
import { egressFetch } from "../../security/egress.js";
import { generateObject, type LanguageModel } from "ai";
import { z } from "zod";
import { checkGroundedness, contentTokens } from "../groundedness.js";
import type { Claim } from "./decompose.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * What the evidence says about one claim. `unverifiable` is deliberately not a
 * synonym for `contradicted`: "no usable evidence" and "the evidence says
 * otherwise" are different user-facing outcomes.
 */
export type ClaimVerdict = "supported" | "contradicted" | "unverifiable";

/** Which backend produced a verdict. */
export type ClaimVerifierKind = "nli-http" | "llm" | "lexical";

/** `open` — a verifier error never withholds an answer. */
export type GroundingFailMode = "open" | "closed";

/**
 * One passage a claim can be checked against. The identity fields are optional
 * because not every retrieval surface carries them, but they are what makes a
 * verdict re-checkable, so callers should pass whatever they have.
 */
export interface ClaimEvidence {
  /** The 1-based `[n]` marker this passage answers to, when known. */
  marker?: number;
  /** Stable name of the origin: tool name, `base_ref`, or document name. */
  source: string;
  document_id?: string;
  chunk_id?: string;
  char_start?: number;
  char_end?: number;
  /** The passage text the verifier actually reads. */
  text: string;
}

/** The passage a verdict was based on, echoed back for re-checking. */
export interface EvidenceSpan {
  /** Index into the evidence array the verdict was computed from. */
  evidence_index: number;
  source: string;
  /**
   * The `[n]` marker of the passage in the answer's citation index, when the
   * evidence carried one. `evidence_index` is positional within the (possibly
   * filtered) array the verifier saw; the marker is the stable identity a
   * consumer outside that call — the receipt builder, T3.5 — maps back by.
   */
  marker?: number;
  document_id?: string;
  chunk_id?: string;
  char_start?: number;
  char_end?: number;
}

/** The outcome for one claim. */
export interface ClaimVerification {
  verdict: ClaimVerdict;
  /** Verifier confidence in [0,1]; for `lexical` this is the support fraction. */
  score: number;
  /** The passage that carried the verdict, when there was one. */
  evidence_span?: EvidenceSpan;
  /** Trace-only explanation: why unverifiable, or why the verifier failed. */
  reason?: string;
  /**
   * True when the verifier itself failed (HTTP error, timeout, abort, unusable
   * payload, malformed model output). Distinguishes "the evidence is silent"
   * from "we could not look", which `failMode` depends on.
   */
  errored: boolean;
}

/** Verifies one claim against a non-empty set of passages. */
export interface ClaimVerifier {
  readonly kind: ClaimVerifierKind;
  /** Model identifier for the trace and the receipt (`verifier.model`). */
  readonly model: string;
  /**
   * Must not throw: a backend that cannot decide returns `unverifiable` with
   * `errored: true` and a `reason`. `signal` bounds the outbound call — the
   * claims gate runs after the last streamed token, so an unbounded call here
   * is a user-visible stall, not just a background cost.
   */
  verify(
    claim: Claim,
    evidence: ClaimEvidence[],
    signal?: AbortSignal,
  ): Promise<ClaimVerification>;
}

/** Per-claim outcome of {@link verifyClaims}, with the claim id attached. */
export interface ClaimVerificationResult extends ClaimVerification {
  claim_id: string;
}

/** Aggregate verdict over a whole answer. */
export interface ClaimVerificationSet {
  verifier: { kind: ClaimVerifierKind; model: string };
  fail_mode: GroundingFailMode;
  /** One entry per claim, in the order the claims were given. */
  results: ClaimVerificationResult[];
  claims_total: number;
  supported: number;
  contradicted: number;
  unverifiable: number;
  /** Subset of `unverifiable` where the verifier failed rather than stayed silent. */
  errored: number;
  /**
   * True when no evidence was available at all. Mirrors
   * `GroundednessResult.noSources`: grounding cannot be assessed, so the ratio
   * is reported as 1 and no flow is blocked for something it never retrieved.
   */
  no_evidence: boolean;
  /**
   * Share of claims that are `supported`, over the claims that could be
   * assessed. Under `failMode: "open"` errored claims leave the denominator;
   * under `"closed"` they stay in it and count as not supported.
   */
  supported_ratio: number;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function clampScore(score: number): number {
  if (!Number.isFinite(score)) return 0;
  return Math.min(1, Math.max(0, score));
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function spanOf(index: number, evidence: ClaimEvidence[]): EvidenceSpan {
  const item = evidence[index];
  return {
    evidence_index: index,
    source: item.source,
    ...(item.marker !== undefined ? { marker: item.marker } : {}),
    ...(item.document_id !== undefined ? { document_id: item.document_id } : {}),
    ...(item.chunk_id !== undefined ? { chunk_id: item.chunk_id } : {}),
    ...(item.char_start !== undefined ? { char_start: item.char_start } : {}),
    ...(item.char_end !== undefined ? { char_end: item.char_end } : {}),
  };
}

/** Combine the caller's signal with a per-call deadline. */
function callSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

/**
 * The passages a claim should be checked against: the ones its own `[n]`
 * markers name when those markers resolve, otherwise the whole set. A claim
 * with markers pointing at nothing usable is checked against everything rather
 * than passed on — a wrong marker is the model's mistake, not evidence that the
 * claim needs none.
 */
export function evidenceForClaim(
  claim: Claim,
  evidence: ClaimEvidence[],
): ClaimEvidence[] {
  if (claim.citation_markers.length === 0 || evidence.length === 0) {
    return evidence;
  }
  const wanted = new Set(claim.citation_markers);
  const picked = evidence.filter(
    (item) => item.marker !== undefined && wanted.has(item.marker),
  );
  return picked.length > 0 ? picked : evidence;
}

/**
 * Join evidence into the numbered block a model reads. The numbering is
 * 1-based and positional, so a model's `evidence_index` maps back by
 * subtraction and never has to trust an id it was shown.
 */
export function formatEvidenceBlock(evidence: ClaimEvidence[]): string {
  return evidence
    .map((item, index) => `[${index + 1}] (${item.source})\n${item.text.trim()}`)
    .join("\n\n");
}

// ---------------------------------------------------------------------------
// Backend: lexical (emergency)
// ---------------------------------------------------------------------------

/** Options of the lexical backend; defaults match `groundedness.ts`. */
export interface LexicalVerifierOptions {
  /** Support fraction a claim needs to count as supported. Default 0.6. */
  sentenceSupportThreshold?: number;
  /** Content tokens below which a claim is not assessable. Default 4. */
  minContentTokens?: number;
}

/**
 * The emergency backend: reuse the lexical scorer so the claims path always
 * produces a verdict. It answers "are this claim's content tokens present in
 * the evidence", which is a floor, not entailment — hence it never reports
 * `contradicted`, and its `model` string says so.
 */
export function createLexicalClaimVerifier(
  options: LexicalVerifierOptions = {},
): ClaimVerifier {
  const sentenceSupportThreshold =
    options.sentenceSupportThreshold ?? 0.6;
  const minContentTokens = options.minContentTokens ?? 4;
  return {
    kind: "lexical",
    model: "lexical-containment",
    async verify(claim, evidence) {
      if (evidence.length === 0) {
        return {
          verdict: "unverifiable",
          score: 0,
          reason: "no evidence to check against",
          errored: false,
        };
      }
      const texts = evidence.map((item) => item.text);
      const result = checkGroundedness(claim.text, texts, {
        sentenceSupportThreshold,
        minContentTokens,
        passThreshold: sentenceSupportThreshold,
      });
      if (result.noSources || result.checkedSentences === 0) {
        return {
          verdict: "unverifiable",
          score: 0,
          reason: result.noSources
            ? "evidence carries no content tokens"
            : "claim carries no content tokens to check",
          errored: false,
        };
      }
      const support = result.score;
      const best = bestEvidenceIndex(claim.text, evidence);
      return {
        verdict: support >= sentenceSupportThreshold ? "supported" : "unverifiable",
        score: round3(support),
        ...(best >= 0 ? { evidence_span: spanOf(best, evidence) } : {}),
        ...(support >= sentenceSupportThreshold
          ? {}
          : { reason: `lexical support ${round3(support)} below threshold` }),
        errored: false,
      };
    },
  };
}

/**
 * The passage containing the most of the claim's content tokens. Computed here
 * rather than through `checkGroundedness`, whose `score` is the share of
 * sentences that passed a threshold and not a support fraction.
 */
function bestEvidenceIndex(
  claimText: string,
  evidence: ClaimEvidence[],
): number {
  const tokens = contentTokens(claimText);
  if (tokens.length === 0) return -1;
  let best = -1;
  let bestHits = 0;
  for (const [index, item] of evidence.entries()) {
    if (item.text.trim() === "") continue;
    const available = new Set(contentTokens(item.text));
    let hits = 0;
    for (const token of tokens) if (available.has(token)) hits++;
    if (hits > bestHits) {
      bestHits = hits;
      best = index;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Backend: nli-http
// ---------------------------------------------------------------------------

/** Default per-request deadline for one NLI call. */
export const DEFAULT_NLI_TIMEOUT_MS = 10_000;

/** Options of the `nli-http` backend. */
export interface NliHttpVerifierOptions {
  /** Classifier endpoint, e.g. `http://host:8080/predict`. */
  url: string;
  /** Model identifier reported on the verdict; also sent as `model`. */
  model: string;
  /**
   * Entailment probability at or above which a claim counts as supported.
   * Default 0.5. Not environment-configurable, matching the existing rule that
   * groundedness thresholds other than the eight `GROUNDEDNESS_*` variables are
   * code defaults.
   */
  supportedThreshold?: number;
  /** Per-request deadline. Default {@link DEFAULT_NLI_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Bearer token for endpoints that need one. */
  token?: string;
  /** Outbound fetch: the process-wide Egress_Guard by default (R2.10). */
  fetchFn?: typeof fetch;
}

/** One labelled score of a multi-class classification head. */
interface NliLabelScore {
  label: string;
  score: number;
}

function labelCategory(label: string): ClaimVerdict | undefined {
  const normalized = label.toLowerCase().replace(/[\s-]+/g, "_");
  // Contradiction is tested first and entailment last: `not_entailment` contains
  // the substring `entail`, and reading it as support would turn a refusal into
  // a green light.
  if (/contradict|refute|\bno\b|\bfalse\b/.test(normalized)) {
    return "contradicted";
  }
  if (/not_entail|neutral/.test(normalized)) return "unverifiable";
  if (/entail|support|\byes\b|\btrue\b/.test(normalized)) return "supported";
  return undefined;
}

/**
 * Read one score per requested pair out of a classification response.
 *
 * Two shapes are accepted, because they are the two TEI produces:
 *
 *   - a flat array of probabilities, or of `{ score }` objects — the
 *     positive-class (entailment) probability per pair;
 *   - an array of arrays of `{ label, score }` — the full label distribution
 *     per pair, where the label names come from the payload so nothing here
 *     has to guess their order.
 *
 * A binary head cannot express contradiction, so a low probability maps to
 * `unverifiable` and never to `contradicted`. Anything else is reported as an
 * unusable response rather than guessed at.
 */
export function parseNliPairScores(
  body: unknown,
  pairs: number,
  supportedThreshold: number,
): Omit<ClaimVerification, "errored">[] {
  if (!Array.isArray(body) || body.length !== pairs) {
    throw new Error(
      `expected an array of ${pairs} score(s) from the NLI endpoint`,
    );
  }
  return body.map((entry) => {
    if (typeof entry === "number") {
      return verdictFromProbability(entry, supportedThreshold);
    }
    if (
      typeof entry === "object" &&
      entry !== null &&
      "score" in entry &&
      typeof entry.score === "number"
    ) {
      return verdictFromProbability(entry.score, supportedThreshold);
    }
    if (Array.isArray(entry)) {
      const labels = parseLabelScores(entry);
      return verdictFromLabels(labels, supportedThreshold);
    }
    throw new Error(
      "NLI endpoint returned an entry that is neither a score nor a label distribution",
    );
  });
}

function parseLabelScores(entry: unknown[]): NliLabelScore[] {
  const labels: NliLabelScore[] = [];
  for (const item of entry) {
    if (
      typeof item !== "object" ||
      item === null ||
      !("label" in item) ||
      typeof item.label !== "string" ||
      !("score" in item) ||
      typeof item.score !== "number"
    ) {
      throw new Error(
        "NLI endpoint returned a label distribution without label/score entries",
      );
    }
    labels.push({ label: item.label, score: item.score });
  }
  if (labels.length === 0) {
    throw new Error("NLI endpoint returned an empty label distribution");
  }
  return labels;
}

function verdictFromProbability(
  probability: number,
  supportedThreshold: number,
): Omit<ClaimVerification, "errored"> {
  const score = clampScore(probability);
  if (score >= supportedThreshold) {
    return { verdict: "supported", score: round3(score) };
  }
  return {
    verdict: "unverifiable",
    score: round3(score),
    reason: `entailment probability ${round3(score)} below ${supportedThreshold}`,
  };
}

function verdictFromLabels(
  labels: NliLabelScore[],
  supportedThreshold: number,
): Omit<ClaimVerification, "errored"> {
  let best: { category: ClaimVerdict; score: number } | undefined;
  for (const item of labels) {
    const category = labelCategory(item.label);
    if (category === undefined) continue;
    const score = clampScore(item.score);
    if (best === undefined || score > best.score) {
      best = { category, score };
    }
  }
  if (best === undefined) {
    throw new Error(
      `NLI labels carry no entailment/contradiction/neutral category: ${labels
        .map((item) => item.label)
        .join(", ")}`,
    );
  }
  if (best.category === "supported" && best.score < supportedThreshold) {
    return {
      verdict: "unverifiable",
      score: round3(best.score),
      reason: `entailment score ${round3(best.score)} below ${supportedThreshold}`,
    };
  }
  return {
    verdict: best.category,
    score: round3(best.score),
    reason: `label argmax: ${best.category}`,
  };
}

/**
 * Premise/hypothesis classifier over HTTP. One request per claim carrying all
 * of its passages as pairs, so the outbound volume is proportional to the
 * answer, not to answer times retrieval depth.
 */
export function createNliHttpClaimVerifier(
  options: NliHttpVerifierOptions,
  logger?: Logger,
): ClaimVerifier {
  const supportedThreshold = options.supportedThreshold ?? 0.5;
  const timeoutMs = options.timeoutMs ?? DEFAULT_NLI_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? egressFetch;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (options.token !== undefined && options.token !== "") {
    headers.Authorization = `Bearer ${options.token}`;
  }

  return {
    kind: "nli-http",
    model: options.model,
    async verify(claim, evidence, signal) {
      if (evidence.length === 0) {
        return {
          verdict: "unverifiable",
          score: 0,
          reason: "no evidence to check against",
          errored: false,
        };
      }
      const pairs = evidence.map((item) => [
        item.text.trim(),
        claim.text.trim(),
      ]);
      let response: Response;
      try {
        response = await fetchFn(options.url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: options.model,
            inputs: pairs.length === 1 ? pairs[0] : pairs,
          }),
          signal: callSignal(signal, timeoutMs),
        });
      } catch (err) {
        const reason = `NLI request failed: ${errorMessage(err)}`;
        logger?.warn("claim NLI call failed", {
          error: reason,
          url: options.url,
          model: options.model,
        });
        return { verdict: "unverifiable", score: 0, reason, errored: true };
      }
      if (!response.ok) {
        const reason = `NLI endpoint responded HTTP ${response.status}`;
        logger?.warn("claim NLI call failed", {
          error: reason,
          url: options.url,
          model: options.model,
        });
        return { verdict: "unverifiable", score: 0, reason, errored: true };
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return {
          verdict: "unverifiable",
          score: 0,
          reason: "NLI endpoint returned invalid JSON",
          errored: true,
        };
      }
      let scores: ClaimVerification[];
      try {
        scores = parseNliPairScores(body, pairs.length, supportedThreshold).map(
          (entry) => ({ ...entry, errored: false }),
        );
      } catch (err) {
        return {
          verdict: "unverifiable",
          score: 0,
          reason: `unusable NLI response: ${errorMessage(err)}`,
          errored: true,
        };
      }
      const best = pickBestScore(scores);
      const verification =
        best.verification.verdict === "supported" ||
        best.verification.verdict === "contradicted"
          ? best.verification
          : {
              ...best.verification,
              reason:
                best.verification.reason ?? "no passage entails the claim",
            };
      return {
        ...verification,
        ...(best.index >= 0
          ? { evidence_span: spanOf(best.index, evidence) }
          : {}),
      };
    },
  };
}

/**
 * The strongest verdict across the passages of one claim: a supporting passage
 * wins over a neutral one, a contradicting passage is reported when nothing
 * supports, and a silent set stays `unverifiable` with the highest score seen.
 */
function pickBestScore(
  scores: ClaimVerification[],
): { verification: ClaimVerification; index: number } {
  let supported = -1;
  let contradicted = -1;
  let fallback = 0;
  for (const [index, entry] of scores.entries()) {
    if (entry.verdict === "supported") {
      if (supported === -1 || entry.score > scores[supported].score) {
        supported = index;
      }
      continue;
    }
    if (entry.verdict === "contradicted") {
      if (contradicted === -1 || entry.score > scores[contradicted].score) {
        contradicted = index;
      }
      continue;
    }
    if (entry.score > scores[fallback].score) fallback = index;
  }
  if (supported !== -1) return { verification: scores[supported], index: supported };
  if (contradicted !== -1) {
    return { verification: scores[contradicted], index: contradicted };
  }
  return { verification: scores[fallback], index: fallback };
}

// ---------------------------------------------------------------------------
// Backend: llm
// ---------------------------------------------------------------------------

/** Options of the `llm` backend. */
export interface LlmVerifierOptions {
  model: LanguageModel;
  /** Identifier reported on the verdict, for the trace and the receipt. */
  modelId: string;
  /** Per-claim deadline. Default 30 s — this runs after the last token. */
  timeoutMs?: number;
}

const claimVerdictSchema = z.object({
  verdict: z.enum(["supported", "contradicted", "unverifiable"]),
  score: z.number().min(0).max(1),
  /** 1-based index into the numbered evidence block, null when unused. */
  evidence: z.number().int().min(1).nullish(),
  reason: z.string(),
});

/** Default per-claim deadline of the LLM backend. */
export const DEFAULT_LLM_VERIFY_TIMEOUT_MS = 30_000;

const LLM_VERIFY_SYSTEM_PROMPT = [
  "You verify ONE assertion against the evidence passages you are given.",
  "Answer supported only when the evidence entails the assertion.",
  "Answer contradicted when the evidence states otherwise; this is different",
  "from the evidence being silent, which is unverifiable.",
  "Never use outside knowledge, and never judge whether the assertion is",
  "plausible — only whether these passages establish it.",
  "Report score as your confidence in the verdict, and evidence as the 1-based",
  "number of the passage that carried it, or null when none did.",
].join(" ");

/**
 * Per-claim LLM judge. Unlike the whole-answer `llm` scorer in
 * `groundedness.ts`, a judge outage here does not become an attempt error: it
 * becomes `unverifiable` with `errored: true`, which `failMode` then turns into
 * either a pass-through or abstention.
 */
export function createLlmClaimVerifier(
  options: LlmVerifierOptions,
  logger?: Logger,
): ClaimVerifier {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LLM_VERIFY_TIMEOUT_MS;
  return {
    kind: "llm",
    model: options.modelId,
    async verify(claim, evidence, signal) {
      if (evidence.length === 0) {
        return {
          verdict: "unverifiable",
          score: 0,
          reason: "no evidence to check against",
          errored: false,
        };
      }
      try {
        const { object } = await generateObject({
          model: options.model,
          schema: claimVerdictSchema,
          system: LLM_VERIFY_SYSTEM_PROMPT,
          prompt: [
            `Assertion:\n${claim.text}`,
            "",
            `Evidence (${evidence.length} passage(s)):`,
            formatEvidenceBlock(evidence),
          ].join("\n"),
          temperature: 0,
          abortSignal: callSignal(signal, timeoutMs),
        });
        const index =
          typeof object.evidence === "number" ? object.evidence - 1 : -1;
        const inRange = index >= 0 && index < evidence.length;
        return {
          verdict: object.verdict,
          score: round3(object.score),
          ...(inRange ? { evidence_span: spanOf(index, evidence) } : {}),
          ...(object.reason !== "" ? { reason: object.reason } : {}),
          errored: false,
        };
      } catch (err) {
        const reason = `claim judge failed: ${errorMessage(err)}`;
        logger?.warn("claim judge call failed; recording unverifiable", {
          error: reason,
          model: options.modelId,
          claim_id: claim.id,
        });
        return { verdict: "unverifiable", score: 0, reason, errored: true };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/** Everything the factory needs; unset backends are skipped, not faked. */
export interface ClaimVerifierConfig {
  /** `GROUNDING_NLI_URL` — unset means no local classifier. */
  nliUrl?: string;
  /** `GROUNDING_NLI_MODEL` — required together with `nliUrl`. */
  nliModel?: string;
  /** Bearer token for the classifier, when it needs one. */
  nliToken?: string;
  /** Judge model for the `llm` backend, already built from `LlmConfig`. */
  llmModel?: LanguageModel;
  /** Identifier for `llmModel`, from the same `LlmConfig`. */
  llmModelId?: string;
  /** Overrides the preference order; unknown kinds fall back to lexical. */
  preferred?: ClaimVerifierKind;
  /** Outbound fetch, injectable for tests. */
  fetchFn?: typeof fetch;
}

/**
 * Pick the backend in the order ADR-0046 fixes: local classifier first, judge
 * as fallback, lexical as the emergency floor. A `preferred` kind that is not
 * configured warns and falls back rather than failing, so a typo in one
 * variable cannot take a flow down.
 */
export function createClaimVerifier(
  config: ClaimVerifierConfig,
  logger?: Logger,
): ClaimVerifier {
  const nli =
    config.nliUrl !== undefined &&
    config.nliUrl !== "" &&
    config.nliModel !== undefined &&
    config.nliModel !== "";
  const llm = config.llmModel !== undefined && config.llmModelId !== undefined;
  const lexical = createLexicalClaimVerifier();

  const preferred = config.preferred;
  if (preferred === "lexical") return lexical;
  if (preferred === "nli-http") {
    if (nli) {
      return createNliHttpClaimVerifier(
        {
          url: config.nliUrl as string,
          model: config.nliModel as string,
          ...(config.nliToken !== undefined ? { token: config.nliToken } : {}),
          ...(config.fetchFn !== undefined ? { fetchFn: config.fetchFn } : {}),
        },
        logger,
      );
    }
    logger?.warn(
      "claims grounding requested the NLI backend but GROUNDING_NLI_URL/GROUNDING_NLI_MODEL is unset; falling back",
    );
  }
  if (preferred === "llm") {
    if (llm) {
      return createLlmClaimVerifier(
        { model: config.llmModel as LanguageModel, modelId: config.llmModelId as string },
        logger,
      );
    }
    logger?.warn(
      "claims grounding requested the LLM backend but no judge model is configured; falling back",
    );
  }
  if (nli) {
    return createNliHttpClaimVerifier(
      {
        url: config.nliUrl as string,
        model: config.nliModel as string,
        ...(config.nliToken !== undefined ? { token: config.nliToken } : {}),
        ...(config.fetchFn !== undefined ? { fetchFn: config.fetchFn } : {}),
      },
      logger,
    );
  }
  if (llm) {
    return createLlmClaimVerifier(
      { model: config.llmModel as LanguageModel, modelId: config.llmModelId as string },
      logger,
    );
  }
  return lexical;
}

// ---------------------------------------------------------------------------
// Aggregate
// ---------------------------------------------------------------------------

/** Options of {@link verifyClaims}. */
export interface VerifyClaimsOptions {
  /** Default `open`: a verifier failure never withholds an answer. */
  failMode?: GroundingFailMode;
  /** Flow execution deadline. */
  signal?: AbortSignal;
  /**
   * Cap on how many passages travel with one claim, highest marker match
   * first. Default 8 — the NLI cost is linear in passages and the judge cost
   * is quadratic in prompt length.
   */
  maxEvidencePerClaim?: number;
}

const DEFAULT_MAX_EVIDENCE_PER_CLAIM = 8;

/**
 * Verify every claim of an answer and reduce the verdicts to the ratio the
 * answer stage acts on. Claims are checked sequentially: the point of the
 * claims path is a reproducible verdict set, and a sequential pass keeps the
 * outbound volume against a local classifier predictable under a per-flow
 * deadline.
 */
export async function verifyClaims(
  claims: Claim[],
  evidence: ClaimEvidence[],
  verifier: ClaimVerifier,
  options: VerifyClaimsOptions = {},
): Promise<ClaimVerificationSet> {
  const failMode: GroundingFailMode = options.failMode ?? "open";
  const maxEvidence =
    options.maxEvidencePerClaim ?? DEFAULT_MAX_EVIDENCE_PER_CLAIM;
  const results: ClaimVerificationResult[] = [];
  for (const claim of claims) {
    const picked = evidenceForClaim(claim, evidence).slice(0, maxEvidence);
    const verification = await verifier.verify(claim, picked, options.signal);
    results.push({ claim_id: claim.id, ...verification });
  }

  const supported = results.filter((r) => r.verdict === "supported").length;
  const contradicted = results.filter(
    (r) => r.verdict === "contradicted",
  ).length;
  const unverifiable = results.filter(
    (r) => r.verdict === "unverifiable",
  ).length;
  const errored = results.filter((r) => r.errored).length;
  const noEvidence = evidence.length === 0 || claims.length === 0;

  // `open` removes what could not be assessed from the denominator; `closed`
  // keeps it there, which is what turns an outage into abstention.
  const denominator =
    failMode === "open" ? claims.length - errored : claims.length;
  const supportedRatio = noEvidence
    ? 1
    : denominator <= 0
      ? 1
      : round3(supported / denominator);

  return {
    verifier: { kind: verifier.kind, model: verifier.model },
    fail_mode: failMode,
    results,
    claims_total: claims.length,
    supported,
    contradicted,
    unverifiable,
    errored,
    no_evidence: noEvidence,
    supported_ratio: supportedRatio,
  };
}
