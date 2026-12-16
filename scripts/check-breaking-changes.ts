// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Breaking-change gate (ADR 0062 decision 3).
 *
 * The support-period model in ADR 0062 ships security fixes in the newest
 * release and asks customers to upgrade to get them. That promise only holds
 * while upgrades stay cheap, so every breaking or behaviour-changing entry in
 * `CHANGELOG.md` — marked with `**Breaking**` — must have a matching section
 * in `docs/UPGRADE.md` before it can ship.
 *
 * A "matching section" is a heading in `docs/UPGRADE.md` that names the
 * version: the full `X.Y.Z`, the `X.Y` milestone form the guide uses
 * (`### 0.34 → 0.35`), or, for the `Unreleased` block, the word `Unreleased`
 * or the current `X.Y` line. The other two obligations of ADR 0062 decision 3
 * — an `atf-doctor` check and a release-notes hint — are process rules a
 * reviewer enforces; a script cannot see a doctor check that was never
 * written, so this gate enforces the documentation half, which it can see.
 *
 * Usage: bun run scripts/check-breaking-changes.ts [changelog upgrade]
 * (the positional arguments exist for the tests; CI and the preflight run it
 * against the repository files).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

/** A `**Breaking**` bullet in CHANGELOG.md, with the release section it sits in. */
export interface BreakingEntry {
	/** The release heading, e.g. `0.37.0` or `Unreleased`. */
	version: string;
	/** 1-based line number of the bullet in the changelog. */
	line: number;
	/** The bullet text, trimmed. */
	text: string;
}

/**
 * Every bullet marked `**Breaking**` under a `## [X.Y.Z]` (or `## [Unreleased]`)
 * heading. A bullet before the first release heading is a changelog structure
 * error and reported as version `(none)` so the gate fails rather than skips it.
 */
export function findBreakingEntries(changelog: string): BreakingEntry[] {
	const entries: BreakingEntry[] = [];
	let version = "(none)";
	const lines = changelog.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const heading = /^## \[([^\]]+)\]/.exec(line);
		if (heading) {
			version = heading[1];
			continue;
		}
		if (/^\s*[-*] /.test(line) && line.includes("**Breaking**")) {
			entries.push({ version, line: i + 1, text: line.trim() });
		}
	}
	return entries;
}

/** The heading texts of a Markdown document, in order. */
export function markdownHeadings(markdown: string): string[] {
	return markdown
		.split("\n")
		.filter((line) => /^#{2,6} /.test(line))
		.map((line) => line.replace(/^#+ /, "").trim());
}

/** Whether a UPGRADE.md heading covers the release section `version`. */
export function headingCoversVersion(heading: string, version: string, currentVersion: string): boolean {
	if (/unreleased/i.test(heading) && version.toLowerCase() === "unreleased") return true;
	const tokens: string[] = heading.match(/\d+\.\d+(?:\.\d+)?/g) ?? [];
	if (version.toLowerCase() === "unreleased") {
		const currentMinor = currentVersion.replace(/^v/, "").split(".").slice(0, 2).join(".");
		return tokens.includes(currentMinor);
	}
	const minor = version.split(".").slice(0, 2).join(".");
	return tokens.some((t) => t === version || t === minor);
}

/** The breaking entries with no matching UPGRADE.md heading. */
export function findUncoveredBreaking(
	entries: BreakingEntry[],
	upgrade: string,
	currentVersion: string,
): BreakingEntry[] {
	const headings = markdownHeadings(upgrade);
	return entries.filter(
		(entry) => !headings.some((h) => headingCoversVersion(h, entry.version, currentVersion)),
	);
}

function main(argv: string[]): number {
	const [changelogPath, upgradePath] = argv;
	const changelogFile = changelogPath ?? join(ROOT, "CHANGELOG.md");
	const upgradeFile = upgradePath ?? join(ROOT, "docs/UPGRADE.md");
	const currentVersion = String(
		(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version ?? "0.0.0"),
	);
	const entries = findBreakingEntries(readFileSync(changelogFile, "utf8"));
	const uncovered = findUncoveredBreaking(entries, readFileSync(upgradeFile, "utf8"), currentVersion);
	if (uncovered.length > 0) {
		console.error(
			`check:breaking-changes: ${uncovered.length} **Breaking** CHANGELOG entr` +
				`${uncovered.length === 1 ? "y has" : "ies have"} no matching section in ${upgradeFile}.\n` +
				`ADR 0062: every breaking change needs an upgrade section (plus an\n` +
				`atf-doctor check and a release-notes note, checked at review).\n`,
		);
		for (const entry of uncovered) {
			console.error(`  ${changelogFile}:${entry.line} [${entry.version}] ${entry.text.slice(0, 120)}`);
		}
		return 1;
	}
	console.log(
		`check:breaking-changes passed: ${entries.length} breaking entr` +
			`${entries.length === 1 ? "y" : "ies"}, all covered by ${upgradeFile}.`,
	);
	return 0;
}

if (import.meta.main) {
	process.exit(main(process.argv.slice(2)));
}
