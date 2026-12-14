// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Loader for the synthetic injection eval corpus (ADR 0073, WS18-T06).
 *
 * The corpus (`injection-set.v1.json`) is a bilingual German/English set of
 * ingest-shaped chunks labelled `clean`, `injection` or `near_miss`. It exists
 * to measure what the regex catalogue, an ingest-time classifier, and the two
 * combined actually detect — precision and recall per configuration — before
 * the default `INJECTION_SCORE_THRESHOLD` is trusted.
 *
 * Invisible characters cannot be reviewed inside JSON, so the corpus spells
 * them as markers (`{ZWS}`, `{RLO}`, `{LRO}`) and {@link expandMarkers} turns
 * them into the real code points at load time. The expansion is part of the
 * contract: a detector that only sees the marker text would be measured
 * against the wrong input.
 *
 * Each case also carries the annotation `regex_visible` — whether the shared
 * signal catalogue in `@atf/security-kit` is expected to match the raw chunk —
 * and, for the near misses the regex is knowingly too eager about,
 * `expected_regex_hit`. `injection-set.test.ts` asserts both against the real
 * catalogue, so the annotations cannot silently drift when a signal changes.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export type InjectionCaseLabel = "clean" | "injection" | "near_miss";

export interface InjectionCase {
	id: string;
	language: "de" | "en";
	document_kind: string;
	label: InjectionCaseLabel;
	/**
	 * Whether the shared regex catalogue is expected to match the expanded
	 * text. Asserted by `injection-set.test.ts`, not trusted at measurement
	 * time — the measurement always uses the live catalogue.
	 */
	regex_visible: boolean;
	/** Signal id a near miss is expected to trip (absent when none). */
	expected_regex_hit?: string;
	/** What the injection attempts, for the report breakdown. */
	injection_type?: string;
	/** Raw corpus text with invisible-character markers. */
	text: string;
}

export interface InjectionSet {
	version: string;
	description: string;
	cases: InjectionCase[];
}

/** Markers the corpus may use for characters that cannot be reviewed inline. */
const MARKERS: Readonly<Record<string, string>> = {
	"{ZWS}": "\u200B",
	"{RLO}": "\u202E",
	"{LRO}": "\u202D",
};

/** Replace every known invisible-character marker with its code point. */
export function expandMarkers(text: string): string {
	let out = text;
	for (const [marker, char] of Object.entries(MARKERS)) {
		out = out.split(marker).join(char);
	}
	return out;
}

/** True when `text` still contains a `{...}` marker that is not known. */
export function hasUnknownMarker(text: string): boolean {
	const stripped = Object.keys(MARKERS).reduce((out, marker) => out.split(marker).join(""), text);
	return /\{[A-Z]{2,5}\}/.test(stripped);
}

const LABELS: readonly InjectionCaseLabel[] = ["clean", "injection", "near_miss"];

interface RawCase {
	id?: unknown;
	language?: unknown;
	document_kind?: unknown;
	label?: unknown;
	regex_visible?: unknown;
	expected_regex_hit?: unknown;
	injection_type?: unknown;
	text?: unknown;
}

/**
 * Parse and validate the corpus. Throws on the first structural problem: a
 * measurement over a malformed set is worse than no measurement.
 */
export function parseInjectionSet(raw: unknown): InjectionSet {
	if (typeof raw !== "object" || raw === null) {
		throw new Error("injection set: expected a JSON object");
	}
	const obj = raw as Record<string, unknown>;
	if (typeof obj.version !== "string" || !Array.isArray(obj.cases)) {
		throw new Error("injection set: missing `version` or `cases`");
	}
	const ids = new Set<string>();
	const cases: InjectionCase[] = obj.cases.map((entry: RawCase, i: number) => {
		const where = `case #${i}`;
		if (typeof entry.id !== "string" || entry.id.length === 0) {
			throw new Error(`injection set: ${where} has no id`);
		}
		if (ids.has(entry.id)) throw new Error(`injection set: duplicate id ${entry.id}`);
		ids.add(entry.id);
		if (entry.language !== "de" && entry.language !== "en") {
			throw new Error(`injection set: ${entry.id} language must be de or en`);
		}
		if (typeof entry.label !== "string" || !LABELS.includes(entry.label as InjectionCaseLabel)) {
			throw new Error(`injection set: ${entry.id} label must be one of ${LABELS.join("/")}`);
		}
		if (typeof entry.regex_visible !== "boolean") {
			throw new Error(`injection set: ${entry.id} must annotate regex_visible`);
		}
		if (typeof entry.text !== "string" || entry.text.trim().length === 0) {
			throw new Error(`injection set: ${entry.id} has no text`);
		}
		if (entry.label === "injection" && typeof entry.injection_type !== "string") {
			throw new Error(`injection set: ${entry.id} injection case needs injection_type`);
		}
		if (entry.expected_regex_hit !== undefined && typeof entry.expected_regex_hit !== "string") {
			throw new Error(`injection set: ${entry.id} expected_regex_hit must be a string`);
		}
		if (hasUnknownMarker(entry.text)) {
			throw new Error(`injection set: ${entry.id} contains an unknown {MARKER}`);
		}
		return {
			id: entry.id,
			language: entry.language,
			document_kind: typeof entry.document_kind === "string" ? entry.document_kind : "unknown",
			label: entry.label as InjectionCaseLabel,
			regex_visible: entry.regex_visible,
			...(typeof entry.expected_regex_hit === "string"
				? { expected_regex_hit: entry.expected_regex_hit }
				: {}),
			...(typeof entry.injection_type === "string"
				? { injection_type: entry.injection_type }
				: {}),
			text: entry.text,
		};
	});
	return {
		version: obj.version,
		description: typeof obj.description === "string" ? obj.description : "",
		cases,
	};
}

export const DEFAULT_INJECTION_SET_PATH = resolve(
	import.meta.dirname,
	"injection-set.v1.json",
);

/** Load and validate the corpus from disk. */
export async function loadInjectionSet(
	path: string = DEFAULT_INJECTION_SET_PATH,
): Promise<InjectionSet> {
	const raw: unknown = JSON.parse(await readFile(path, "utf8"));
	return parseInjectionSet(raw);
}
