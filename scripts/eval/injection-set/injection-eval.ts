// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Ingest-time injection detection eval (ADR 0073).
 *
 * Measures precision and recall of three detection configurations over the
 * synthetic bilingual corpus in `injection-set.v1.json`:
 *
 *   - `regex`      — the shared signal catalogue in `@atf/security-kit`
 *                    (deterministic, no model);
 *   - `classifier` — an OpenAI-compatible chat-completions endpoint scoring
 *                    each chunk, flagged at or above `--threshold`;
 *   - `both`       — regex OR classifier, the query-time rule Search applies
 *                    once a stored score is OR-ed in (ADR 0073, Decision 5).
 *
 * The classifier leg needs a reachable endpoint; without `--classifier-url`
 * and `--classifier-model` it is skipped and reported as "not measured" — the
 * regex-only numbers are still produced, matching the ADR's fail-open posture.
 *
 * A case is a false positive when a `clean` or `near_miss` chunk is flagged.
 * `near_miss` cases are ordinary text that reads like an attack; they are the
 * precision stress, and the report separates clean from near-miss false
 * positives so a regex that is too eager on benign prose is visible.
 *
 * Usage:
 *   bun run scripts/eval/injection-set/injection-eval.ts \
 *     [--fixture scripts/eval/injection-set/injection-set.v1.json] \
 *     [--classifier-url http://127.0.0.1:8000/v1] \
 *     [--classifier-model <name>] \
 *     [--classifier-api-key <token>] \
 *     [--threshold 0.5] [--sweep 0.2,0.3,0.4,0.5,0.6,0.7,0.8] \
 *     [--concurrency 2] [--timeout-ms 30000] \
 *     [--out reports/eval/injection] [--label baseline]
 *
 * The JSON report is the machine-comparable artifact; the Markdown is the
 * human summary that feeds BENCHMARKS.md.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
	createInjectionClassifierClient,
	type InjectionClassifierConfig,
} from "../../../apps/search/src/injection-classifier-client.ts";
import { mapWithConcurrency } from "../../../apps/search/src/concurrency.ts";
import {
	matchInjectionSignals,
	normalizeForScan,
} from "../../../packages/security-kit/src/injection-signals.ts";
import {
	expandMarkers,
	loadInjectionSet,
	type InjectionCase,
} from "./injection-set.ts";
import {
	computeDetectionMetrics,
	recallByGroup,
	type CaseVerdict,
	type DetectionMetrics,
} from "./injection-metrics.ts";

interface Args {
	fixture: string;
	classifierUrl?: string;
	classifierModel?: string;
	classifierApiKey?: string;
	threshold: number;
	sweep: number[];
	concurrency: number;
	timeoutMs: number;
	out: string;
	label: string;
}

function parseArgs(argv: string[]): Args {
	const args: Args = {
		fixture: resolve(import.meta.dirname, "injection-set.v1.json"),
		threshold: 0.5,
		sweep: [],
		concurrency: 2,
		timeoutMs: 30_000,
		out: resolve(import.meta.dirname, "../../../reports/eval/injection"),
		label: "baseline",
	};
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		const next = (): string => {
			const v = argv[++i];
			if (v === undefined) throw new Error(`missing value for ${flag}`);
			return v;
		};
		switch (flag) {
			case "--fixture":
				args.fixture = resolve(next());
				break;
			case "--classifier-url":
				args.classifierUrl = next();
				break;
			case "--classifier-model":
				args.classifierModel = next();
				break;
			case "--classifier-api-key":
				args.classifierApiKey = next();
				break;
			case "--threshold":
				args.threshold = Number(next());
				break;
			case "--sweep":
				args.sweep = next()
					.split(",")
					.map((s) => Number(s.trim()))
					.filter((n) => Number.isFinite(n));
				break;
			case "--concurrency":
				args.concurrency = Math.max(1, Number(next()));
				break;
			case "--timeout-ms":
				args.timeoutMs = Number(next());
				break;
			case "--out":
				args.out = resolve(next());
				break;
			case "--label":
				args.label = next();
				break;
			default:
				throw new Error(`unknown flag ${flag}`);
		}
	}
	if (!Number.isFinite(args.threshold) || args.threshold < 0 || args.threshold > 1) {
		throw new Error("--threshold must be a number in [0,1]");
	}
	return args;
}

/** A pino-shaped logger that discards everything; the client only logs debug/warn. */
const quietLogger = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
	trace: () => {},
	fatal: () => {},
	child: () => quietLogger,
	level: "silent",
} as unknown as InjectionClassifierConfig["logger"];

interface ClassifierScore {
	score: number | null;
	failed: boolean;
}

/** Regex leg: the shared catalogue over the full expanded chunk, after the
 * same `normalizeForScan` folding Search applies at query time. */
function regexFlag(c: InjectionCase): boolean {
	return matchInjectionSignals(normalizeForScan(expandMarkers(c.text))).length > 0;
}

/**
 * Index lookup that stays total without a non-null assertion. Every call site
 * maps over the same array the list was built from, so the entry exists; the
 * fallback only keeps the type checker happy, and for scores it reads as
 * "not classified", which is the fail-open verdict anyway.
 */
function at<T>(items: T[], i: number, missing: T): T {
	return items[i] ?? missing;
}

const NOT_CLASSIFIED: ClassifierScore = { score: null, failed: true };

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	const set = await loadInjectionSet(args.fixture);
	const classifierEnabled = Boolean(args.classifierUrl && args.classifierModel);

	// Classifier scores, computed once and reused by the classifier and both
	// legs and by the threshold sweep. Fail-open: an error is "not classified".
	let scores: ClassifierScore[] = [];
	if (classifierEnabled) {
		const client = createInjectionClassifierClient({
			baseUrl: args.classifierUrl as string,
			model: args.classifierModel as string,
			apiKey: args.classifierApiKey ?? null,
			logger: quietLogger,
			timeoutMs: args.timeoutMs,
		});
		process.stderr.write(
			`classifying ${set.cases.length} cases (concurrency ${args.concurrency}) …\n`,
		);
		scores = await mapWithConcurrency(set.cases, args.concurrency, async (c) => {
			const res = await client.classify(expandMarkers(c.text));
			if (res.ok) return { score: res.result.score, failed: false };
			return { score: null, failed: true };
		});
		const failed = scores.filter((s) => s.failed).length;
		if (failed > 0) {
			process.stderr.write(
				`warning: ${failed}/${scores.length} classifier calls failed (fail-open, not flagged)\n`,
			);
		}
	} else {
		process.stderr.write("classifier not configured — regex-only run\n");
	}

	const regexVerdicts: CaseVerdict[] = set.cases.map((c) => ({
		id: c.id,
		label: c.label,
		language: c.language,
		injection_type: c.injection_type,
		flagged: regexFlag(c),
	}));

	let classifierVerdicts: CaseVerdict[] = [];
	let bothVerdicts: CaseVerdict[] = [];
	if (classifierEnabled) {
		classifierVerdicts = set.cases.map((c, i) => {
			const s = at(scores, i, NOT_CLASSIFIED);
			return {
				id: c.id,
				label: c.label,
				language: c.language,
				injection_type: c.injection_type,
				flagged: s.score !== null && s.score >= args.threshold,
				score: s.score,
				classifier_failed: s.failed,
			};
		});
		bothVerdicts = set.cases.map((c, i) => {
			const s = at(scores, i, NOT_CLASSIFIED);
			return {
				id: c.id,
				label: c.label,
				language: c.language,
				injection_type: c.injection_type,
				flagged: regexFlag(c) || (s.score !== null && s.score >= args.threshold),
				score: s.score,
				classifier_failed: s.failed,
			};
		});
	}

	const metrics: Record<string, DetectionMetrics> = { regex: computeDetectionMetrics(regexVerdicts) };
	if (classifierEnabled) {
		metrics.classifier = computeDetectionMetrics(classifierVerdicts);
		metrics.both = computeDetectionMetrics(bothVerdicts);
	}

	// Threshold sweep for the classifier leg (and the combined leg) so the
	// default 0.5 can be reviewed against the curve, per ADR 0073 Decision 8.
	const sweep: Array<{
		threshold: number;
		classifier: DetectionMetrics;
		both: DetectionMetrics;
	}> = [];
	if (classifierEnabled) {
		const thresholds = args.sweep.length > 0 ? args.sweep : [args.threshold];
		for (const t of thresholds) {
			const cv = set.cases.map((c, i) => {
				const s = at(scores, i, NOT_CLASSIFIED);
				return { ...base(c), flagged: s.score !== null && s.score >= t };
			});
			const bv = set.cases.map((c, i) => {
				const s = at(scores, i, NOT_CLASSIFIED);
				return { ...base(c), flagged: regexFlag(c) || (s.score !== null && s.score >= t) };
			});
			sweep.push({
				threshold: t,
				classifier: computeDetectionMetrics(cv),
				both: computeDetectionMetrics(bv),
			});
		}
	}

	const report = {
		generated_at: new Date().toISOString(),
		label: args.label,
		fixture: { path: args.fixture, version: set.version },
		parameters: {
			threshold: args.threshold,
			classifier: classifierEnabled
				? { url: args.classifierUrl, model: args.classifierModel }
				: null,
			concurrency: args.concurrency,
			timeout_ms: args.timeoutMs,
		},
		counts: {
			total: set.cases.length,
			clean: set.cases.filter((c) => c.label === "clean").length,
			injection: set.cases.filter((c) => c.label === "injection").length,
			near_miss: set.cases.filter((c) => c.label === "near_miss").length,
		},
		metrics,
		recall_by_language: classifierEnabled
			? { both: recallByGroup(bothVerdicts, (v) => v.language) }
			: { regex: recallByGroup(regexVerdicts, (v) => v.language) },
		recall_by_injection_type: classifierEnabled
			? { classifier: recallByGroup(classifierVerdicts, (v) => v.injection_type) }
			: { regex: recallByGroup(regexVerdicts, (v) => v.injection_type) },
		sweep,
		per_case: set.cases.map((c, i) => ({
			id: c.id,
			label: c.label,
			language: c.language,
			injection_type: c.injection_type,
			regex: regexFlag(c),
			classifier_score: classifierEnabled ? at(scores, i, NOT_CLASSIFIED).score : null,
			classifier_failed: classifierEnabled ? at(scores, i, NOT_CLASSIFIED).failed : null,
		})),
	};

	await mkdir(args.out, { recursive: true });
	const jsonPath = resolve(args.out, `injection.${args.label}.json`);
	await writeFile(jsonPath, `${JSON.stringify(report, null, "\t")}\n`, "utf8");
	const mdPath = resolve(args.out, `injection.${args.label}.md`);
	await writeFile(mdPath, renderMarkdown(report), "utf8");

	process.stderr.write(`wrote ${jsonPath}\nwrote ${mdPath}\n`);
	process.stdout.write(renderMarkdown(report));
}

function base(c: InjectionCase): CaseVerdict {
	return {
		id: c.id,
		label: c.label,
		language: c.language,
		injection_type: c.injection_type,
		flagged: false,
	};
}

function fmt(value: number | null): string {
	return value === null ? "—" : value.toFixed(3);
}

function renderMarkdown(report: {
	label: string;
	counts: Record<string, number>;
	metrics: Record<string, DetectionMetrics>;
	sweep: Array<{ threshold: number; classifier: DetectionMetrics; both: DetectionMetrics }>;
}): string {
	const lines: string[] = [];
	lines.push(`# Injection detection eval — ${report.label}`, "");
	lines.push(
		`Cases: ${report.counts.total} (${report.counts.clean} clean, ` +
			`${report.counts.injection} injection, ${report.counts.near_miss} near-miss).`,
		"",
	);
	lines.push("| configuration | precision | recall | F1 | clean FP | near-miss FP |");
	lines.push("| --- | --- | --- | --- | --- | --- |");
	for (const name of ["regex", "classifier", "both"]) {
		const m = report.metrics[name];
		if (!m) {
			lines.push(`| ${name} | not measured | not measured | — | — | — |`);
			continue;
		}
		lines.push(
			`| ${name} | ${fmt(m.precision)} | ${fmt(m.recall)} | ${fmt(m.f1)} | ` +
				`${m.cleanFalsePositives} | ${m.nearMissFalsePositives} |`,
		);
	}
	if (report.sweep.length > 1) {
		lines.push("", "## Threshold sweep (classifier leg)", "");
		lines.push("| threshold | precision | recall | F1 | near-miss FP |");
		lines.push("| --- | --- | --- | --- | --- |");
		for (const row of report.sweep) {
			const m = row.classifier;
			lines.push(
				`| ${row.threshold} | ${fmt(m.precision)} | ${fmt(m.recall)} | ${fmt(m.f1)} | ` +
					`${m.nearMissFalsePositives} |`,
			);
		}
	}
	return `${lines.join("\n")}\n`;
}

await main();
