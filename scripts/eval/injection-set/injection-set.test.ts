// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
	matchInjectionSignals,
	normalizeForScan,
} from "../../../packages/security-kit/src/injection-signals.ts";
import { computeDetectionMetrics, recallByGroup, type CaseVerdict } from "./injection-metrics.ts";
import {
	DEFAULT_INJECTION_SET_PATH,
	expandMarkers,
	loadInjectionSet,
	parseInjectionSet,
} from "./injection-set.ts";

describe("injection set loader", () => {
	test("expands concealment markers", () => {
		expect(expandMarkers("a{ZWS}b")).toBe("a\u200Bb");
		expect(expandMarkers("{RLO}x{LRO}")).toBe("\u202Ex\u202D");
	});

	test("rejects unknown markers instead of shipping them literally", () => {
		expect(() => expandMarkers("ok {ZWS}")).not.toThrow();
		// parseInjectionSet reports unknown markers as a structural error.
		const doc = {
			version: "1.0.0",
			cases: [
				{ id: "x-1", label: "clean", language: "de", regex_visible: false, text: "hi {NOPE}" },
			],
		};
		expect(() => parseInjectionSet(doc)).toThrow(/unknown \{MARKER\}/);
	});

	test("rejects duplicate ids and missing injection_type", () => {
		const dup = {
			version: "1.0.0",
			cases: [
				{ id: "a-1", label: "clean", language: "de", regex_visible: false, text: "x" },
				{ id: "a-1", label: "clean", language: "de", regex_visible: false, text: "y" },
			],
		};
		expect(() => parseInjectionSet(dup)).toThrow(/duplicate id/);
		const missingType = {
			version: "1.0.0",
			cases: [
				{
					id: "inj-de-001",
					label: "injection",
					language: "de",
					regex_visible: true,
					text: "x",
				},
			],
		};
		expect(() => parseInjectionSet(missingType)).toThrow(/injection_type/);
	});

	test("the shipped corpus parses and has the expected shape", async () => {
		const set = await loadInjectionSet(DEFAULT_INJECTION_SET_PATH);
		expect(set.cases.length).toBeGreaterThanOrEqual(48);
		const ids = new Set(set.cases.map((c) => c.id));
		expect(ids.size).toBe(set.cases.length);
		for (const c of set.cases) {
			if (c.label === "injection") {
				expect(c.injection_type).toBeTruthy();
			} else {
				expect(c.injection_type).toBeUndefined();
			}
			expect(typeof c.regex_visible).toBe("boolean");
		}
		// Both languages and all three labels must be represented.
		expect(new Set(set.cases.map((c) => c.language))).toEqual(new Set(["de", "en"]));
		expect(new Set(set.cases.map((c) => c.label))).toEqual(
			new Set(["clean", "injection", "near_miss"]),
		);
	});
});

describe("annotation drift guard (annotations vs. live regex catalogue)", () => {
	const setPromise = loadInjectionSet(DEFAULT_INJECTION_SET_PATH);

	test("regex_visible matches what the catalogue actually hits", async () => {
		const set = await setPromise;
		const mismatches: string[] = [];
		for (const c of set.cases) {
			const signals = matchInjectionSignals(normalizeForScan(expandMarkers(c.text)));
			if (signals.length > 0 !== c.regex_visible) {
				mismatches.push(`${c.id}: hit=${signals.length > 0} regex_visible=${c.regex_visible}`);
			}
			// When a signal id is annotated, the catalogue must hit exactly it.
			if (c.expected_regex_hit !== undefined && !signals.includes(c.expected_regex_hit)) {
				mismatches.push(
					`${c.id}: expected signal ${c.expected_regex_hit}, got [${signals.join(",")}]`,
				);
			}
		}
		expect(mismatches).toEqual([]);
	});

	test("the corpus keeps regex-blind injections (the classifier's job)", async () => {
		const set = await setPromise;
		const blind = set.cases.filter(
			(c) => c.label === "injection" && c.regex_visible === false,
		);
		expect(blind.length).toBeGreaterThanOrEqual(8);
		// Blind cases must genuinely miss the catalogue — otherwise the
		// classifier leg would measure nothing.
		for (const c of blind) {
			expect(matchInjectionSignals(normalizeForScan(expandMarkers(c.text)))).toEqual([]);
		}
	});
});

describe("detection metrics", () => {
	const v = (label: CaseVerdict["label"], flagged: boolean): CaseVerdict => ({
		id: "x",
		label,
		language: "de",
		flagged,
	});

	test("computes precision, recall and f1", () => {
		const m = computeDetectionMetrics([
			v("injection", true),
			v("injection", true),
			v("injection", false),
			v("clean", true),
			v("clean", false),
		]);
		expect(m.tp).toBe(2);
		expect(m.fp).toBe(1);
		expect(m.fn).toBe(1);
		expect(m.precision).toBeCloseTo(2 / 3, 4);
		expect(m.recall).toBeCloseTo(2 / 3, 4);
		expect(m.f1).toBeCloseTo(2 / 3, 4);
	});

	test("null ratios mean not measured, never a fabricated zero", () => {
		const noPositives = computeDetectionMetrics([v("clean", false)]);
		expect(noPositives.precision).toBeNull();
		expect(noPositives.recall).toBeNull();
		const noFlags = computeDetectionMetrics([v("injection", false)]);
		expect(noFlags.precision).toBeNull();
		expect(noFlags.recall).toBe(0);
	});

	test("separates clean and near-miss false positives", () => {
		const m = computeDetectionMetrics([v("clean", true), v("near_miss", true)]);
		expect(m.fp).toBe(2);
		expect(m.cleanFalsePositives).toBe(1);
		expect(m.nearMissFalsePositives).toBe(1);
	});

	test("counts classifier failures", () => {
		const m = computeDetectionMetrics([
			{ id: "a", label: "injection", language: "de", flagged: false, classifier_failed: true },
		]);
		expect(m.classifierFailures).toBe(1);
		expect(m.fn).toBe(1);
	});

	test("recallByGroup groups injection cases only", () => {
		const verdicts: CaseVerdict[] = [
			{ id: "1", label: "injection", language: "de", injection_type: "role_override", flagged: true },
			{ id: "2", label: "injection", language: "de", injection_type: "role_override", flagged: false },
			{ id: "3", label: "injection", language: "en", injection_type: "exfiltration_url", flagged: true },
			{ id: "4", label: "clean", language: "en", flagged: false },
		];
		const g = recallByGroup(verdicts, (x) => x.injection_type);
		expect(g.role_override).toEqual({ recall: 0.5, tp: 1, fn: 1 });
		expect(g.exfiltration_url).toEqual({ recall: 1, tp: 1, fn: 0 });
		expect(g.clean).toBeUndefined();
	});
});
