// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Default-snapshot gate for the Search configuration (T0.2).
 *
 * Loads the effective config for the minimal required environment
 * (POSTGRES_URL, EMBED_URL, EMBED_MODEL — fixed literals) and compares it
 * against the checked-in snapshot
 * `tests/fixtures/search-config-defaults.snapshot.json`.
 *
 * SNAPSHOT RULE (binding, same as the Runtime snapshot):
 * - New keys MAY be added via `UPDATE_ENV_SNAPSHOT=1 bun run test
 *   config-defaults-snapshot`.
 * - Existing keys must NEVER change value or disappear; update mode REFUSES
 *   changed values, so an update can only ADD keys.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { loadConfig } from "../src/index.js";

const SNAPSHOT_PATH = join(
	dirname(fileURLToPath(import.meta.url)),
	"fixtures",
	"search-config-defaults.snapshot.json",
);
const UPDATE = process.env.UPDATE_ENV_SNAPSHOT === "1";

// Fixed literals so the snapshot never depends on the host environment. The
// URLs are non-resolving placeholders; loadConfig does not connect.
const MINIMAL_ENV: Record<string, string> = {
	POSTGRES_URL: "postgresql://user:pass@localhost:5432/vectorsearch",
	EMBED_URL: "http://embed.invalid:8080",
	EMBED_MODEL: "test-embedding-model",
};

function effectiveConfig(): Record<string, unknown> {
	const saved = { ...process.env };
	try {
		// Replace (not merge) the environment so host variables cannot leak in.
		for (const key of Object.keys(process.env)) delete process.env[key];
		Object.assign(
			process.env,
			{
				PATH: saved.PATH ?? "/usr/bin:/bin",
				HOME: saved.HOME ?? "/tmp",
			},
			MINIMAL_ENV,
		);
		const config = loadConfig() as unknown as Record<string, unknown>;
		// JSON-normalise: drops undefined-valued keys, which JSON cannot represent.
		return JSON.parse(JSON.stringify(config)) as Record<string, unknown>;
	} finally {
		for (const key of Object.keys(process.env)) delete process.env[key];
		Object.assign(process.env, saved);
	}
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

function canonical(value: unknown): string {
	return JSON.stringify(sortDeep(value), null, 2);
}

describe("search config defaults snapshot (T0.2)", () => {
	test("effective defaults match the checked-in snapshot", () => {
		const loaded = effectiveConfig();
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
			const base = snapshot ?? {};
			const problems: string[] = [];
			const merged: Record<string, unknown> = { ...base };
			for (const [key, expected] of Object.entries(base)) {
				if (!(key in loaded)) {
					problems.push(`key "${key}" disappeared — refusing update`);
				} else if (canonical(loaded[key]) !== canonical(expected)) {
					problems.push(
						`key "${key}" changed value — refusing update (snapshot defaults are frozen)`,
					);
				}
			}
			for (const [key, value] of Object.entries(loaded)) {
				if (!(key in base)) merged[key] = value;
			}
			expect(
				problems,
				"UPDATE_ENV_SNAPSHOT refuses changed/removed defaults",
			).toEqual([]);
			mkdirSync(dirname(SNAPSHOT_PATH), { recursive: true });
			writeFileSync(SNAPSHOT_PATH, `${canonical(merged)}\n`, "utf8");
			return;
		}

		const base = snapshot ?? {};
		expect(snapshot, `snapshot file missing: ${SNAPSHOT_PATH}`).toBeDefined();
		const problems: string[] = [];
		for (const [key, expected] of Object.entries(base)) {
			if (!(key in loaded)) {
				problems.push(`key "${key}" disappeared (was ${canonical(expected)})`);
			} else if (canonical(loaded[key]) !== canonical(expected)) {
				problems.push(
					`key "${key}" changed default: snapshot=${canonical(expected)} now=${canonical(loaded[key])}`,
				);
			}
		}
		for (const key of Object.keys(loaded)) {
			if (!(key in base)) {
				problems.push(
					`new key "${key}" not in snapshot — add it with UPDATE_ENV_SNAPSHOT=1`,
				);
			}
		}
		expect(problems).toEqual([]);
	});
});
