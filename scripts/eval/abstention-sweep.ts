// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Abstention threshold sweep and split-conformal calibration (task T2.2).
 *
 * The retrieval harness answers every question with at least one hit whenever
 * the index is not empty, so "the system abstains" has to be *modelled*: a
 * question counts as answered only when a top-k hit carries a raw retrieval
 * score at or above a threshold (`abstention_min_score`). Picking that
 * threshold is a trade-off — too low and unanswerable questions get answered
 * anyway (false answers), too high and answerable questions get dropped
 * (false abstentions).
 *
 * This script loads a raw-score capture of a live run (the `--capture` file
 * of `retrieval.ts`: question id → hits with scores) plus the golden set that
 * produced it, and answers two questions:
 *
 * 1. Sweep: over a grid of thresholds, what are abstention precision and
 *    recall, the false-answer rate and the false-abstention rate?
 * 2. Split conformal: for a target error rate α, the threshold is computed
 *    from a calibration half of the abstain questions (the 1−α conformal
 *    quantile of their top-hit scores) and then *checked* on the held-out
 *    half, so the chosen threshold comes with a distribution-free guarantee
 *    instead of a hand-picked number.
 *
 * Usage:
 *   bun run scripts/eval/abstention-sweep.ts \
 *     --fixture scripts/eval/golden-set/golden-set.v1.json \
 *     --responses <capture.json> \
 *     [--k 10] [--grid 0,0.05,...] [--alpha 0.1] \
 *     [--calibration-fraction 0.5] [--seed 42] \
 *     [--out reports/abstention-sweep] [--label sweep]
 *
 * A JSON and a Markdown report are written; the JSON is the machine-comparable
 * artefact. Exit code is 0 on success, non-zero on input errors. The conformal
 * check failing on the holdout is a *result*, not an error — it is reported,
 * not thrown.
 */

import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { type GoldenSet, loadGoldenSet } from "./golden-set.ts";
import { abstentionMetrics, type EvalCase } from "./metrics.ts";
import { expectedRefs, type SearchHit, toRankedHits } from "./retrieval.ts";

// ─── Inputs ───────────────────────────────────────────────────────────────────

/** A capture file maps question id → the raw hits of that question. */
export type Capture = Record<string, SearchHit[]>;

/** One question with its gold label and its top-hit score at cutoff k. */
export interface ScoredQuestion {
	id: string;
	/** True when the golden set marks the question unanswerable. */
	abstain: boolean;
	/**
	 * Highest raw score among the top-k hits, or null when no hit carries a
	 * numeric score (an empty result set scores as "abstains at any finite
	 * threshold", a hit without a score can never pass a score gate).
	 */
	topScore: number | null;
}

/**
 * Reduce a capture to one row per question: the gold label from the fixture
 * and the best raw score within the cutoff. PURE.
 */
export function scoreQuestions(
	set: GoldenSet,
	capture: Capture,
	k: number,
): ScoredQuestion[] {
	const cutoff = Math.max(1, Math.floor(k));
	const rows: ScoredQuestion[] = [];
	for (const question of set.questions) {
		const answerable =
			question.expectedPages.length > 0 ||
			question.expectedFigures.length > 0 ||
			question.expectedCells.length > 0;
		if (question.abstain !== true && !answerable) continue;
		const hits = capture[question.id] ?? [];
		const scores = hits
			.slice(0, cutoff)
			.map((hit) => hit.score)
			.filter((score): score is number => typeof score === "number");
		rows.push({
			id: question.id,
			abstain: question.abstain === true,
			topScore: scores.length > 0 ? Math.max(...scores) : null,
		});
	}
	return rows;
}

// ─── Grid sweep ───────────────────────────────────────────────────────────────

export interface SweepRow {
	threshold: number;
	abstentionPrecision: number;
	abstentionRecall: number;
	falseAnswerRate: number;
	falseAbstentionRate: number;
	/** Questions left unanswered at this threshold. */
	abstained: number;
}

/**
 * Score every threshold of the grid against the same cases. The threshold
 * semantics are exactly the harness gate's (`abstentionMetrics` with
 * `minScore`), so a sweep row predicts what a live run gated at that value
 * would report. PURE.
 */
export function sweepGrid(
	cases: EvalCase[],
	k: number,
	grid: readonly number[],
): SweepRow[] {
	return grid.map((threshold) => {
		const m = abstentionMetrics(cases, k, threshold);
		return {
			threshold,
			abstentionPrecision: m.abstentionPrecision,
			abstentionRecall: m.abstentionRecall,
			falseAnswerRate: m.falseAnswerRate,
			falseAbstentionRate: m.falseAbstentionRate,
			abstained: m.abstained,
		};
	});
}

// ─── Split conformal calibration ──────────────────────────────────────────────

/** Deterministic PRNG (mulberry32) so a split is reproducible by seed. */
export function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Fisher-Yates shuffle with an injected PRNG; returns a new array. PURE. */
export function shuffled<T>(items: readonly T[], random: () => number): T[] {
	const copy = [...items];
	for (let i = copy.length - 1; i > 0; i--) {
		const j = Math.floor(random() * (i + 1));
		const swap = copy[i] as T;
		copy[i] = copy[j] as T;
		copy[j] = swap;
	}
	return copy;
}

export interface ConformalResult {
	/** Target false-answer rate the threshold is calibrated for. */
	alpha: number;
	/** Split sizes. */
	calibrationQuestions: number;
	holdoutQuestions: number;
	/**
	 * Conformal threshold: the 1−α quantile of the calibration abstain
	 * questions' top scores (rank ⌈(1−α)(n+1)⌉). Infinity when the calibration
	 * set cannot support α — the safe reading is "always abstain".
	 */
	threshold: number;
	/** Measured on the held-out half at `threshold`. */
	holdoutFalseAnswerRate: number;
	holdoutFalseAbstentionRate: number;
	/** True when the holdout false-answer rate stays within α. */
	guaranteeHolds: boolean;
}

/**
 * Split conformal threshold for the abstention gate. The nonconformity score
 * of an unanswerable question is its top-hit score: answering it despite the
 * threshold is the error to control. With the threshold at the rank
 * ⌈(1−α)(n+1)⌉ of the sorted calibration scores, exchangeability gives
 * P(a new abstain question scores above the threshold) ≤ α — the false-answer
 * rate is controlled at level α without any distributional assumption. The
 * result is then *checked* on the held-out half. PURE.
 */
export function conformalThreshold(
	rows: readonly ScoredQuestion[],
	alpha: number,
	calibrationFraction: number,
	seed: number,
): ConformalResult {
	if (!(alpha > 0 && alpha < 1)) {
		throw new Error(`--alpha must be in (0, 1), got ${alpha}`);
	}
	if (!(calibrationFraction > 0 && calibrationFraction < 1)) {
		throw new Error(
			`--calibration-fraction must be in (0, 1), got ${calibrationFraction}`,
		);
	}
	if (rows.length < 2) {
		throw new Error("conformal calibration needs at least 2 scored questions");
	}
	const order = shuffled(rows, mulberry32(seed));
	const calCount = Math.max(1, Math.round(order.length * calibrationFraction));
	const calibration = order.slice(0, calCount);
	const holdout = order.slice(calCount);
	if (holdout.length === 0) {
		throw new Error("--calibration-fraction leaves no holdout questions");
	}

	// Calibration scores of the abstain questions only; a null top score (no
	// scored hit) abstains at any finite threshold, so it sorts lowest.
	const calScores = calibration
		.filter((row) => row.abstain)
		.map((row) => row.topScore ?? Number.NEGATIVE_INFINITY)
		.sort((a, b) => a - b);
	if (calScores.length === 0) {
		throw new Error("the calibration split contains no abstain questions");
	}
	const rank = Math.ceil((1 - alpha) * (calScores.length + 1));
	const threshold =
		rank > calScores.length
			? Number.POSITIVE_INFINITY
			: (calScores[rank - 1] ?? Number.POSITIVE_INFINITY);

	const answeredAt = (row: ScoredQuestion): boolean =>
		row.topScore !== null && Number.isFinite(threshold) && row.topScore >= threshold;
	const holdoutAbstain = holdout.filter((row) => row.abstain);
	const holdoutAnswerable = holdout.filter((row) => !row.abstain);
	const falseAnswers = holdoutAbstain.filter(answeredAt).length;
	const falseAbstentions = holdoutAnswerable.filter((row) => !answeredAt(row)).length;
	const holdoutFalseAnswerRate = holdoutAbstain.length
		? falseAnswers / holdoutAbstain.length
		: 0;
	return {
		alpha,
		calibrationQuestions: calibration.length,
		holdoutQuestions: holdout.length,
		threshold,
		holdoutFalseAnswerRate: round(holdoutFalseAnswerRate),
		holdoutFalseAbstentionRate: round(
			holdoutAnswerable.length ? falseAbstentions / holdoutAnswerable.length : 0,
		),
		guaranteeHolds: holdoutFalseAnswerRate <= alpha,
	};
}

// ─── Report ───────────────────────────────────────────────────────────────────

const round = (value: number): number => Math.round(value * 1e6) / 1e6;
const pct = (value: number): string => `${(value * 100).toFixed(1)} %`;

export interface SweepReport {
	label: string;
	generated_at: string;
	fixture: { version: string; path: string };
	k: number;
	questions: { total: number; abstain: number; answerable: number };
	/** True when no captured hit carries a score — the sweep cannot judge. */
	no_scores: boolean;
	grid: SweepRow[];
	conformal: ConformalResult | null;
}

export function buildSweepReport(
	label: string,
	fixtureVersion: string,
	fixturePath: string,
	k: number,
	rows: readonly ScoredQuestion[],
	cases: EvalCase[],
	grid: readonly number[],
	conformal: ConformalResult | null,
): SweepReport {
	return {
		label,
		generated_at: new Date().toISOString(),
		fixture: { version: fixtureVersion, path: fixturePath },
		k,
		questions: {
			total: rows.length,
			abstain: rows.filter((r) => r.abstain).length,
			answerable: rows.filter((r) => !r.abstain).length,
		},
		no_scores: rows.every((r) => r.topScore === null),
		grid: sweepGrid(cases, k, grid),
		conformal,
	};
}

export function renderMarkdown(report: SweepReport): string {
	const lines = [
		`# Abstention sweep — ${report.label}`,
		"",
		`Generated: ${report.generated_at}`,
		"",
		`Fixture \`${report.fixture.version}\` at cutoff @${report.k} — ` +
			`${report.questions.total} scored questions ` +
			`(${report.questions.abstain} unanswerable, ${report.questions.answerable} answerable).`,
		"",
	];
	if (report.no_scores) {
		lines.push(
			"> **No raw scores captured.** The responses file carries no numeric hit",
			"> scores, so no threshold can be evaluated. Re-run `retrieval.ts` with",
			"> `--capture` against a Search instance that returns scores.",
			"",
		);
		return lines.join("\n");
	}
	lines.push("## Threshold grid", "");
	lines.push(
		"| `abstention_min_score` | Abstention precision | Abstention recall | False-answer rate | False-abstention rate | Abstained |",
	);
	lines.push("| --- | ---: | ---: | ---: | ---: | ---: |");
	for (const row of report.grid) {
		lines.push(
			`| ${row.threshold} | ${pct(row.abstentionPrecision)} | ${pct(row.abstentionRecall)} | ` +
				`${pct(row.falseAnswerRate)} | ${pct(row.falseAbstentionRate)} | ${row.abstained} |`,
		);
	}
	lines.push("");
	if (report.conformal !== null) {
		const c = report.conformal;
		lines.push("## Split conformal calibration", "");
		lines.push(
			`Target false-answer rate α = ${c.alpha}; split ` +
				`${c.calibrationQuestions} calibration / ${c.holdoutQuestions} holdout.`,
		);
		lines.push("");
		lines.push(
			`Calibrated threshold: **${Number.isFinite(c.threshold) ? c.threshold : "∞ (always abstain)"}**, ` +
				`holdout false-answer rate ${pct(c.holdoutFalseAnswerRate)}, ` +
				`holdout false-abstention rate ${pct(c.holdoutFalseAbstentionRate)}.`,
		);
		lines.push("");
		lines.push(
			c.guaranteeHolds
				? `The holdout stays within α: the calibrated threshold controls the false-answer rate at ${pct(c.alpha)} on this sample.`
				: `The holdout exceeds α (${pct(c.holdoutFalseAnswerRate)} > ${pct(c.alpha)}): with this sample size the guarantee is not met — the split is too small or the score separation too weak. Report it, do not tune the seed.`,
		);
		lines.push("");
	}
	return lines.join("\n");
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

interface Args {
	fixture: string;
	responses: string;
	k: number;
	grid: number[];
	alpha?: number;
	calibrationFraction: number;
	seed: number;
	out: string;
	label: string;
}

const HERE = import.meta.dir;
const DEFAULT_FIXTURE = resolve(HERE, "golden-set", "golden-set.v1.json");

function parseArgs(argv: string[]): Args {
	const get = (name: string): string | undefined => {
		const index = argv.indexOf(name);
		return index >= 0 ? argv[index + 1] : undefined;
	};
	const number = (name: string): number | undefined => {
		const raw = get(name);
		if (raw === undefined) return undefined;
		const value = Number(raw);
		if (!Number.isFinite(value)) throw new Error(`${name} expects a number, got "${raw}"`);
		return value;
	};
	const responses = get("--responses");
	if (responses === undefined) throw new Error("--responses <capture.json> is required");
	const k = number("--k") ?? 10;
	if (!Number.isInteger(k) || k < 1) throw new Error("--k expects a positive integer");
	const gridRaw = get("--grid");
	const grid =
		gridRaw === undefined
			? Array.from({ length: 21 }, (_, i) => Math.round(i * 0.05 * 1000) / 1000)
			: gridRaw.split(",").map((part) => {
					const value = Number(part.trim());
					if (!Number.isFinite(value))
						throw new Error(`--grid expects numbers, got "${part}"`);
					return value;
				});
	if (grid.length === 0) throw new Error("--grid must not be empty");
	const alpha = number("--alpha");
	const calibrationFraction = number("--calibration-fraction") ?? 0.5;
	return {
		fixture: get("--fixture") ?? DEFAULT_FIXTURE,
		responses,
		k,
		grid,
		...(alpha !== undefined ? { alpha } : {}),
		calibrationFraction,
		seed: number("--seed") ?? 42,
		out: get("--out") ?? "reports/abstention-sweep",
		label: get("--label") ?? "sweep",
	};
}

async function main(): Promise<void> {
	const args = parseArgs(Bun.argv.slice(2));
	const set = await loadGoldenSet(args.fixture);
	const captureFile = Bun.file(args.responses);
	if (!(await captureFile.exists())) {
		throw new Error(`Responses file not found: ${args.responses}`);
	}
	const capture = (await captureFile.json()) as Capture;

	const rows = scoreQuestions(set, capture, args.k);
	const docByRef = new Map(set.documents.map((d) => [d.id, d.reference]));
	const cases: EvalCase[] = [];
	for (const question of set.questions) {
		const reference = docByRef.get(question.document);
		if (reference === undefined) continue; // validated by loadGoldenSet
		const expected = expectedRefs(question, reference, docByRef);
		cases.push({
			id: question.id,
			expectedPageRefs: expected.pages,
			expectedFigureRefs: expected.figures,
			hits: toRankedHits(capture[question.id] ?? []),
			...(question.abstain === true ? { abstain: true } : {}),
		});
	}
	const conformal =
		args.alpha !== undefined
			? conformalThreshold(rows, args.alpha, args.calibrationFraction, args.seed)
			: null;
	const report = buildSweepReport(
		args.label,
		set.version,
		args.fixture,
		args.k,
		rows,
		cases,
		args.grid,
		conformal,
	);

	const outJson = resolve(process.cwd(), `${args.out}.${args.label}.json`);
	const outMd = resolve(process.cwd(), `${args.out}.${args.label}.md`);
	await mkdir(dirname(outJson), { recursive: true });
	await Bun.write(outJson, `${JSON.stringify(report, null, 2)}\n`);
	await Bun.write(outMd, renderMarkdown(report));
	console.log(renderMarkdown(report));
	console.log(`Wrote ${outJson} and ${outMd}`);
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
