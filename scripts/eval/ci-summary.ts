// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Markdown table of every `retrieval.*.json` report in a directory, for
 * `$GITHUB_STEP_SUMMARY`. Used by the CI retrieval eval and the release-tag
 * rerank ablation; prints nothing when no report was written.
 *
 * Usage: bun run scripts/eval/ci-summary.ts [reports/eval] >> "$GITHUB_STEP_SUMMARY"
 */

import { readdirSync, readFileSync } from "node:fs";

interface ReportShape {
	label?: string;
	parameters?: { cutoffs?: number[] };
	metrics?: {
		page?: Record<string, { recallAtK?: number; ndcgAtK?: number }>;
		mrr?: Record<string, number>;
	};
	latency?: { p50_ms?: number; p95_ms?: number };
}

const DASH = "–";
const fmt = (value: unknown, digits: number): string =>
	typeof value === "number" ? value.toFixed(digits) : DASH;

/** One table row per report, in file-name order. PURE. */
export function summaryRows(
	reports: ReadonlyArray<{ name: string; report: ReportShape }>,
): string[] {
	return reports.map(({ name, report }) => {
		const cutoffs = report.parameters?.cutoffs ?? [];
		const k = String(cutoffs[cutoffs.length - 1] ?? "");
		const page = report.metrics?.page?.[k];
		const mrr = report.metrics?.mrr?.[k];
		return (
			`| ${report.label ?? name} | ${fmt(page?.recallAtK, 4)} | ${fmt(mrr, 4)} | ` +
			`${fmt(page?.ndcgAtK, 4)} | ${fmt(report.latency?.p50_ms, 1)} | ${fmt(report.latency?.p95_ms, 1)} |`
		);
	});
}

if (import.meta.main) {
	const dir = Bun.argv[2] ?? "reports/eval";
	let names: string[] = [];
	try {
		names = readdirSync(dir, { withFileTypes: true })
			.filter(
				(e) =>
					e.isFile() &&
					e.name.startsWith("retrieval.") &&
					e.name.endsWith(".json"),
			)
			.map((e) => e.name)
			.sort();
	} catch {
		// no reports written — nothing to summarise
	}
	const reports: Array<{ name: string; report: ReportShape }> = [];
	for (const name of names) {
		try {
			reports.push({
				name,
				report: JSON.parse(readFileSync(`${dir}/${name}`, "utf8")),
			});
		} catch {
			// unreadable report: skip it rather than fail the summary
		}
	}
	const rows = summaryRows(reports);
	if (rows.length > 0) {
		console.log("## Eval runs\n");
		console.log("| Label | page_recall | mrr | nDCG | p50 (ms) | p95 (ms) |");
		console.log("| --- | --- | --- | --- | --- | --- |");
		for (const row of rows) console.log(row);
	}
}
