// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Judge calibration statistics (T2.3).
 *
 * Compares LLM-judge verdicts against human labels:
 *   - Cohen's κ for categorical agreement (chance-corrected),
 *   - Spearman's ρ for ordinal/score agreement (rank correlation).
 *
 * All functions are pure — no I/O, no time — so the maths is unit-testable
 * against hand-computed reference values. The CLI (`judge calibrate`) is a
 * thin wrapper over this module.
 */

/** One judge-vs-human comparison row from a labels file. */
export interface CalibrationPair {
  id: string;
  human: string | number;
  judge: string | number;
}

/**
 * Parses the `--labels` file content: a JSON array of
 * `{ "id": string, "human": string|number, "judge": string|number }`.
 * Throws with a positional message on the first invalid entry.
 */
export function parseCalibrationLabels(raw: string): CalibrationPair[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Labels file is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!Array.isArray(value)) {
    throw new Error("Labels file must be a JSON array of { id, human, judge }.");
  }
  return value.map((entry, index): CalibrationPair => {
    if (entry === null || typeof entry !== "object") {
      throw new Error(`labels[${index}]: must be an object with id, human, judge`);
    }
    const e = entry as { id?: unknown; human?: unknown; judge?: unknown };
    if (typeof e.id !== "string" || e.id.length === 0) {
      throw new Error(`labels[${index}]: "id" must be a non-empty string`);
    }
    const label = (v: unknown): string | number | undefined =>
      typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) ? v : undefined;
    const human = label(e.human);
    const judge = label(e.judge);
    if (human === undefined || judge === undefined) {
      throw new Error(
        `labels[${index}] ("${e.id}"): "human" and "judge" must be strings or finite numbers`,
      );
    }
    return { id: e.id, human, judge };
  });
}

/**
 * Cohen's κ for two categorical raters: (po − pe) / (1 − pe) with observed
 * agreement po and chance agreement pe. Throws on empty input. When both
 * raters use a single category (pe = 1, κ undefined by definition), returns
 * 1 if they agree and 0 otherwise.
 */
export function cohenKappa(pairs: readonly (readonly [string, string])[]): number {
  if (pairs.length === 0) throw new Error("cohenKappa requires at least one pair.");
  const n = pairs.length;
  const categories = new Set<string>();
  const rowTotals = new Map<string, number>();
  const colTotals = new Map<string, number>();
  let agree = 0;
  for (const [human, judge] of pairs) {
    categories.add(human);
    categories.add(judge);
    rowTotals.set(human, (rowTotals.get(human) ?? 0) + 1);
    colTotals.set(judge, (colTotals.get(judge) ?? 0) + 1);
    if (human === judge) agree++;
  }
  const po = agree / n;
  let pe = 0;
  for (const category of categories) {
    pe += ((rowTotals.get(category) ?? 0) / n) * ((colTotals.get(category) ?? 0) / n);
  }
  if (pe === 1) return po === 1 ? 1 : 0;
  return (po - pe) / (1 - pe);
}

/** Average ranks (1-based, ties share the mean of the ranks they span). */
function averageRanks(values: readonly number[]): number[] {
  const indexed = values.map((value, index) => ({ value, index }));
  indexed.sort((a, b) => a.value - b.value);
  const ranks = new Array<number>(values.length);
  let i = 0;
  while (i < indexed.length) {
    let j = i;
    while (j + 1 < indexed.length && indexed[j + 1]?.value === indexed[i]?.value) j++;
    const rank = (i + j + 2) / 2; // ranks i+1 … j+1 → mean
    for (let k = i; k <= j; k++) {
      const at = indexed[k];
      if (at !== undefined) ranks[at.index] = rank;
    }
    i = j + 1;
  }
  return ranks;
}

/**
 * Spearman's ρ: Pearson correlation of the (tie-averaged) ranks. Throws on
 * fewer than two pairs or when either side is constant (ρ undefined).
 */
export function spearmanRho(pairs: readonly (readonly [number, number])[]): number {
  if (pairs.length < 2) throw new Error("spearmanRho requires at least two pairs.");
  const rho = pearson(
    averageRanks(pairs.map((p) => p[0])),
    averageRanks(pairs.map((p) => p[1])),
  );
  if (Number.isNaN(rho)) {
    throw new Error("spearmanRho is undefined when one side has no rank variation.");
  }
  return rho;
}

function pearson(xs: readonly number[], ys: readonly number[]): number {
  const n = xs.length;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let cov = 0;
  let varX = 0;
  let varY = 0;
  for (let i = 0; i < n; i++) {
    const dx = (xs[i] ?? 0) - meanX;
    const dy = (ys[i] ?? 0) - meanY;
    cov += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }
  if (varX === 0 || varY === 0) return Number.NaN;
  return cov / Math.sqrt(varX * varY);
}

/** Aggregate calibration report over the parsed label rows. */
export interface CalibrationReport {
  /** Rows compared. */
  count: number;
  /** Cohen's κ over every row (labels compared as strings). */
  kappa: number;
  /** Rows usable for ρ (both labels numeric) — may be fewer than `count`. */
  rhoCount: number;
  /** Spearman's ρ over the numeric rows; absent when fewer than 2 exist. */
  rho?: number;
}

/**
 * Builds the calibration report: κ always over all rows (labels stringified),
 * ρ over the subset where both human and judge labels are numeric.
 */
export function calibrationReport(pairs: readonly CalibrationPair[]): CalibrationReport {
  if (pairs.length === 0) throw new Error("Calibration requires at least one label row.");
  const numeric: [number, number][] = [];
  for (const p of pairs) {
    const human = typeof p.human === "number" ? p.human : Number(p.human);
    const judge = typeof p.judge === "number" ? p.judge : Number(p.judge);
    if (Number.isFinite(human) && Number.isFinite(judge)) numeric.push([human, judge]);
  }
  return {
    count: pairs.length,
    kappa: cohenKappa(pairs.map((p) => [String(p.human), String(p.judge)] as const)),
    rhoCount: numeric.length,
    ...(numeric.length >= 2 ? { rho: spearmanRho(numeric) } : {}),
  };
}
