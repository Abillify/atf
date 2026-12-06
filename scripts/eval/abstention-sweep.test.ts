// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
	conformalThreshold,
	mulberry32,
	renderMarkdown,
	scoreQuestions,
	shuffled,
	sweepGrid,
	buildSweepReport,
	type ScoredQuestion,
} from "./abstention-sweep.ts";
import { parseGoldenSet } from "./golden-set.ts";
import type { EvalCase } from "./metrics.ts";
import type { SearchHit } from "./retrieval.ts";

const set = parseGoldenSet({
	version: "1.0.0",
	documents: [{ id: "d1", reference: "/a/b.pdf", kind: "pdf", title: "T", pages: 5 }],
	questions: [
		{ id: "a1", document: "d1", question: "A1?", expectedPages: [1] },
		{ id: "a2", document: "d1", question: "A2?", expectedPages: [2] },
		{ id: "x1", document: "d1", question: "X1?", abstain: true },
		{ id: "x2", document: "d1", question: "X2?", abstain: true },
	],
});

const hit = (score?: number): SearchHit =>
	score === undefined ? { reference: "/a/b.pdf" } : { reference: "/a/b.pdf", score };

describe("scoreQuestions", () => {
	test("takes the top score within the cutoff and the gold label", () => {
		const capture: Record<string, SearchHit[]> = {
			a1: [hit(0.4), hit(0.9)],
			a2: [hit(0.2)],
			x1: [hit(0.3)],
			x2: [],
		};
		const rows = scoreQuestions(set, capture, 1);
		expect(rows.map((r) => [r.id, r.abstain, r.topScore])).toEqual([
			["a1", false, 0.4],
			["a2", false, 0.2],
			["x1", true, 0.3],
			["x2", true, null],
		]);
	});

	test("a question missing from the capture scores as null, not as an error", () => {
		const rows = scoreQuestions(set, {}, 5);
		expect(rows.every((r) => r.topScore === null)).toBe(true);
	});
});

describe("sweepGrid", () => {
	// Hand-computed case set: two answerable (top scores 0.8 and 0.2) and two
	// abstain questions (top scores 0.6 and no hit at all).
	const cases: EvalCase[] = [
		{ id: "a1", expectedPageRefs: ["p1"], expectedFigureRefs: [], hits: [{ pageRefs: ["p1"], figureRefs: [], score: 0.8 }] },
		{ id: "a2", expectedPageRefs: ["p2"], expectedFigureRefs: [], hits: [{ pageRefs: ["p2"], figureRefs: [], score: 0.2 }] },
		{ id: "x1", expectedPageRefs: [], expectedFigureRefs: [], hits: [{ pageRefs: [], figureRefs: [], score: 0.6 }], abstain: true },
		{ id: "x2", expectedPageRefs: [], expectedFigureRefs: [], hits: [], abstain: true },
	];

	test("scores each threshold exactly like the harness gate", () => {
		const rows = sweepGrid(cases, 1, [0, 0.3, 0.7]);
		// Threshold 0: every returned hit answers → x1 answered (false answer),
		// x2 abstains correctly; both answerable answered. Precision is
		// correctAbstentions / abstained = 1/1.
		expect(rows[0]).toEqual({
			threshold: 0,
			abstentionPrecision: 1,
			abstentionRecall: 0.5,
			falseAnswerRate: 0.5,
			falseAbstentionRate: 0,
			abstained: 1,
		});
		// Threshold 0.3: x1 (0.6) still answered, x2 abstains; a2 (0.2) now
		// abstains too → abstained 2, one of them correct.
		expect(rows[1]).toEqual({
			threshold: 0.3,
			abstentionPrecision: 0.5,
			abstentionRecall: 0.5,
			falseAnswerRate: 0.5,
			falseAbstentionRate: 0.5,
			abstained: 2,
		});
		// Threshold 0.7: only a1 answers; both abstain questions abstain
		// correctly (2 of all 3 abstentions), a2 falsely.
		expect(rows[2]).toEqual({
			threshold: 0.7,
			abstentionPrecision: Math.round((2 / 3) * 1e12) / 1e12,
			abstentionRecall: 1,
			falseAnswerRate: 0,
			falseAbstentionRate: 0.5,
			abstained: 3,
		});
	});
});

describe("split conformal calibration", () => {
	test("mulberry32 is deterministic per seed", () => {
		const a = mulberry32(7);
		const b = mulberry32(7);
		expect([a(), a(), a()]).toEqual([b(), b(), b()]);
	});

	test("shuffled is a permutation", () => {
		const items = [1, 2, 3, 4, 5, 6];
		const out = shuffled(items, mulberry32(1));
		expect([...out].sort()).toEqual(items);
	});

	// 40 abstain questions with top scores 0.01…0.40 and 40 answerable ones
	// with top scores 0.61…1.00: a clean separation around 0.5.
	const synthetic = (): ScoredQuestion[] => [
		...Array.from({ length: 40 }, (_, i) => ({
			id: `x${i}`,
			abstain: true,
			topScore: (i + 1) / 100,
		})),
		...Array.from({ length: 40 }, (_, i) => ({
			id: `a${i}`,
			abstain: false,
			topScore: (i + 61) / 100,
		})),
	];

	test("computes the conformal quantile and checks it on the holdout", () => {
		const result = conformalThreshold(synthetic(), 0.1, 0.5, 42);
		expect(result.alpha).toBe(0.1);
		expect(result.calibrationQuestions).toBe(40);
		expect(result.holdoutQuestions).toBe(40);
		// 20 calibration abstain scores (a random half of 0.01…0.40); the
		// threshold is the rank ⌈0.9·21⌉ = 19 of the sorted calibration
		// scores, so it sits near the top of the abstain range — below the
		// answerable range.
		expect(result.threshold).toBeGreaterThanOrEqual(0.3);
		expect(result.threshold).toBeLessThan(0.61);
		// With the clean separation the holdout false-answer rate must stay
		// within α (the guarantee) and the false-abstention rate must be 0.
		expect(result.holdoutFalseAnswerRate).toBeLessThanOrEqual(0.1);
		expect(result.holdoutFalseAbstentionRate).toBe(0);
		expect(result.guaranteeHolds).toBe(true);
	});

	test("the coverage guarantee holds on average and within sampling tolerance", () => {
		// The conformal statement is a marginal one: averaged over exchangeable
		// splits the false-answer rate is ≤ α. A single split is a finite draw
		// and may exceed α, but not by more than three holdout standard
		// deviations (Hoeffding-scale tolerance) for a separable score
		// distribution like this one.
		const alpha = 0.1;
		const seeds = [1, 2, 3, 17, 42, 99, 123, 2024, 7, 55];
		let sum = 0;
		for (const seed of seeds) {
			const result = conformalThreshold(synthetic(), alpha, 0.5, seed);
			const holdoutAbstain = Math.ceil(result.holdoutQuestions / 2);
			const tolerance = 3 * Math.sqrt((alpha * (1 - alpha)) / holdoutAbstain);
			expect(result.holdoutFalseAnswerRate).toBeLessThanOrEqual(alpha + tolerance);
			sum += result.holdoutFalseAnswerRate;
		}
		expect(sum / seeds.length).toBeLessThanOrEqual(alpha);
	});

	test("an alpha the calibration cannot support yields an always-abstain threshold", () => {
		// α smaller than 1/(n+1) of the calibration abstain set: the conformal
		// rank exceeds the sample, so no finite threshold can control α.
		const rows: ScoredQuestion[] = [
			...Array.from({ length: 4 }, (_, i) => ({ id: `x${i}`, abstain: true, topScore: 0.5 })),
			{ id: "a1", abstain: false, topScore: 0.9 },
			{ id: "a2", abstain: false, topScore: 0.8 },
		];
		const result = conformalThreshold(rows, 0.05, 0.5, 3);
		expect(result.threshold).toBe(Number.POSITIVE_INFINITY);
		// Always abstain: no false answers, but every answerable holdout
		// question is a false abstention.
		expect(result.holdoutFalseAnswerRate).toBe(0);
		expect(result.guaranteeHolds).toBe(true);
	});

	test("rejects malformed inputs", () => {
		const rows = synthetic();
		expect(() => conformalThreshold(rows, 0, 0.5, 1)).toThrow(/--alpha/);
		expect(() => conformalThreshold(rows, 1, 0.5, 1)).toThrow(/--alpha/);
		expect(() => conformalThreshold(rows, 0.1, 1, 1)).toThrow(/--calibration-fraction/);
		expect(() => conformalThreshold([rows[0] as ScoredQuestion], 0.1, 0.5, 1)).toThrow(
			/at least 2/,
		);
		// No abstain question in the calibration split → nothing to calibrate.
		const answerableOnly = rows.filter((r) => !r.abstain);
		expect(() => conformalThreshold(answerableOnly, 0.1, 0.5, 1)).toThrow(
			/no abstain questions/,
		);
	});
});

describe("report", () => {
	test("the Markdown names the grid and the conformal outcome", () => {
		const rows = scoreQuestions(set, { a1: [hit(0.8)], x1: [hit(0.6)] }, 5);
		const cases: EvalCase[] = [
			{ id: "a1", expectedPageRefs: ["p1"], expectedFigureRefs: [], hits: [{ pageRefs: ["p1"], figureRefs: [], score: 0.8 }] },
			{ id: "x1", expectedPageRefs: [], expectedFigureRefs: [], hits: [{ pageRefs: [], figureRefs: [], score: 0.6 }], abstain: true },
		];
		const report = buildSweepReport("t", "1.0.0", "fixture.json", 5, rows, cases, [0.5], null);
		const md = renderMarkdown(report);
		expect(md).toContain("# Abstention sweep — t");
		expect(md).toContain("| 0.5 |");
		expect(report.no_scores).toBe(false);
	});

	test("a capture without any score says so instead of sweeping", () => {
		const rows = scoreQuestions(set, {}, 5);
		const report = buildSweepReport("t", "1.0.0", "fixture.json", 5, rows, [], [0.5], null);
		expect(report.no_scores).toBe(true);
		expect(renderMarkdown(report)).toContain("No raw scores captured");
	});
});
