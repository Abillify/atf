// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Answer-stage claim evaluation (`src/graph/claims/answer-stage.ts`) — task
 * T3.4 of ADR-0046.
 *
 * Glues the two building blocks together at the point the answer is finished:
 * {@link ./decompose.ts | decompose} cuts the answer into claims,
 * {@link ./verify.ts | verify} judges each claim against the retrieved
 * evidence, and this module reduces the two to the shape the groundedness gate
 * acts on (annotate / block / abstain).
 *
 * Why this module exists instead of wiring inside `groundedness.ts`:
 * `verify.ts` imports the lexical scorer from `groundedness.ts` at runtime, so
 * `groundedness.ts` must not import `verify.ts` back. The gate therefore takes
 * the claims evaluator as an injected dependency (see `claimsRunner` in
 * `GroundednessConfig`), and this module — which may import both sides —
 * provides the production implementation. Bootstrap wires the two together.
 *
 * The mapping to `GroundednessResult` keeps the existing contract: `score` is
 * the supported ratio, `unsupported` carries the claim texts a reviewer can
 * point at, and `noSources` mirrors `no_evidence` so pure-chat flows keep
 * passing. `passed` uses the gate's pass threshold; the (separately
 * configurable, calibration-derived) abstain threshold is applied by the gate,
 * not here.
 *
 * No `any` at module boundaries.
 */

import type { LanguageModel } from "ai";
import type { Citation } from "../../types/openai.js";
import type { ReceiptGrounding } from "../../receipts/types.js";
import type {
  GroundednessResult,
  SentenceVerdict,
} from "../groundedness.js";
import { projectClaimsGrounding } from "./receipt-grounding.js";
import {
  decomposeClaims,
  decomposeClaimsWithLlm,
  type ClaimDecomposition,
  type DecomposeOptions,
} from "./decompose.js";
import {
  verifyClaims,
  type ClaimEvidence,
  type ClaimVerificationSet,
  type ClaimVerifier,
  type GroundingFailMode,
} from "./verify.js";

/** What one answer-stage pass produced: verdicts and the split they are relative to. */
export interface AnswerClaimsOutcome {
  set: ClaimVerificationSet;
  decomposition: ClaimDecomposition;
}

/** Everything {@link evaluateAnswerClaims} needs; mirrors the bootstrap wiring. */
export interface AnswerClaimsDeps {
  /** Backend chosen by `createClaimVerifier` (nli / llm / lexical). */
  verifier: ClaimVerifier;
  /**
   * `GROUNDING_DECOMPOSER_MODEL` — when set, the LLM decomposer refines the
   * deterministic split (with its own verified fallback), exactly as T3.2
   * specifies.
   */
  decomposerModel?: LanguageModel;
  /** `GROUNDING_FAIL_MODE` — `open` unless the deployment says otherwise. */
  failMode?: GroundingFailMode;
  /** Same meaning and default as the gate's `minContentTokens`. */
  minContentTokens?: number;
  /** Passed through to `verifyClaims` (evidence cap per claim). */
  maxEvidencePerClaim?: number;
}

/**
 * Decompose the answer and verify every claim against `evidence`. The
 * evidence is the structured citation set (marker → passage), built by the
 * caller from the citation registry; an empty set is not an error — the
 * verdict set reports `no_evidence` and the ratio stays a pass, matching the
 * gate's long-standing "no sources, no blocking" rule.
 */
export async function evaluateAnswerClaims(
  answer: string,
  evidence: ClaimEvidence[],
  deps: AnswerClaimsDeps,
  signal?: AbortSignal,
): Promise<AnswerClaimsOutcome> {
  const decomposeOptions: DecomposeOptions =
    deps.minContentTokens !== undefined
      ? { minContentTokens: deps.minContentTokens }
      : {};
  const decomposition =
    deps.decomposerModel !== undefined
      ? await decomposeClaimsWithLlm(answer, deps.decomposerModel, {
          ...decomposeOptions,
          ...(signal !== undefined ? { signal } : {}),
        })
      : decomposeClaims(answer, decomposeOptions);
  const set = await verifyClaims(decomposition.claims, evidence, deps.verifier, {
    ...(deps.failMode !== undefined ? { failMode: deps.failMode } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(deps.maxEvidencePerClaim !== undefined
      ? { maxEvidencePerClaim: deps.maxEvidencePerClaim }
      : {}),
  });
  return { set, decomposition };
}

/**
 * Project a claims outcome onto the existing {@link GroundednessResult}
 * contract so trace, SSE and metrics keep working unchanged. `unsupported`
 * lists the claim texts (verbatim answer slices) whose verdict was not
 * `supported`, in document order — the same field the block-mode footer
 * renders, whatever backend produced it.
 */
export function claimsOutcomeToGroundednessResult(
  outcome: AnswerClaimsOutcome,
  passThreshold: number,
): GroundednessResult {
  const { set, decomposition } = outcome;
  const textById = new Map(
    decomposition.claims.map((claim) => [claim.id, claim.text]),
  );
  const unsupported: SentenceVerdict[] = set.results
    .filter((r) => r.verdict !== "supported")
    .map((r) => ({
      sentence: textById.get(r.claim_id) ?? r.claim_id,
      support: r.score,
      grounded: false,
    }));
  return {
    score: set.supported_ratio,
    checkedSentences: set.claims_total,
    groundedSentences: set.supported,
    unsupported,
    noSources: set.no_evidence,
    passed: set.no_evidence || set.supported_ratio >= passThreshold,
  };
}

/**
 * What one answer-stage pass hands the gate: the existing result contract plus
 * the full verdict set and the decomposition it is relative to (trace, footer,
 * abstention and — from T3.5 on — the receipt all read this).
 */
export interface ClaimsAnswerStageReport {
  result: GroundednessResult;
  set: ClaimVerificationSet;
  decomposition: ClaimDecomposition;
  /**
   * The receipt projection of this pass (T3.5): per-claim hashes, verdicts,
   * scores and evidence references — no claim or passage text. The gate
   * forwards it unchanged; the receipt builder reads it off the report.
   */
  grounding: ReceiptGrounding;
}

/**
 * The shape the groundedness gate injects for `GROUNDEDNESS_TYPE=claims`. It is
 * a function, not a class, so `groundedness.ts` never imports this module at
 * runtime: `verify.ts` already imports the lexical scorer from
 * `groundedness.ts`, and a reverse runtime import would close a cycle.
 */
export type ClaimsAnswerStageRunner = (
  answer: string,
  evidence: ClaimEvidence[],
  signal?: AbortSignal,
) => Promise<ClaimsAnswerStageReport>;

/**
 * Production runner: decompose, verify, project. Bootstrap builds the deps
 * once at startup and hands the closure to `createGroundednessGate`.
 */
export function createClaimsAnswerStageRunner(
  deps: AnswerClaimsDeps,
  passThreshold: number,
): ClaimsAnswerStageRunner {
  return async (answer, evidence, signal) => {
    const outcome = await evaluateAnswerClaims(answer, evidence, deps, signal);
    return {
      result: claimsOutcomeToGroundednessResult(outcome, passThreshold),
      set: outcome.set,
      decomposition: outcome.decomposition,
      grounding: projectClaimsGrounding(
        outcome.set,
        outcome.decomposition,
        evidence,
      ),
    };
  };
}

/**
 * Build the structured evidence set from the execution's citation registry:
 * one entry per registered `[n]`, preferring the citation's own evidence
 * passage (full text, chunk and character span) over the 500-char snippet.
 * The marker is the registry index, so it means the same thing as the `[n]`
 * markers `decompose.ts` reads out of the answer text.
 */
export function claimEvidenceFromCitations(
  lookup: (index: number) => Citation | undefined,
  count: number,
): ClaimEvidence[] {
  const out: ClaimEvidence[] = [];
  for (let index = 1; index <= count; index++) {
    const citation = lookup(index);
    if (citation === undefined) continue;
    const passage = citation.evidence?.[0];
    const chunkId = passage?.chunk_id ?? citation.chunk_id;
    const charStart = passage?.char_start ?? citation.char_start;
    const charEnd = passage?.char_end ?? citation.char_end;
    out.push({
      marker: index,
      source: citation.displayTitle ?? citation.title,
      ...(citation.document_id !== undefined
        ? { document_id: citation.document_id }
        : {}),
      ...(chunkId !== undefined ? { chunk_id: chunkId } : {}),
      ...(charStart !== undefined ? { char_start: charStart } : {}),
      ...(charEnd !== undefined ? { char_end: charEnd } : {}),
      text: passage?.text ?? citation.snippet,
    });
  }
  return out;
}
