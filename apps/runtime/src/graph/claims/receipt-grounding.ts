// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Receipt projection of a claims verdict set (`GROUNDEDNESS_TYPE=claims`,
 * task T3.5 of ADR-0046).
 *
 * Turns the full {@link ClaimVerificationSet} of one answer-stage pass into
 * the `grounding` field of a Decision_Receipt. The PII constraint (Req 15.6)
 * decides the shape: neither the claim texts nor the evidence passages enter
 * the receipt — each is attested by its SHA-256, so a holder who has the
 * answer and the source document can re-check every verdict offline
 * (`atf-verify --check-evidence`) without the receipt leaking content.
 *
 * Resolving the passage behind a verdict: `evidence_span.marker` is the
 * stable identity (the `[n]` of the answer's citation index) and maps back
 * into the evidence array the runner was given. Only when no passage carries
 * a marker at all does the projection fall back to `evidence_index` — that
 * is the positional index within the array the verifier saw, which is the
 * global array exactly when nothing was filtered by markers.
 */

import { createHash } from "node:crypto";

import type {
  ReceiptGrounding,
  ReceiptGroundingClaim,
} from "../../receipts/types.js";
import type { ClaimDecomposition } from "./decompose.js";
import type {
  ClaimEvidence,
  ClaimVerificationSet,
  EvidenceSpan,
} from "./verify.js";

/** SHA-256 hex over a UTF-8 string (same digest the receipt builder uses). */
function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * The passage a verdict's `evidence_span` points at, or `undefined` when the
 * span cannot be resolved back into `evidence` (a span whose marker matches
 * nothing is a verifier bug, not a license to hash the wrong text).
 */
function resolvePassage(
  span: EvidenceSpan,
  evidence: ClaimEvidence[],
): ClaimEvidence | undefined {
  if (span.marker !== undefined) {
    return evidence.find((item) => item.marker === span.marker);
  }
  if (evidence.some((item) => item.marker !== undefined)) {
    // Mixed evidence: some passages have markers, this span does not — the
    // positional index is only trustworthy when NO passage is marked.
    return undefined;
  }
  return evidence[span.evidence_index];
}

/**
 * Project one answer-stage pass onto the receipt's `grounding` field. One
 * entry per verdict, in verifier order; claim texts and passage texts are
 * reduced to SHA-256 hex digests.
 */
export function projectClaimsGrounding(
  set: ClaimVerificationSet,
  decomposition: ClaimDecomposition,
  evidence: ClaimEvidence[],
): ReceiptGrounding {
  const textById = new Map(
    decomposition.claims.map((claim) => [claim.id, claim.text]),
  );
  const claims: ReceiptGroundingClaim[] = set.results.map((result) => {
    const span = result.evidence_span;
    const passage = span !== undefined ? resolvePassage(span, evidence) : undefined;
    return {
      claim_hash: sha256Hex(textById.get(result.claim_id) ?? result.claim_id),
      verdict: result.verdict,
      score: result.score,
      evidence_ref:
        span !== undefined
          ? {
              source: span.source,
              document_id: span.document_id ?? null,
              chunk_id: span.chunk_id ?? null,
              char_start: span.char_start ?? null,
              char_end: span.char_end ?? null,
            }
          : null,
      evidence_hash:
        passage !== undefined ? sha256Hex(passage.text) : null,
    };
  });
  return {
    verifier: { kind: set.verifier.kind, model: set.verifier.model },
    claims,
    supported_ratio: set.supported_ratio,
  };
}
