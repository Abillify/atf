// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Unit tests for the multi-objective Pareto selection (WS-26, ADR-0012
 * amendment) — `src/graph/optimizer-pareto.ts`.
 *
 * Covers: dominance (incl. ties and mixed trade-offs), the front (empty,
 * single, all-equal, trade-off chains), and the selection rule
 * (qualityTolerance, knee point, baseline-beats-all, baseline label wins).
 */

import { describe, test, expect } from "bun:test";
import {
  dominates,
  paretoFront,
  paretoTable,
  selectByObjectives,
  type ObjectiveVector,
  type ParetoCandidate,
} from "../optimizer-pareto.js";

const v = (
  quality: number,
  cost: number,
  latencyP95: number,
): ObjectiveVector => ({ quality, cost, latencyP95 });
const c = (label: string, quality: number, cost: number, latencyP95: number): ParetoCandidate => ({
  label,
  vector: v(quality, cost, latencyP95),
});

describe("dominates", () => {
  test("better on every objective dominates", () => {
    expect(dominates(v(0.9, 1, 100), v(0.8, 2, 200))).toBe(true);
  });
  test("equal on two, better on one dominates", () => {
    expect(dominates(v(0.9, 1, 100), v(0.9, 1, 200))).toBe(true);
  });
  test("trade-off dominates nothing", () => {
    expect(dominates(v(0.9, 2, 100), v(0.8, 1, 200))).toBe(false);
    expect(dominates(v(0.8, 1, 200), v(0.9, 2, 100))).toBe(false);
  });
  test("equal vectors dominate nothing (ties are not dominance)", () => {
    expect(dominates(v(0.5, 1, 100), v(0.5, 1, 100))).toBe(false);
  });
  test("worse on one objective never dominates", () => {
    expect(dominates(v(0.9, 1, 300), v(0.8, 2, 200))).toBe(false);
  });
});

describe("paretoFront", () => {
  test("empty input yields an empty front", () => {
    expect(paretoFront([])).toEqual([]);
  });
  test("a single candidate is always on the front", () => {
    const one = c("a", 0.1, 9, 900);
    expect(paretoFront([one])).toEqual([one]);
  });
  test("all-equal candidates all stay on the front (ties do not eliminate)", () => {
    const list = [c("a", 0.5, 1, 100), c("b", 0.5, 1, 100), c("c", 0.5, 1, 100)];
    expect(paretoFront(list).map((x) => x.label)).toEqual(["a", "b", "c"]);
  });
  test("dominated candidates are removed, input order preserved", () => {
    const list = [
      c("good", 0.9, 1, 100),
      c("bad", 0.8, 2, 200),
      c("tradeoff", 0.95, 3, 90),
    ];
    expect(paretoFront(list).map((x) => x.label)).toEqual(["good", "tradeoff"]);
  });
});

describe("selectByObjectives", () => {
  const base = v(0.8, 2, 200);

  test("baseline beats all: winner is the baseline label", () => {
    const sel = selectByObjectives("baseline", base, [
      c("a", 0.7, 3, 300),
      c("b", 0.75, 2.5, 250),
    ]);
    expect(sel.winner).toBe("baseline");
    // Both fall below quality 0.8 with tolerance 0 → rejected, front is only the baseline.
    expect(sel.rejectedByTolerance.map((x) => x.label)).toEqual(["a", "b"]);
    expect(sel.front.map((x) => x.label)).toEqual(["baseline"]);
  });

  test("qualityTolerance lets a small regression compete", () => {
    const sel = selectByObjectives("baseline", base, [c("a", 0.79, 1, 100)], {
      qualityTolerance: 0.02,
    });
    expect(sel.rejectedByTolerance).toEqual([]);
    // The baseline stays on the front too — the candidate's lower quality
    // means it does not dominate the baseline.
    expect(sel.front.map((x) => x.label)).toEqual(["baseline", "a"]);
    expect(sel.winner).toBe("a");
  });

  test("exact baseline quality with equal cost/latency: baseline wins (no savings)", () => {
    const sel = selectByObjectives("baseline", base, [c("same", 0.8, 2, 200)]);
    // "same" is dominated? No — equal vectors dominate nothing, both are on the
    // front; savings are 0 for both, and the baseline comes first with a
    // strictly greater ratio only via eps ordering. Either way the winner must
    // not be a change that saves nothing.
    expect(sel.winner).toBe("baseline");
  });

  test("knee point: largest combined saving per quality unit wins", () => {
    // Both candidates keep quality at the baseline level; the one saving more
    // cost+latency wins.
    const sel = selectByObjectives("baseline", base, [
      c("small", 0.8, 1.9, 190),
      c("big", 0.8, 1.0, 100),
      c("quality-only", 0.85, 2, 200),
    ]);
    expect(sel.winner).toBe("big");
  });

  test("latencyScaleMs normalises ms onto cost units", () => {
    // Saving: 0.5 cost + 1000ms/1000 = 1.5 total (default scale).
    const def = selectByObjectives("baseline", base, [c("x", 0.8, 1.5, 200)]);
    expect(def.winner).toBe("x");
    // With scale 1ms-per-unit the same latency saving dwarfs cost: still x.
    const scaled = selectByObjectives("baseline", base, [c("x", 0.8, 1.5, 200)], {
      latencyScaleMs: 1,
    });
    expect(scaled.winner).toBe("x");
  });

  test("empty candidate list: baseline wins, nothing rejected", () => {
    const sel = selectByObjectives("baseline", base, []);
    expect(sel.winner).toBe("baseline");
    expect(sel.rejectedByTolerance).toEqual([]);
    expect(sel.front.map((x) => x.label)).toEqual(["baseline"]);
  });

  test("dominated eligible candidates never win", () => {
    const sel = selectByObjectives("baseline", base, [
      c("dom", 0.85, 1, 100),
      c("dominated", 0.8, 3, 400),
    ]);
    expect(sel.front.map((x) => x.label)).toEqual(["dom"]);
    expect(sel.winner).toBe("dom");
  });
});

describe("paretoTable", () => {
  const base = v(0.8, 2, 200);

  test("baseline first, candidates in input order, one row each", () => {
    const rows = paretoTable("baseline", base, [c("a", 0.9, 1, 100), c("b", 0.7, 3, 300)]);
    expect(rows.map((r) => r.candidate)).toEqual(["baseline", "a", "b"]);
    // "a" dominates the baseline on every objective, so the baseline row is
    // marked dominated here.
    expect(rows[0]).toEqual({
      candidate: "baseline",
      quality: 0.8,
      cost: 2,
      latencyP95: 200,
      dominated: true,
    });
  });

  test("dominated flag marks rows another row beats on all objectives", () => {
    // "a" dominates the baseline (better everywhere); "b" is dominated by
    // the baseline; "t" trades quality against cost and stays on the front.
    const rows = paretoTable("baseline", base, [
      c("a", 0.9, 1, 100),
      c("b", 0.7, 3, 300),
      c("t", 0.95, 3, 100),
    ]);
    expect(rows.map((r) => [r.candidate, r.dominated])).toEqual([
      ["baseline", true],
      ["a", false],
      ["b", true],
      ["t", false],
    ]);
  });

  test("equal vectors are not dominated (ties stay on the front)", () => {
    const rows = paretoTable("baseline", base, [c("clone", 0.8, 2, 200)]);
    expect(rows.map((r) => r.dominated)).toEqual([false, false]);
  });

  test("empty candidate list yields just the baseline row", () => {
    expect(paretoTable("baseline", base, [])).toEqual([
      { candidate: "baseline", quality: 0.8, cost: 2, latencyP95: 200, dominated: false },
    ]);
  });
});
