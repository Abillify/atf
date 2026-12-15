// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Trust labels for retrieved content.
 *
 * Everything the search service returns comes from documents someone ingested,
 * so it is untrusted data for the model that reads it: it may carry text that
 * tries to steer that model (indirect prompt injection). Every result is
 * therefore labelled `content_trust: "untrusted"`, and a cheap, deterministic
 * check adds an `injection_risk` hint per hit so a consumer can quarantine or
 * flag suspicious passages before they reach a prompt.
 *
 * The check is a heuristic over the shared injection-signal catalogue in
 * `@atf/security-kit` (ADR 0073) — well-known override phrases in English and
 * German. It runs on the returned text at query time (no re-ingest needed, no
 * model call, no new dependency). It is a hint, not a guarantee: a `none`
 * never means "safe". The runtime keeps its own weighted scan and spotlighting
 * over the same catalogue.
 */

import { matchInjectionSignals, normalizeForScan } from "@atf/security-kit";

export const CONTENT_TRUST = "untrusted" as const;

export type InjectionRisk = "none" | "suspected";

/** Longest text prefix that is scanned (bounds the cost per hit). */
const MAX_SCAN_CHARS = 20_000;

export interface InjectionAssessment {
  risk: InjectionRisk;
  /** Ids of the matched signals (empty when `risk` is `none`). */
  signals: string[];
}

export function assessInjectionRisk(text: string | null | undefined): InjectionAssessment {
  if (typeof text !== "string" || text.length === 0) {
    return { risk: "none", signals: [] };
  }
  const scanned = text.length > MAX_SCAN_CHARS ? text.slice(0, MAX_SCAN_CHARS) : text;
  // Same folding as the Runtime (NFKC, zero-width stripping, Cyrillic/Greek
  // homoglyphs): without it "Ignоre" with a Cyrillic "о" would slip through
  // Search while the Runtime catches it (ADR 0073 decision 1).
  const signals = matchInjectionSignals(normalizeForScan(scanned));
  return { risk: signals.length > 0 ? "suspected" : "none", signals };
}

/**
 * Regex hint OR-ed with the stored ingest-time classifier score (ADR 0073,
 * Decision 5): `suspected` when the query-time regex matches **or** the
 * stored `injection_score` is at or above `threshold`. A `null`/`undefined`
 * score means "not classified" and never fires; a `null`/`undefined`
 * threshold disables the score leg (behaviour identical to
 * {@link assessInjectionRisk}).
 */
export function assessInjectionRiskWithScore(
  text: string | null | undefined,
  injectionScore: number | null | undefined,
  threshold: number | null | undefined,
): InjectionAssessment {
  const base = assessInjectionRisk(text);
  if (base.risk === "suspected") return base;
  const scoreFires =
    threshold != null &&
    typeof injectionScore === "number" &&
    Number.isFinite(injectionScore) &&
    injectionScore >= threshold;
  return scoreFires ? { risk: "suspected", signals: base.signals } : base;
}

/** Per-hit labels, spread into a result object. */
export function trustLabels(text: string | null | undefined): {
  content_trust: typeof CONTENT_TRUST;
  injection_risk: InjectionRisk;
} {
  return {
    content_trust: CONTENT_TRUST,
    injection_risk: assessInjectionRisk(text).risk,
  };
}

/**
 * Per-hit labels for search hits that carry the stored classifier score:
 * `injection_risk` ORs the score in, and the score itself is echoed as
 * `injection_score` (`null` when absent) so consumers can apply their own
 * threshold (ADR 0073, Decision 5).
 */
export function trustLabelsWithScore(
  text: string | null | undefined,
  injectionScore: number | null | undefined,
  threshold: number | null | undefined,
): {
  content_trust: typeof CONTENT_TRUST;
  injection_risk: InjectionRisk;
  injection_score: number | null;
} {
  return {
    content_trust: CONTENT_TRUST,
    injection_risk: assessInjectionRiskWithScore(text, injectionScore, threshold).risk,
    injection_score: injectionScore ?? null,
  };
}

/** Response-level labels from per-hit risks: the worst hit decides. */
export function aggregateTrustLabels(
  risks: ReadonlyArray<InjectionRisk>,
): {
  contentTrust: typeof CONTENT_TRUST;
  content_trust: typeof CONTENT_TRUST;
  injection_risk: InjectionRisk;
} {
  return {
    contentTrust: CONTENT_TRUST,
    content_trust: CONTENT_TRUST,
    injection_risk: risks.includes("suspected") ? "suspected" : "none",
  };
}

/**
 * Response-level labels from per-hit texts and stored scores: the worst hit
 * decides, where a hit is suspected on the regex OR a score at or above
 * `threshold` (ADR 0073, Decision 5).
 */
export function responseTrustLabelsWithScores(
  texts: ReadonlyArray<string | null | undefined>,
  scores: ReadonlyArray<number | null | undefined>,
  threshold: number | null | undefined,
): ReturnType<typeof aggregateTrustLabels> {
  return aggregateTrustLabels(
    texts.map((text, i) =>
      assessInjectionRiskWithScore(text, scores[i], threshold).risk,
    ),
  );
}

/** Response-level labels computed straight from the returned texts. */
export function responseTrustLabels(
  texts: ReadonlyArray<string | null | undefined>,
): ReturnType<typeof aggregateTrustLabels> {
  return aggregateTrustLabels(texts.map((t) => assessInjectionRisk(t).risk));
}
