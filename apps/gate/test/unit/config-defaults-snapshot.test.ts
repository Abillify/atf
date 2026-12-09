// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Default-snapshot gate for the Gate configuration (T0.2).
 *
 * Loads the effective config for a minimal config file with EMPTY policies
 * (all governance defaults) and compares it against the checked-in snapshot
 * `test/unit/fixtures/gate-config-defaults.snapshot.json`.
 *
 * SNAPSHOT RULE (binding, same as the Runtime snapshot):
 * - New keys MAY be added via `UPDATE_ENV_SNAPSHOT=1 bun test
 *   config-defaults-snapshot`.
 * - Existing keys must NEVER change value or disappear; update mode REFUSES
 *   changed values, so an update can only ADD keys.
 */

import { describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/config/loader.ts";

const SNAPSHOT_PATH = join(
	import.meta.dir,
	"fixtures",
	"gate-config-defaults.snapshot.json",
);
const UPDATE = process.env.UPDATE_ENV_SNAPSHOT === "1";

// Minimal valid config: empty policies (governance defaults) plus the auth
// section the schema requires. The token is a fixed literal so the snapshot
// never depends on the host environment.
const MINIMAL_CONFIG = `
policies: {}
auth:
  mode: static
  static:
    tokens:
      - token: snapshot-test-token
        username: snapshot
`;

function effectiveConfig(): Record<string, unknown> {
	const dir = mkdtempSync(join(tmpdir(), "atf-gate-snap-"));
	try {
		writeFileSync(join(dir, "config.yaml"), MINIMAL_CONFIG);
		const { config } = loadConfig(dir);
		// JSON-normalise: drops undefined-valued keys, which JSON cannot represent.
		return JSON.parse(JSON.stringify(config)) as Record<string, unknown>;
	} finally {
		rmSync(dir, { recursive: true, force: true });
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

describe("gate config defaults snapshot (T0.2)", () => {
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
			mkdirSync(join(import.meta.dir, "fixtures"), { recursive: true });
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
