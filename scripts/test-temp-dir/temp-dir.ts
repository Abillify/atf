// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const PREFIX = "atf-test-";

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process exists but belongs to another user.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Remove the directories of test runs that were killed before their cleanup. */
function removeStaleRuns(base: string): void {
	for (const name of readdirSync(base)) {
		const pid = new RegExp(`^${PREFIX}(\\d+)-[A-Za-z0-9]{6}$`).exec(name)?.[1];
		if (pid === undefined || isRunning(Number(pid))) continue;
		try {
			rmSync(path.join(base, name), { recursive: true, force: true });
		} catch {
			// Another user's directory or a concurrent cleanup; not this run's concern.
		}
	}
}

/**
 * Give this test run its own temporary directory: `os.tmpdir()` and child
 * processes follow `TMPDIR`, so whatever the tests create there goes away with
 * the returned cleanup, also when a test fails or forgets to remove it.
 */
export function useTestTempDir(): () => void {
	const base = tmpdir();
	mkdirSync(base, { recursive: true });
	removeStaleRuns(base);
	const dir = mkdtempSync(path.join(base, `${PREFIX}${process.pid}-`));
	const previous = process.env.TMPDIR;
	process.env.TMPDIR = dir;
	return () => {
		if (previous === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = previous;
		rmSync(dir, { recursive: true, force: true });
	};
}
