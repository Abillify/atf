// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Unit tests for the multi-objective Pareto selection (WS-26, ADR-0012
 * amendment) — `src/graph/optimizer-pareto.ts`.
 *
 * Covers: dominance (incl. ties and mixed trade-offs), the front (empty,
 * single, all-equal, trade-off chains), and the selection rule
 * (qualityTolerance, score, selected objectives, minImprovement).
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
    // Equal vectors dominate nothing, so both are on the front, but a change
    // that improves nothing must not win.
    expect(sel.winner).toBe("baseline");
  });

  test("the largest combined gain wins", () => {
    // Both candidates keep quality at the baseline level; the one saving more
    // cost+latency wins.
    const sel = selectByObjectives("baseline", base, [
      c("small", 0.8, 1.9, 190),
      c("big", 0.8, 1.0, 100),
      c("quality-only", 0.85, 2, 200),
    ]);
    expect(sel.winner).toBe("big");
  });

  test("a pure quality gain wins", () => {
    const sel = selectByObjectives("baseline", base, [c("better", 0.95, 2, 200)]);
    expect(sel.winner).toBe("better");
  });

  test("a large quality gain beats a marginally cheaper candidate", () => {
    const sel = selectByObjectives("baseline", base, [
      c("better", 1, 2, 200),
      c("cheaper", 0.8, 1.9, 200),
    ]);
    expect(sel.winner).toBe("better");
  });

  test("a small quality gain does not justify ten times the cost", () => {
    const sel = selectByObjectives("baseline", base, [c("pricey", 0.9, 20, 200)]);
    expect(sel.winner).toBe("baseline");
  });

  test("savings are relative: the unit of cost does not decide", () => {
    // Half the cost at 10 % more latency, in dollars and in micro-dollars.
    for (const unit of [1, 1e-6]) {
      const sel = selectByObjectives("baseline", v(0.8, 2 * unit, 2000), [
        c("cheap", 0.8, unit, 2200),
        c("fast", 0.8, 2 * unit, 1800),
      ]);
      expect(sel.winner).toBe("cheap");
    }
  });

  test("objectives that were not selected do not count", () => {
    const slowButCheap = [c("slow", 0.8, 1, 2000)];
    expect(selectByObjectives("baseline", base, slowButCheap).winner).toBe("baseline");
    const costOnly = selectByObjectives("baseline", base, slowButCheap, {
      objectives: ["quality", "cost"],
    });
    expect(costOnly.winner).toBe("slow");
    // Ignoring latency, the candidate dominates the baseline.
    expect(costOnly.front.map((x) => x.label)).toEqual(["slow"]);
  });

  test("minImprovement keeps noise from changing the flow", () => {
    const noise = [c("noise", 0.81, 1.98, 199)];
    expect(selectByObjectives("baseline", base, noise).winner).toBe("baseline");
    expect(
      selectByObjectives("baseline", base, noise, { minImprovement: 0 }).winner,
    ).toBe("noise");
  });

  test("a free baseline: any cost counts as doubling", () => {
    const free = v(0.8, 0, 200);
    expect(selectByObjectives("baseline", free, [c("paid", 0.95, 0.01, 200)]).winner).toBe(
      "baseline",
    );
    expect(selectByObjectives("baseline", free, [c("free", 0.95, 0, 200)]).winner).toBe("free");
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
