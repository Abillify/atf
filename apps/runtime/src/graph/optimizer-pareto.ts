// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Multi-objective Pareto selection for the flow optimizer (WS-26, ADR-0012
 * amendment 2026-12-20).
 *
 * The classic optimizer selects on one scalar (mean judge score), so a
 * candidate that wins on quality while doubling cost or latency still wins.
 * This module scores candidates on the vector
 * `{ quality, cost, latencyP95 }` and implements the selection rule the ADR
 * defines:
 *
 *  - `dominates(a, b)`: at least as good on every objective (quality higher,
 *    cost and latency lower), strictly better on at least one. Equal vectors
 *    dominate nothing — ties are broken by the selection rule, not dominance.
 *  - `paretoFront(candidates)`: the non-dominated set, input order preserved.
 *  - `selectByObjectives(...)`: drop candidates whose quality falls more than
 *    `qualityTolerance` (default 0 — no regression) below the baseline, then
 *    pick the *knee* point of the remaining front: the candidate maximising
 *    the combined cost-and-latency saving per unit of quality,
 *    `(costBase - cost + (latencyBase - latency) / latencyScale) /
 *     (max(quality, qualityBase) - quality + eps)`.
 *    `latencyScale` (default 1000 ms) normalises milliseconds to the cost
 *    order of magnitude so the two savings are addable; the baseline itself
 *    competes as a candidate, so "change nothing" always wins when no
 *    candidate is genuinely better.
 *
 * Pure module: no I/O, no LLM, no `any` at module boundaries. The per-case
 * front of the reflective strategy (`computeParetoFront` in
 * `flow-optimizer.ts`) is a different, older concept and stays untouched.
 */

/** One selectable optimization objective (ADR-0012 amendment, WS-26). */
export type ObjectiveName = "quality" | "cost" | "latency";

/** Objective vector of one evaluated candidate (or the baseline). */
export interface ObjectiveVector {
  /** Mean judge score in [0,1] — higher is better. */
  quality: number;
  /** Mean cost per case — lower is better. */
  cost: number;
  /** 95th percentile latency in ms — lower is better. */
  latencyP95: number;
}

/**
 * Build an objective vector from one eval pass: mean cost over the cases and
 * the nearest-rank 95th percentile of the case latencies (the same
 * percentile convention `eval/flow-release.ts` uses). Empty sample lists
 * yield 0 — a candidate with no scored cases never reaches selection.
 */
export function buildObjectiveVector(
  quality: number,
  costs: readonly number[],
  latenciesMs: readonly number[],
): ObjectiveVector {
  const mean = costs.length > 0 ? costs.reduce((s, x) => s + x, 0) / costs.length : 0;
  return { quality, cost: mean, latencyP95: percentileNearestRank(latenciesMs, 95) };
}

/** Nearest-rank percentile (smallest value whose rank ≥ p% of the sample); 0 for empty input. */
function percentileNearestRank(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((x, y) => x - y);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] ?? 0;
}

/** A candidate (or the baseline) with a stable label and its vector. */
export interface ParetoCandidate {
  label: string;
  vector: ObjectiveVector;
}

/**
 * True when `a` dominates `b`: at least as good on every objective and
 * strictly better on at least one. Two equal vectors dominate each other in
 * neither direction.
 */
export function dominates(a: ObjectiveVector, b: ObjectiveVector): boolean {
  const noWorse =
    a.quality >= b.quality && a.cost <= b.cost && a.latencyP95 <= b.latencyP95;
  const strictlyBetter =
    a.quality > b.quality || a.cost < b.cost || a.latencyP95 < b.latencyP95;
  return noWorse && strictlyBetter;
}

/**
 * The Pareto front: every candidate not dominated by any other, in the
 * order given. Empty input yields an empty front; a single candidate is
 * always on the front.
 */
export function paretoFront(
  candidates: readonly ParetoCandidate[],
): ParetoCandidate[] {
  return candidates.filter(
    (c) => !candidates.some((other) => other !== c && dominates(other.vector, c.vector)),
  );
}

/** One row of the run-result Pareto table (WS-26, T09). */
export interface ParetoTableRow {
  /** Candidate label; the baseline appears under its baseline label. */
  candidate: string;
  /** Mean judge score in [0,1] — higher is better. */
  quality: number;
  /** Mean cost per case — lower is better. */
  cost: number;
  /** 95th percentile latency in ms — lower is better. */
  latencyP95: number;
  /** True when another row dominates this one on all three objectives. */
  dominated: boolean;
}

/**
 * Result table over the baseline and all evaluated candidates (WS-26, T09):
 * one row per entry with its objective vector and a `dominated` flag, so a
 * consumer can render the full Pareto analysis — front rows say "no",
 * dominated rows say "yes". The baseline is the first row, candidates keep
 * their input order. Dominance is pairwise over the table's own rows
 * ({@link dominates}); equal vectors dominate nothing, so ties stay "no".
 */
export function paretoTable(
  baselineLabel: string,
  baseline: ObjectiveVector,
  candidates: readonly ParetoCandidate[],
): ParetoTableRow[] {
  const rows: ParetoCandidate[] = [
    { label: baselineLabel, vector: baseline },
    ...candidates,
  ];
  return rows.map((r) => ({
    candidate: r.label,
    quality: r.vector.quality,
    cost: r.vector.cost,
    latencyP95: r.vector.latencyP95,
    dominated: rows.some((other) => other !== r && dominates(other.vector, r.vector)),
  }));
}

/** Options for {@link selectByObjectives}. */
export interface ParetoSelectionOptions {
  /**
   * How far a candidate's quality may fall below the baseline and still
   * compete. Default 0 — any quality regression disqualifies.
   */
  qualityTolerance?: number;
  /**
   * Milliseconds mapped onto one unit of cost when summing the two savings
   * at the knee point. Default 1000.
   */
  latencyScaleMs?: number;
  /**
   * Smoothing constant of the knee ratio so a candidate matching the
   * baseline's quality is still ranked by its savings. Default 1e-9.
   */
  eps?: number;
}

/** Outcome of {@link selectByObjectives}. */
export interface ParetoSelection {
  /** The non-dominated set after the tolerance filter (baseline included). */
  front: ParetoCandidate[];
  /** Label of the knee-point winner, or undefined when nothing competes. */
  winner?: string;
  /** Candidates dropped by the quality tolerance, in input order. */
  rejectedByTolerance: ParetoCandidate[];
}

/**
 * The selection rule from ADR-0012 (amendment 2026-12-20): filter by
 * `qualityTolerance`, compute the front over what remains (the baseline
 * included, so "change nothing" competes), and pick the knee point —
 * largest combined cost and latency saving per unit of quality. The winner
 * may be the baseline label; the caller treats that as "no change".
 */
export function selectByObjectives(
  baselineLabel: string,
  baseline: ObjectiveVector,
  candidates: readonly ParetoCandidate[],
  options: ParetoSelectionOptions = {},
): ParetoSelection {
  const qualityTolerance = options.qualityTolerance ?? 0;
  const latencyScaleMs = options.latencyScaleMs ?? 1000;
  const eps = options.eps ?? 1e-9;

  const rejectedByTolerance = candidates.filter(
    (c) => c.vector.quality < baseline.quality - qualityTolerance,
  );
  const eligible = candidates.filter(
    (c) => c.vector.quality >= baseline.quality - qualityTolerance,
  );

  const withBaseline: ParetoCandidate[] = [
    { label: baselineLabel, vector: baseline },
    ...eligible,
  ];
  const front = paretoFront(withBaseline);

  let winner: string | undefined;
  let bestRatio = Number.NEGATIVE_INFINITY;
  for (const c of front) {
    const saving =
      baseline.cost -
      c.vector.cost +
      (baseline.latencyP95 - c.vector.latencyP95) / latencyScaleMs;
    const qualityLoss =
      Math.max(c.vector.quality, baseline.quality) - c.vector.quality + eps;
    const ratio = saving / qualityLoss;
    if (ratio > bestRatio) {
      bestRatio = ratio;
      winner = c.label;
    }
  }

  return { front, ...(winner !== undefined ? { winner } : {}), rejectedByTolerance };
}
