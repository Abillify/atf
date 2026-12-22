// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Contributor-assignment trailer gate (CONTRIBUTING.md, "Commits").
 *
 * Every commit a pull request introduces must carry exactly one valid
 * `ATF-Contributor-Assignment-Accepted` trailer.
 *
 * One exception: Dependabot's own version bumps. A bot cannot accept the
 * Agreement, and a changed version number or digest carries no authorship to
 * assign. Without the exception every update PR, security fixes included, is
 * red before any other check has run. All of these must hold for a commit:
 *
 *   - GitHub reports `dependabot[bot]` as the author of the PULL REQUEST
 *     (event payload, which a commit cannot forge);
 *   - the commit names Dependabot as author and GitHub as committer;
 *   - it touches nothing but dependency manifests, lockfiles, Dockerfiles and
 *     workflow files.
 *
 * Anything a person adds to such a branch still needs the trailer.
 *
 * Usage (no dependencies, runs before `bun install`):
 *   BASE_SHA=… HEAD_SHA=… PR_AUTHOR=… bun run scripts/check-contributor-trailers.ts
 */

import { execFileSync } from "node:child_process";
import { basename } from "node:path";

const TRAILER = "ATF-Contributor-Assignment-Accepted";
const VALID_TRAILER = new RegExp(
	`^${TRAILER}: 1\\.0, [^ <>][^<>]* <[^ <>@]+@[^ <>@]+>$`,
);
const DEPENDABOT_LOGIN = "dependabot[bot]";
const DEPENDABOT_EMAIL = "49699333+dependabot[bot]@users.noreply.github.com";
const GITHUB_COMMITTER_EMAIL = "noreply@github.com";

export interface CommitInfo {
	sha: string;
	authorEmail: string;
	committerEmail: string;
	/** Output of `git interpret-trailers --parse`. */
	trailers: string;
	files: readonly string[];
}

export function hasValidTrailer(trailers: string): boolean {
	const lines = trailers
		.split("\n")
		.filter((line) => line.startsWith(`${TRAILER}:`));
	return lines.length === 1 && VALID_TRAILER.test(lines[0] ?? "");
}

export function isDependencyFile(path: string): boolean {
	return (
		/^(package\.json|bun\.lock|Cargo\.toml|Cargo\.lock|Dockerfile(\..+)?)$/.test(
			basename(path),
		) || /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)
	);
}

export function isDependabotBump(
	commit: CommitInfo,
	pullRequestAuthor: string,
): boolean {
	return (
		pullRequestAuthor === DEPENDABOT_LOGIN &&
		commit.authorEmail === DEPENDABOT_EMAIL &&
		commit.committerEmail === GITHUB_COMMITTER_EMAIL &&
		commit.files.length > 0 &&
		commit.files.every(isDependencyFile)
	);
}

/** The commits that need a trailer and lack a valid one. */
export function commitsWithoutTrailer(
	commits: readonly CommitInfo[],
	pullRequestAuthor: string,
): string[] {
	return commits
		.filter(
			(c) =>
				!hasValidTrailer(c.trailers) && !isDependabotBump(c, pullRequestAuthor),
		)
		.map((c) => c.sha);
}

function git(args: string[], input?: string): string {
	return execFileSync("git", args, {
		encoding: "utf8",
		...(input !== undefined ? { input } : {}),
	});
}

export function readCommits(base: string, head: string): CommitInfo[] {
	const shas = git(["rev-list", `${base}..${head}`]).split("\n").filter(Boolean);
	return shas.map((sha) => {
		const [authorEmail = "", committerEmail = ""] = git([
			"show",
			"-s",
			"--format=%ae%n%ce",
			sha,
		]).split("\n");
		return {
			sha,
			authorEmail,
			committerEmail,
			trailers: git(
				["interpret-trailers", "--parse"],
				git(["show", "-s", "--format=%B", sha]),
			),
			// `-m`: a merge commit lists its files too instead of none.
			files: git([
				"diff-tree",
				"-m",
				"--no-commit-id",
				"--name-only",
				"--no-renames",
				"-r",
				"-z",
				sha,
			])
				.split("\0")
				.filter(Boolean),
		};
	});
}

if (import.meta.main) {
	const base = process.env["BASE_SHA"] ?? "";
	const head = process.env["HEAD_SHA"] ?? "";
	if (base === "" || head === "") {
		console.error("BASE_SHA and HEAD_SHA are required.");
		process.exit(2);
	}
	const commits = readCommits(base, head);
	if (commits.length === 0) {
		console.error(`No commits between ${base} and ${head}.`);
		process.exit(1);
	}
	const missing = commitsWithoutTrailer(commits, process.env["PR_AUTHOR"] ?? "");
	for (const sha of missing) {
		console.error(
			`Missing or invalid contributor assignment trailer on commit ${sha}.`,
		);
	}
	if (missing.length > 0) {
		console.error(
			`Expected exactly: ${TRAILER}: 1.0, Full Name <name@example.com>\n` +
				"The trailer records a separately executed Agreement 1.0; it does not execute the Agreement.",
		);
		process.exit(1);
	}
	console.log(`Contributor assignment: ${commits.length} commit(s) checked.`);
}
