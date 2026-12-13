// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
	findBreakingEntries,
	findUncoveredBreaking,
	headingCoversVersion,
	markdownHeadings,
} from "./check-breaking-changes.ts";

const CHANGELOG = `# Changelog

## [Unreleased]

### Added

- **Runtime**: a feature.

### Changed

- **Breaking** (Runtime): HS256 tokens are rejected in the production profile.

## [0.37.0] - 2026-12-11

### Changed

- **Breaking**: the receipt hash changed.
- A normal entry that merely mentions *Breaking* without the marker.
`;

describe("findBreakingEntries", () => {
	test("finds **Breaking** bullets with their release section and line", () => {
		const entries = findBreakingEntries(CHANGELOG);
		expect(entries.length).toBe(2);
		expect(entries[0].version).toBe("Unreleased");
		expect(entries[0].text).toContain("HS256");
		expect(entries[1].version).toBe("0.37.0");
		expect(entries[1].line).toBeGreaterThan(0);
	});

	test("ignores prose that is not a marked bullet", () => {
		const entries = findBreakingEntries("# Changelog\n\nBreaking changes are bad.\n");
		expect(entries).toEqual([]);
	});

	test("a bullet before the first release heading is reported, not skipped", () => {
		const entries = findBreakingEntries("- **Breaking**: orphan\n\n## [1.0.0]\n");
		expect(entries.length).toBe(1);
		expect(entries[0].version).toBe("(none)");
	});
});

describe("markdownHeadings", () => {
	test("collects heading texts without hashes", () => {
		expect(markdownHeadings("## Top\n### 0.34 → 0.35\ntext\n#### Sub")).toEqual([
			"Top",
			"0.34 → 0.35",
			"Sub",
		]);
	});
});

describe("headingCoversVersion", () => {
	test("matches the milestone form used by UPGRADE.md", () => {
		expect(headingCoversVersion("0.34 → 0.35", "0.35.0", "0.37.0")).toBe(true);
		expect(headingCoversVersion("0.34 → 0.35", "0.34.2", "0.37.0")).toBe(true);
		expect(headingCoversVersion("0.34 → 0.35", "0.36.0", "0.37.0")).toBe(false);
	});

	test("matches an exact version heading, and only its own version", () => {
		expect(headingCoversVersion("0.37.0", "0.37.0", "0.37.1")).toBe(true);
		// An exact heading does not cover sibling patches — only a milestone
		// heading covers the whole minor line.
		expect(headingCoversVersion("0.37.0", "0.37.1", "0.37.1")).toBe(false);
		expect(headingCoversVersion("0.36 → 0.37", "0.37.1", "0.37.1")).toBe(true);
	});

	test("Unreleased matches an Unreleased heading or the current minor", () => {
		expect(headingCoversVersion("Unreleased", "Unreleased", "0.37.0")).toBe(true);
		expect(headingCoversVersion("0.37 (unreleased notes)", "Unreleased", "0.37.0")).toBe(true);
		expect(headingCoversVersion("0.36 → 0.37", "Unreleased", "0.37.0")).toBe(true);
		expect(headingCoversVersion("0.35 → 0.36", "Unreleased", "0.37.0")).toBe(false);
	});
});

describe("findUncoveredBreaking", () => {
	const upgrade = (headings: string[]): string => headings.map((h) => `### ${h}\ntext`).join("\n");

	test("an entry with a matching milestone heading is covered", () => {
		const entries = findBreakingEntries(CHANGELOG);
		const covered = findUncoveredBreaking(entries, upgrade(["0.36 → 0.37", "0.37 → 0.38"]), "0.37.0");
		expect(covered).toEqual([]);
	});

	test("an entry without any matching heading is reported", () => {
		const entries = findBreakingEntries(CHANGELOG);
		const covered = findUncoveredBreaking(entries, upgrade(["0.30 → 0.31"]), "0.37.0");
		expect(covered.map((e) => e.version)).toEqual(["Unreleased", "0.37.0"]);
	});

	test("partial coverage reports only the uncovered entry", () => {
		const entries = findBreakingEntries(CHANGELOG);
		const covered = findUncoveredBreaking(entries, upgrade(["0.34 → 0.35", "Unreleased"]), "0.37.0");
		expect(covered.map((e) => e.version)).toEqual(["0.37.0"]);
	});
});
