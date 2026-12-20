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
 *    pick the candidate on the front with the highest {@link objectiveScore}:
 *    the quality gain plus the relative cost and latency savings, all measured
 *    against the baseline. The baseline scores 0 and a candidate has to beat
 *    it by `minImprovement`, so "change nothing" wins unless a candidate is
 *    measurably better.
 *
 * Only the objectives the run selected count. Quality always does: the
 * tolerance filter depends on it.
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

/** Every objective, the default of all functions below. */
export const ALL_OBJECTIVES: readonly ObjectiveName[] = ["quality", "cost", "latency"];

/** The vector as "higher is better" values, reduced to the selected objectives. */
function comparable(v: ObjectiveVector, objectives: readonly ObjectiveName[]): number[] {
  return [
    v.quality,
    ...(objectives.includes("cost") ? [-v.cost] : []),
    ...(objectives.includes("latency") ? [-v.latencyP95] : []),
  ];
}

/**
 * True when `a` dominates `b`: at least as good on every selected objective
 * and strictly better on at least one. Two equal vectors dominate each other
 * in neither direction.
 */
export function dominates(
  a: ObjectiveVector,
  b: ObjectiveVector,
  objectives: readonly ObjectiveName[] = ALL_OBJECTIVES,
): boolean {
  const other = comparable(b, objectives);
  const diffs = comparable(a, objectives).map((value, i) => value - (other[i] ?? 0));
  return diffs.every((d) => d >= 0) && diffs.some((d) => d > 0);
}

/**
 * The Pareto front: every candidate not dominated by any other, in the
 * order given. Empty input yields an empty front; a single candidate is
 * always on the front.
 */
export function paretoFront(
  candidates: readonly ParetoCandidate[],
  objectives: readonly ObjectiveName[] = ALL_OBJECTIVES,
): ParetoCandidate[] {
  return candidates.filter(
    (c) =>
      !candidates.some(
        (other) => other !== c && dominates(other.vector, c.vector, objectives),
      ),
  );
}

/**
 * Saving relative to the baseline: 0.5 = half, -1 = twice as much. Without a
 * baseline value there is nothing to relate to, so any increase counts as
 * doubling (a free model replaced by a paid one is never a small change).
 */
function relativeSaving(baseline: number, value: number): number {
  if (baseline > 0) return (baseline - value) / baseline;
  return value > 0 ? -1 : 0;
}

/**
 * How much better than the baseline a vector is: quality gain in judge-score
 * points plus the relative saving of every selected objective. Relative values
 * need no unit conversion between dollars and milliseconds. The baseline
 * itself scores 0.
 */
export function objectiveScore(
  baseline: ObjectiveVector,
  v: ObjectiveVector,
  objectives: readonly ObjectiveName[] = ALL_OBJECTIVES,
): number {
  return (
    v.quality -
    baseline.quality +
    (objectives.includes("cost") ? relativeSaving(baseline.cost, v.cost) : 0) +
    (objectives.includes("latency")
      ? relativeSaving(baseline.latencyP95, v.latencyP95)
      : 0)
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
  /** True when another row dominates this one on the selected objectives. */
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
  objectives: readonly ObjectiveName[] = ALL_OBJECTIVES,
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
    dominated: rows.some(
      (other) => other !== r && dominates(other.vector, r.vector, objectives),
    ),
  }));
}

/** Options for {@link selectByObjectives}. */
export interface ParetoSelectionOptions {
  /**
   * How far a candidate's quality may fall below the baseline and still
   * compete. Default 0 — any quality regression disqualifies.
   */
  qualityTolerance?: number;
  /** Objectives that count. Default all three; quality always counts. */
  objectives?: readonly ObjectiveName[];
  /**
   * {@link objectiveScore} a candidate needs to replace the baseline, so
   * measurement noise alone does not change a flow. Default 0.05.
   */
  minImprovement?: number;
}

/** Outcome of {@link selectByObjectives}. */
export interface ParetoSelection {
  /** The non-dominated set after the tolerance filter (baseline included). */
  front: ParetoCandidate[];
  /** Label of the winner; the baseline label when no candidate is better. */
  winner: string;
  /** Candidates dropped by the quality tolerance, in input order. */
  rejectedByTolerance: ParetoCandidate[];
}

/**
 * The selection rule from ADR-0012 (amendment 2026-12-20): filter by
 * `qualityTolerance`, compute the front over what remains (baseline
 * included), and pick the highest {@link objectiveScore}. Ties go to the
 * candidate listed first.
 */
export function selectByObjectives(
  baselineLabel: string,
  baseline: ObjectiveVector,
  candidates: readonly ParetoCandidate[],
  options: ParetoSelectionOptions = {},
): ParetoSelection {
  const objectives = options.objectives ?? ALL_OBJECTIVES;
  const minQuality = baseline.quality - (options.qualityTolerance ?? 0);

  const rejectedByTolerance = candidates.filter((c) => c.vector.quality < minQuality);
  const eligible = candidates.filter((c) => c.vector.quality >= minQuality);
  const front = paretoFront(
    [{ label: baselineLabel, vector: baseline }, ...eligible],
    objectives,
  );

  let winner = baselineLabel;
  let best = 0;
  for (const c of front) {
    const score = objectiveScore(baseline, c.vector, objectives);
    if (score >= (options.minImprovement ?? 0.05) && score > best) {
      best = score;
      winner = c.label;
    }
  }
  return { front, winner, rejectedByTolerance };
}
