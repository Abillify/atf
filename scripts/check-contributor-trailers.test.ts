// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CommitInfo,
	commitsWithoutTrailer,
	hasValidTrailer,
	isDependencyFile,
} from "./check-contributor-trailers.ts";

const TRAILER = "ATF-Contributor-Assignment-Accepted: 1.0, Jane Doe <jane@example.com>";
const BOT = "dependabot[bot]";
const bump: CommitInfo = {
	sha: "bump",
	authorEmail: "49699333+dependabot[bot]@users.noreply.github.com",
	committerEmail: "noreply@github.com",
	trailers: "Signed-off-by: dependabot[bot] <support@github.com>",
	files: ["apps/gate/package.json", "bun.lock"],
};

describe("contributor assignment trailers", () => {
	test("accepts exactly one valid trailer", () => {
		expect(hasValidTrailer(TRAILER)).toBe(true);
		expect(hasValidTrailer(`${TRAILER}\n${TRAILER}`)).toBe(false);
		expect(hasValidTrailer(TRAILER.replace("1.0", "2.0"))).toBe(false);
		expect(hasValidTrailer("")).toBe(false);
	});

	test("a Dependabot version bump needs none", () => {
		expect(commitsWithoutTrailer([bump], BOT)).toEqual([]);
	});

	test("the exception does not cover anything else", () => {
		const cases: Array<[CommitInfo, string]> = [
			[bump, "someone"],
			[{ ...bump, authorEmail: "jane@example.com" }, BOT],
			[{ ...bump, committerEmail: "jane@example.com" }, BOT],
			[{ ...bump, files: [...bump.files, "apps/gate/src/index.ts"] }, BOT],
			[{ ...bump, files: [] }, BOT],
		];
		for (const [commit, author] of cases) {
			expect(commitsWithoutTrailer([commit], author)).toEqual(["bump"]);
		}
	});

	test("knows the files Dependabot updates", () => {
		for (const file of [
			"bun.lock",
			"apps/outpost-desktop/src-tauri/Cargo.lock",
			"deploy/examples/Dockerfile.sandbox",
			".github/workflows/ci.yml",
		]) {
			expect(isDependencyFile(file)).toBe(true);
		}
		for (const file of ["scripts/x.ts", ".github/dependabot.yml", "docs/package.json.md"]) {
			expect(isDependencyFile(file)).toBe(false);
		}
	});
});

describe("against a real repository", () => {
	let dir = "";
	const env = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_AUTHOR_NAME: "t",
		GIT_COMMITTER_NAME: "t",
	};
	const git = (args: string[], email: string, committer = email): string =>
		execFileSync("git", args, {
			cwd: dir,
			encoding: "utf8",
			env: { ...env, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: committer },
		}).trim();
	const run = (base: string, author: string) =>
		spawnSync(
			"bun",
			["run", join(import.meta.dir, "check-contributor-trailers.ts")],
			{
				cwd: dir,
				encoding: "utf8",
				env: { ...env, BASE_SHA: base, HEAD_SHA: "HEAD", PR_AUTHOR: author },
			},
		).status;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "atf-trailers-"));
		git(["init", "-q"], "a@example.com");
		git(["commit", "-q", "--allow-empty", "-m", "base"], "a@example.com");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("bump passes for the bot, a person's commit on top does not", () => {
		const base = git(["rev-parse", "HEAD"], "a@example.com");
		writeFileSync(join(dir, "package.json"), "{}");
		git(["add", "."], "a@example.com");
		git(["commit", "-q", "-m", "bump"], bump.authorEmail, bump.committerEmail);
		expect(run(base, BOT)).toBe(0);
		expect(run(base, "someone")).toBe(1);

		git(["commit", "-q", "--allow-empty", "-m", "fix"], "jane@example.com");
		expect(run(base, BOT)).toBe(1);
		git(["commit", "-q", "--amend", "--allow-empty", "-m", `fix\n\n${TRAILER}`], "jane@example.com");
		expect(run(base, BOT)).toBe(0);
	}, 30_000);
});
