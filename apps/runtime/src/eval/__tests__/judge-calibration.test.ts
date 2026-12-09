// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the judge calibration maths (`../judge-calibration.ts`).
 * Every statistic is checked against a hand-computed reference value.
 */

import { describe, expect, it } from "bun:test";
import {
  calibrationReport,
  cohenKappa,
  parseCalibrationLabels,
  spearmanRho,
} from "../judge-calibration.js";

describe("cohenKappa", () => {
  it("matches the classic textbook example (κ = 0.4)", () => {
    // 50 items: both "yes" 20, both "no" 15, human-yes/judge-no 10,
    // human-no/judge-yes 5.
    //   po = (20+15)/50 = 0.7
    //   pe = (30/50)*(25/50) + (20/50)*(25/50) = 0.30 + 0.20 = 0.5
    //   κ  = (0.7-0.5)/(1-0.5) = 0.4
    const pairs: [string, string][] = [
      ...Array.from({ length: 20 }, (): [string, string] => ["yes", "yes"]),
      ...Array.from({ length: 15 }, (): [string, string] => ["no", "no"]),
      ...Array.from({ length: 10 }, (): [string, string] => ["yes", "no"]),
      ...Array.from({ length: 5 }, (): [string, string] => ["no", "yes"]),
    ];
    expect(cohenKappa(pairs)).toBeCloseTo(0.4, 10);
  });

  it("is 1 for perfect agreement and 0 when agreement equals chance", () => {
    expect(cohenKappa([["a", "a"], ["b", "b"], ["a", "a"]])).toBe(1);
    // Two raters, independent uniform choices with exact chance agreement:
    // rows a,b equally often; cols a,b equally often; agreement 0 of 4 with
    // pe = 0.5 → κ = (0-0.5)/(1-0.5) = -1.
    expect(cohenKappa([["a", "b"], ["a", "b"], ["b", "a"], ["b", "a"]])).toBeCloseTo(-1, 10);
  });

  it("handles the degenerate single-category case (pe = 1)", () => {
    expect(cohenKappa([["x", "x"], ["x", "x"]])).toBe(1);
    expect(cohenKappa([["x", "x"], ["x", "y"]])).toBe(0);
  });

  it("throws on empty input", () => {
    expect(() => cohenKappa([])).toThrow("at least one pair");
  });
});

describe("spearmanRho", () => {
  it("is 1 for a monotone increasing relation and -1 for a reversed one", () => {
    expect(spearmanRho([[1, 10], [2, 20], [3, 30], [4, 40]])).toBeCloseTo(1, 10);
    expect(spearmanRho([[1, 40], [2, 30], [3, 20], [4, 10]])).toBeCloseTo(-1, 10);
  });

  it("uses tie-averaged ranks (hand example ρ = 4.5/√22.5 ≈ 0.9486833)", () => {
    // x = [1,2,2,4] → ranks [1, 2.5, 2.5, 4]; y = [1,2,3,4] → ranks [1,2,3,4].
    // cov = 4.5, varX = 4.5, varY = 5 → ρ = 4.5/√(4.5·5).
    const expected = 4.5 / Math.sqrt(4.5 * 5);
    expect(spearmanRho([[1, 1], [2, 2], [2, 3], [4, 4]])).toBeCloseTo(expected, 10);
    expect(expected).toBeCloseTo(0.9486833, 6);
  });

  it("is invariant under monotone transformations of either side", () => {
    // Ranks only care about order: [10,20,30] vs [0.1, 5, 1000] → ρ = 1.
    expect(spearmanRho([[10, 0.1], [20, 5], [30, 1000]])).toBeCloseTo(1, 10);
  });

  it("throws on fewer than two pairs or a constant side", () => {
    expect(() => spearmanRho([[1, 2]])).toThrow("at least two pairs");
    expect(() => spearmanRho([[1, 5], [2, 5], [3, 5]])).toThrow("no rank variation");
  });
});

describe("parseCalibrationLabels", () => {
  it("parses valid rows with string and numeric labels", () => {
    const rows = parseCalibrationLabels(
      '[{"id":"a","human":"good","judge":"bad"},{"id":"b","human":0.9,"judge":0.7}]',
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ id: "a", human: "good", judge: "bad" });
    expect(rows[1]).toEqual({ id: "b", human: 0.9, judge: 0.7 });
  });

  it("reports positional errors for invalid input", () => {
    expect(() => parseCalibrationLabels("nope")).toThrow("not valid JSON");
    expect(() => parseCalibrationLabels("{}")).toThrow("must be a JSON array");
    expect(() => parseCalibrationLabels('[1]')).toThrow("labels[0]");
    expect(() => parseCalibrationLabels('[{"id":"","human":1,"judge":2}]')).toThrow('"id" must be a non-empty string');
    expect(() => parseCalibrationLabels('[{"id":"x","human":null,"judge":2}]')).toThrow("must be strings or finite numbers");
    expect(() => parseCalibrationLabels('[{"id":"x","human":Number,"judge":2}]')).toThrow("not valid JSON");
  });
});

describe("calibrationReport", () => {
  it("computes κ over all rows and ρ over the numeric subset", () => {
    const report = calibrationReport(
      parseCalibrationLabels(
        JSON.stringify([
          { id: "1", human: "yes", judge: "yes" },
          { id: "2", human: "yes", judge: "yes" },
          { id: "3", human: "no", judge: "no" },
          { id: "4", human: 0.2, judge: 0.4 },
          { id: "5", human: 0.6, judge: 0.8 },
        ]),
      ),
    );
    expect(report.count).toBe(5);
    // Stringified rows: yes/yes ×2, no/no, "0.2"/"0.4", "0.6"/"0.8" → κ over
    // the categories {yes,no,0.2,0.4,0.6,0.8}: po = 3/5 = 0.6; pe sums only
    // over categories present on BOTH sides: (2/5)² + (1/5)² = 0.16+0.04 =
    // 0.20; κ = (0.6-0.2)/(1-0.2) = 0.5.
    expect(report.kappa).toBeCloseTo((0.6 - 0.2) / (1 - 0.2), 10);
    expect(report.rhoCount).toBe(2);
    expect(report.rho).toBeCloseTo(1, 10);
  });

  it("omits ρ when fewer than two numeric rows exist", () => {
    const report = calibrationReport(
      parseCalibrationLabels('[{"id":"a","human":"good","judge":"good"},{"id":"b","human":0.5,"judge":0.5}]'),
    );
    expect(report.count).toBe(2);
    expect(report.rhoCount).toBe(1);
    expect(report.rho).toBeUndefined();
  });

  it("throws on an empty label set", () => {
    expect(() => calibrationReport([])).toThrow("at least one label row");
  });
});
