// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGroundingBound } from "../../bootstrap/guardrails.js";
import { parseLabelledAnswers, splitCheck } from "../../eval/grounding-calibration-run.js";
import type { ReceiptGrounding } from "../../receipts/types.js";
import {
  calibrate,
  calibrationDigest,
  conformalRiskThreshold,
  createCalibratedBound,
  datasetDigest,
  loadGroundingCalibration,
  type LabelledAnswer,
} from "../claims/calibration.js";
import { createGroundednessGate, type GroundednessClaimsVerdictSet } from "../groundedness.js";

const VERIFIER = { kind: "nli-http", model: "nli-1" };
const NOW = new Date("2026-12-22T00:00:00.000Z");

/** Deterministic PRNG, so a failure can be repeated. */
function prng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Right answers score high, wrong ones lower, with overlap and ties. */
function sample(n: number, random: () => number): LabelledAnswer[] {
  return Array.from({ length: n }, () => {
    const correct = random() < 0.75;
    const raw = correct ? 1 - random() ** 2 * 0.6 : random();
    return { score: Math.round(raw * 10) / 10, correct };
  });
}

function calibration(answers: LabelledAnswer[], alpha: number, flows?: string[]) {
  return calibrate(answers, {
    alpha,
    verifier: VERIFIER,
    decomposer: "deterministic",
    ...(flows !== undefined ? { flows } : {}),
    now: NOW,
    validDays: 90,
  });
}

describe("conformalRiskThreshold", () => {
  const rows = (wrong: number[], right: number): LabelledAnswer[] => [
    ...wrong.map((score) => ({ score, correct: false })),
    ...Array.from({ length: right }, () => ({ score: 1, correct: true })),
  ];

  test("lets exactly as many wrong answers through as the bound allows", () => {
    // n = 19, alpha = 0.1: (k + 1) / 20 <= 0.1 allows k = 1.
    expect(conformalRiskThreshold(rows([0.9, 0.7, 0.5], 16), 0.1)).toBe(0.7);
    // alpha = 0.05 allows none.
    expect(conformalRiskThreshold(rows([0.9, 0.7, 0.5], 16), 0.05)).toBe(0.9);
    // Fewer wrong answers than allowed: everything may be delivered.
    expect(conformalRiskThreshold(rows([0.9], 18), 0.1)).toBe(-1);
  });

  test("ties at the threshold are held back", () => {
    expect(conformalRiskThreshold(rows([0.8, 0.8, 0.8], 16), 0.1)).toBe(0.8);
  });

  test("binary rounding does not cost an allowed answer", () => {
    // 0.1 * 30 = 3 allows k = 2.
    expect(conformalRiskThreshold(rows([0.9, 0.8, 0.7, 0.6], 25), 0.1)).toBe(0.7);
  });

  test("refuses a sample too small for alpha and bad input", () => {
    expect(() => conformalRiskThreshold(rows([], 18), 0.05)).toThrow("at least 19");
    expect(() => conformalRiskThreshold(rows([], 19), 0.05)).not.toThrow();
    expect(() => conformalRiskThreshold(rows([], 19), 1)).toThrow("alpha");
    expect(() => conformalRiskThreshold([{ score: Number.NaN, correct: true }], 0.5)).toThrow("score");
  });

  test("keeps the bound on new answers from the same source", () => {
    const random = prng(7);
    for (const [n, alpha] of [
      [40, 0.1],
      [100, 0.05],
      [300, 0.02],
    ] as const) {
      let wrong = 0;
      const rounds = 20_000;
      for (let i = 0; i < rounds; i++) {
        const threshold = conformalRiskThreshold(sample(n, random), alpha);
        const [next] = sample(1, random);
        if (next !== undefined && !next.correct && next.score > threshold) wrong += 1;
      }
      // Four standard errors of slack for the simulation itself.
      const slack = 4 * Math.sqrt((alpha * (1 - alpha)) / rounds);
      expect(wrong / rounds).toBeLessThanOrEqual(alpha + slack);
    }
  });
});

describe("calibrate", () => {
  test("refuses a bound under which nothing would be delivered", () => {
    const useless = Array.from({ length: 50 }, (_, i) => ({ score: 1, correct: i % 2 === 0 }));
    expect(() => calibration(useless, 0.05)).toThrow("out of reach");
  });

  test("records what the bound depends on", () => {
    const answers = sample(200, prng(1));
    const c = calibration(answers, 0.05);
    expect(c).toMatchObject({ alpha: 0.05, answers: 200, verifier: VERIFIER });
    expect(c.valid_until).toBe("2027-03-22T00:00:00.000Z");
    expect(datasetDigest([...answers].reverse())).toBe(c.dataset_digest);
    expect(datasetDigest(answers.slice(1))).not.toBe(c.dataset_digest);
  });
});

describe("the calibrated gate", () => {
  const answers: LabelledAnswer[] = [
    { score: 0.8, correct: false },
    ...Array.from({ length: 30 }, () => ({ score: 1, correct: true })),
  ];
  const c = calibration(answers, 0.05, ["support"]);

  function gate(set: Partial<GroundednessClaimsVerdictSet>, now = NOW.getTime()) {
    const full: GroundednessClaimsVerdictSet = {
      verifier: VERIFIER,
      fail_mode: "open",
      results: [],
      claims_total: 10,
      supported: 9,
      contradicted: 0,
      unverifiable: 1,
      errored: 0,
      no_evidence: false,
      supported_ratio: 0.9,
      ...set,
    };
    const grounding: ReceiptGrounding = {
      verifier: full.verifier,
      claims: [],
      supported_ratio: full.supported_ratio,
    };
    const gate = createGroundednessGate({
      enabled: true,
      mode: "abstain",
      groundednessType: "claims",
      abstainThreshold: 0.1,
      claimsRunner: async () => ({
        result: {
          score: full.supported_ratio,
          passed: true,
          checkedSentences: 10,
          unsupported: [],
          noSources: full.no_evidence,
        },
        set: full,
        decomposition: { decomposer: "deterministic" },
        grounding,
      }),
      bound: createCalibratedBound(c, () => now),
    } as unknown as Parameters<typeof createGroundednessGate>[0]);
    if (gate === undefined) throw new Error("expected a gate");
    return (flowId: string) => gate.evaluate("a", ["s"], undefined, undefined, flowId);
  }

  test("delivers above the threshold and states the bound", async () => {
    // 32 * 0.05 allows no wrong answer above the threshold.
    expect(c.threshold).toBe(0.8);

    const report = await gate({})("support");
    expect(report.abstainResponse).toBeUndefined();
    expect(report.claims?.grounding.bound).toEqual({
      method: "conformal-risk-control",
      claim: "delivered_and_wrong",
      alpha: 0.05,
      threshold: 0.8,
      calibration_answers: 31,
      calibration_digest: calibrationDigest(c),
      valid_until: c.valid_until,
    });
  });

  test("holds an answer back at the threshold, whatever the uncalibrated one says", async () => {
    const report = await gate({ supported_ratio: 0.8 })("support");
    expect(report.abstainResponse).toContain("cannot answer this reliably");
    expect(report.claims?.grounding.bound?.alpha).toBe(0.05);
  });

  test("states no bound for an answer the calibration does not cover", async () => {
    const boundOf = async (run: Promise<{ claims?: { grounding: ReceiptGrounding } }>) =>
      (await run).claims?.grounding.bound;
    expect(await boundOf(gate({})("hr"))).toBeUndefined();
    expect(await boundOf(gate({ verifier: { kind: "lexical", model: "x" } })("support"))).toBeUndefined();
    expect(await boundOf(gate({ errored: 1 })("support"))).toBeUndefined();
    expect(await boundOf(gate({ no_evidence: true })("support"))).toBeUndefined();
    expect(await boundOf(gate({}, Date.parse(c.valid_until))("support"))).toBeUndefined();
  });
});

describe("startup", () => {
  test("a calibration that cannot apply stops the start", () => {
    const dir = mkdtempSync(join(tmpdir(), "atf-calibration-"));
    try {
      const file = join(dir, "c.json");
      const c = calibrate(sample(200, prng(1)), {
        alpha: 0.05,
        verifier: VERIFIER,
        decomposer: "deterministic",
        now: new Date(),
        validDays: 1,
      });
      writeFileSync(file, JSON.stringify(c));
      const logger = { info: () => {}, warn: () => {} };
      const config = {
        groundednessCalibrationFile: file,
        groundednessEnabled: true,
        groundednessMode: "abstain" as const,
        groundednessType: "claims" as const,
      };
      expect(loadGroundingCalibration(file)).toEqual(c);
      expect(buildGroundingBound(config, VERIFIER, logger)).toBeDefined();
      expect(buildGroundingBound({}, VERIFIER, logger)).toBeUndefined();
      expect(() =>
        buildGroundingBound({ ...config, groundednessMode: "block" }, VERIFIER, logger),
      ).toThrow("GROUNDEDNESS_MODE=abstain");
      expect(() =>
        buildGroundingBound(config, { kind: "lexical", model: "x" }, logger),
      ).toThrow("Calibrate again");
      expect(() => buildGroundingBound(config, undefined, logger)).toThrow("no claim verifier");
      writeFileSync(file, JSON.stringify({ ...c, alpha: 2 }));
      expect(() => buildGroundingBound(config, VERIFIER, logger)).toThrow("alpha");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("labelled answers", () => {
  const row = (ratio: number, correct: boolean, verdict = "supported", model = "nli-1") =>
    JSON.stringify({
      correct,
      grounding: {
        verifier: { kind: "nli-http", model },
        supported_ratio: ratio,
        claims: [{ verdict }],
      },
    });

  test("come from receipts; answers without an assessment are left out", () => {
    const parsed = parseLabelledAnswers(
      [row(1, true), "", row(0.5, false, "contradicted"), row(1, false, "unverifiable")].join("\n"),
    );
    expect(parsed).toEqual({
      answers: [
        { score: 1, correct: true },
        { score: 0.5, correct: false },
      ],
      verifier: VERIFIER,
      unassessed: 1,
    });
  });

  test("two verifiers do not mix", () => {
    expect(() =>
      parseLabelledAnswers([row(1, true), row(1, true, "supported", "nli-2")].join("\n")),
    ).toThrow("line 2");
    expect(() => parseLabelledAnswers("{}")).toThrow("line 1");
    expect(() => parseLabelledAnswers("")).toThrow("no labelled answers");
  });

  test("the split check stays within the bound", () => {
    const result = splitCheck(sample(400, prng(3)), 0.05, 300, prng(4));
    expect(result?.deliveredWrong).toBeLessThanOrEqual(0.055);
    expect(result?.delivered).toBeGreaterThan(0.3);
  });
});
