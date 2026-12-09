// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
import { describe, expect, test } from "bun:test";
import os from "node:os";
import path from "node:path";
import {
	buildInventory,
	commentToConfigKeys,
	countReadSites,
	envToConfigKeys,
	isInside,
	parseReference,
	presetsSetting,
	proposeDeprecations,
	renderReport,
	SECURITY_NAME,
	stripComments,
	type InventoryRow,
} from "./config-inventory.ts";

const row = (over: Partial<InventoryRow>): InventoryRow => ({
	service: "Runtime",
	name: "SOME_FLAG",
	type: "boolean",
	required: false,
	defaultValue: "—",
	description: "",
	presets: [],
	security: false,
	sites: 0,
	inEssentials: false,
	deprecated: false,
	...over,
});

describe("parseReference", () => {
	test("reads rows per service and ignores other sections", () => {
		const md = [
			"## Runtime",
			"| Variable | Type | Required | Default | Description |",
			"| `A_B` | string | yes | — | first |",
			"| `C_D` | boolean | no | `false` | second, with | pipe-free text |",
			"## Provider configuration",
			"| `NOT_A_SERVICE` | string | no | — | x |",
			"## Search",
			"| `S_ONE` | number | no | `5` | third |",
		].join("\n");
		const vars = parseReference(md);
		expect(vars.map((v) => `${v.service}:${v.name}`)).toEqual(["Runtime:A_B", "Runtime:C_D", "Search:S_ONE"]);
		expect(vars[0]?.required).toBe(true);
		expect(vars[1]?.defaultValue).toBe("`false`");
	});
});

describe("config keys and comments", () => {
	test("maps env names to config keys from load.ts and from the Config interface", () => {
		expect(envToConfigKeys("    toolAuthzEngine: env.TOOL_AUTHZ_ENGINE,\n  foo: env.BAR_BAZ,").get("TOOL_AUTHZ_ENGINE")).toBe("toolAuthzEngine");
		expect(commentToConfigKeys("  bodyLimit: string; // BODY_LIMIT (default: 10mb)").get("BODY_LIMIT")).toBe("bodyLimit");
	});
	test("a mention in a comment is not a read", () => {
		const stripped = stripComments("// FOO_BAR here\n * FOO_BAR again\nconst x = 1; // FOO_BAR trailing\nreal(FOO_BAR)");
		expect(stripped).not.toContain("here");
		expect(stripped).not.toContain("trailing");
		expect(stripped).toContain("real(FOO_BAR)");
	});
});

describe("countReadSites", () => {
	const files = [
		{ path: "a/schema.ts", text: "FOO_BAR: z.string()" },
		{ path: "a/load.ts", text: "fooBar: env.FOO_BAR, direct: env.RAW_ONE" },
		{ path: "a/use.ts", text: "config.fooBar" },
		{ path: "a/other.ts", text: "const k = fooBar + FOO_BAR" },
		{ path: "a/unrelated.ts", text: "fooBarBaz" },
	];
	test("the declaration and the mapping line are not reads; consumers are", () => {
		expect(countReadSites("FOO_BAR", "fooBar", files)).toBe(2);
	});
	test("a variable load.ts reads without a config key counts that read", () => {
		expect(countReadSites("RAW_ONE", undefined, files)).toBe(1);
	});
	test("nothing reads it: zero", () => {
		expect(countReadSites("GHOST", "ghost", files)).toBe(0);
	});
	test("word boundaries: a longer name is not a read", () => {
		expect(countReadSites("FOO_BAR", undefined, [{ path: "x.ts", text: "FOO_BAR_EXTRA" }])).toBe(0);
	});
});

describe("proposals", () => {
	test("unused and single-reader variables are proposed, protected ones never", () => {
		const { unused, review } = proposeDeprecations([
			row({ name: "UNUSED_FLAG", sites: 0 }),
			row({ name: "ONE_READER", sites: 1 }),
			row({ name: "AUTH_THING", sites: 0, security: true }),
			row({ name: "IN_PRESET", sites: 0, presets: ["regulated"] }),
			row({ name: "IN_ESSENTIALS", sites: 0, inEssentials: true }),
			row({ name: "REQUIRED_ONE", sites: 0, required: true }),
			row({ name: "OLD_ONE", sites: 0, deprecated: true }),
			row({ name: "HAS_DEFAULT", sites: 1, defaultValue: "`5`" }),
			row({ name: "WIDELY_USED", sites: 4 }),
		]);
		expect(unused.map((p) => p.name)).toEqual(["UNUSED_FLAG"]);
		expect(review.map((p) => p.name)).toEqual(["ONE_READER"]);
	});
	test("security names", () => {
		for (const n of ["MONITORING_AUTH", "TAINT_MODE", "INPUT_GUARDRAILS_ENABLED", "PII_VAULT_ENABLED", "APPROVAL_GATE_ENABLED"]) {
			expect(SECURITY_NAME.test(n)).toBe(true);
		}
		expect(SECURITY_NAME.test("LOG_LEVEL")).toBe(false);
	});
});

describe("presets", () => {
	test("names the presets that set a variable", () => {
		expect(presetsSetting("TAINT_MODE")).toContain("regulated");
		expect(presetsSetting("NO_SUCH_VARIABLE")).toEqual([]);
	});
});

describe("report path", () => {
	test("inside and outside the repository", () => {
		expect(isInside("/repo", "/repo/docs/x.md")).toBe(true);
		expect(isInside("/repo", "/repo")).toBe(true);
		expect(isInside("/repo", "/repo-other/x.md")).toBe(false);
		expect(isInside("/repo", "/tmp/x.md")).toBe(false);
		expect(isInside("/repo/a", "/repo")).toBe(false);
	});
	test("the CLI refuses a path inside the repository and writes outside it", () => {
		const root = path.resolve(import.meta.dir, "..");
		const inside = Bun.spawnSync(["bun", "run", "scripts/config-inventory.ts", "--out", path.join(root, "inventory-test.md")], { cwd: root, stderr: "pipe" });
		expect(inside.exitCode).toBe(2);
		expect(inside.stderr.toString()).toContain("outside");
		const out = path.join(os.tmpdir(), `atf-inventory-${process.pid}.md`);
		const ok = Bun.spawnSync(["bun", "run", "scripts/config-inventory.ts", "--out", out], { cwd: root, stdout: "pipe" });
		expect(ok.exitCode).toBe(0);
		expect(Bun.file(out).size).toBeGreaterThan(1000);
	});
});

describe("the real repository", () => {
	const rows = buildInventory();
	test("covers every service and knows the presets of the runtime", () => {
		expect(new Set(rows.map((r) => r.service))).toEqual(new Set(["Runtime", "Search", "Extract", "Gate", "Outpost", "Control"]));
		expect(rows.find((r) => r.name === "TAINT_MODE")?.presets).toContain("regulated");
		expect(rows.find((r) => r.name === "ATF_PROFILE")?.inEssentials).toBe(true);
		expect(rows.find((r) => r.name === "MONITORING_AUTH")?.security).toBe(true);
	});
	test("a variable that is used has readers; the report lists the summary", () => {
		expect(rows.find((r) => r.name === "MEMORY_TOP_K")?.sites).toBeGreaterThan(0);
		expect(renderReport(rows, "now")).toContain("## Deprecation proposals");
	});
});
