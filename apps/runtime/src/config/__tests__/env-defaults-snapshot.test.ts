// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Default-snapshot gate for the Runtime configuration (T0.2).
 *
 * PURPOSE: detect ANY unintended change of an effective configuration default.
 * The effective config is loaded for three fixed environment inputs and
 * compared against the checked-in snapshot
 * `__tests__/fixtures/env-defaults.snapshot.json`.
 *
 * SNAPSHOT RULE (binding):
 * - New keys MAY be added when a feature adds a variable: regenerate with
 *   `UPDATE_ENV_SNAPSHOT=1 bun test env-defaults-snapshot`.
 * - Existing keys must NEVER change value, and must never disappear. The test
 *   enforces this itself: it fails when a snapshot key is missing from the
 *   loaded config or has a different value — and `UPDATE_ENV_SNAPSHOT=1`
 *   REFUSES to rewrite changed values, so an update can only ever ADD keys.
 *
 * The deployment environments (production Runtime) must keep resolving to the
 * snapshotted defaults; see docs/STABILITY.md and the SOTA plan rule R1.1.
 *
 * INTENTIONAL 0.38 CHANGES (ADR 0063): `memoryCaptureOnTaint` moved from
 * `allow` to `skip` in every case, and the two production cases moved
 * `taintMode` to `on-untrusted-source` and `taintAgentHarness` to `on` — the
 * sanctioned exceptions to the freeze rule above, made by editing the fixture
 * directly because update mode refuses changed values. Any further value
 * change to an existing key still requires an ADR-backed default change,
 * never a silent fixture edit.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../index.js";

const SNAPSHOT_PATH = join(
	import.meta.dir,
	"fixtures",
	"env-defaults.snapshot.json",
);
const UPDATE = process.env.UPDATE_ENV_SNAPSHOT === "1";

/** Independent flows dir so the repo's own mcp.yaml never leaks in. */
const TEST_FLOWS_DIR = mkdtempSync(join(tmpdir(), "atf-envsnap-flows-"));

let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
	savedEnv = { ...process.env };
});

afterEach(() => {
	for (const key of Object.keys(process.env)) {
		if (!(key in savedEnv)) delete process.env[key];
	}
	Object.assign(process.env, savedEnv);
});

/**
 * Load the effective config for exactly the given variables. The environment
 * is REPLACED (not merged) so host shell variables can never influence the
 * snapshot; only the minimal process plumbing is kept.
 */
function effectiveConfig(
	caseEnv: Record<string, string>,
): Record<string, unknown> {
	const base: NodeJS.ProcessEnv = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: process.env.HOME ?? "/tmp",
		FLOWS_DIR: TEST_FLOWS_DIR,
	};
	for (const key of Object.keys(process.env)) delete process.env[key];
	Object.assign(process.env, base, caseEnv);
	const config = loadConfig() as unknown as Record<string, unknown>;
	// The temp flows dir is random per process; normalise it so the snapshot is
	// reproducible. The value itself is not a default under test.
	if (config.flowsDir === TEST_FLOWS_DIR) {
		config.flowsDir = "<TEST_FLOWS_DIR>";
	}
	// Drop keys whose value is undefined: JSON cannot represent them and they
	// carry no default worth snapshotting.
	return JSON.parse(JSON.stringify(config)) as Record<string, unknown>;
}

/** Canonical JSON: sorted keys, so key order never causes drift. */
function canonical(value: unknown): string {
	return JSON.stringify(sortDeep(value), null, 2);
}

function sortDeep(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortDeep);
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			const v = (value as Record<string, unknown>)[key];
			if (v !== undefined) out[key] = sortDeep(v);
		}
		return out;
	}
	return value;
}

interface CaseSpec {
	name: string;
	env: Record<string, string>;
}

// Fixed inputs per the plan: a) development defaults, b) production with the
// minimal variables the loader needs (verified against config.test.ts — the
// production READINESS gate is separate from loadConfig), c) b) plus the
// explicit operational profile.
const CASES: CaseSpec[] = [
	{ name: "development", env: { APP_ENV: "development" } },
	{ name: "production", env: { APP_ENV: "production" } },
	{
		name: "production-profile",
		env: { APP_ENV: "production", ATF_PROFILE: "production" },
	},
];

function diffAgainstSnapshot(
	caseName: string,
	loaded: Record<string, unknown>,
	snapshot: Record<string, unknown>,
): string[] {
	const problems: string[] = [];
	const snapCase = (snapshot[caseName] ?? {}) as Record<string, unknown>;
	const loadedCase = loaded; // already JSON-normalised (no undefined values)
	for (const [key, expected] of Object.entries(snapCase)) {
		if (!(key in loadedCase)) {
			problems.push(
				`${caseName}: key "${key}" disappeared (was ${JSON.stringify(expected)})`,
			);
			continue;
		}
		if (canonical(loadedCase[key]) !== canonical(expected)) {
			problems.push(
				`${caseName}: key "${key}" changed default: snapshot=${canonical(expected)} now=${canonical(loadedCase[key])}`,
			);
		}
	}
	for (const key of Object.keys(loadedCase)) {
		if (!(key in snapCase)) {
			problems.push(
				`${caseName}: new key "${key}" not in snapshot — add it with UPDATE_ENV_SNAPSHOT=1`,
			);
		}
	}
	return problems;
}

describe("env defaults snapshot (T0.2)", () => {
	const loaded: Record<string, Record<string, unknown>> = {};
	for (const spec of CASES) {
		loaded[spec.name] = effectiveConfig(spec.env);
	}

	test("effective defaults match the checked-in snapshot", () => {
		let snapshot: Record<string, unknown> | undefined;
		try {
			snapshot = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as Record<
				string,
				unknown
			>;
		} catch {
			snapshot = undefined;
		}

		if (UPDATE) {
			// Update mode ADDS new keys only. A changed or removed existing value is
			// a default change and is REFUSED — fix the code, not the snapshot.
			const base = snapshot ?? {};
			const problems: string[] = [];
			const next: Record<string, unknown> = { ...base };
			for (const spec of CASES) {
				const oldCase = (base[spec.name] ?? {}) as Record<string, unknown>;
				const newCase = loaded[spec.name];
				const merged: Record<string, unknown> = { ...oldCase };
				for (const [key, expected] of Object.entries(oldCase)) {
					if (!(key in newCase)) {
						problems.push(
							`${spec.name}: key "${key}" disappeared — refusing update`,
						);
					} else if (canonical(newCase[key]) !== canonical(expected)) {
						problems.push(
							`${spec.name}: key "${key}" changed value — refusing update (snapshot defaults are frozen)`,
						);
					}
				}
				for (const [key, value] of Object.entries(newCase)) {
					if (!(key in oldCase)) merged[key] = value;
				}
				next[spec.name] = sortDeep(merged);
			}
			expect(
				problems,
				"UPDATE_ENV_SNAPSHOT refuses changed/removed defaults",
			).toEqual([]);
			mkdirSync(join(import.meta.dir, "fixtures"), { recursive: true });
			writeFileSync(SNAPSHOT_PATH, `${canonical(next)}\n`, "utf8");
			return;
		}

		const base = snapshot ?? {};
		expect(snapshot, `snapshot file missing: ${SNAPSHOT_PATH}`).toBeDefined();
		const problems: string[] = [];
		for (const spec of CASES) {
			problems.push(
				...diffAgainstSnapshot(spec.name, loaded[spec.name] ?? {}, base),
			);
		}
		expect(problems).toEqual([]);
	});
});
