// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Inventory of every environment variable (T11.1).
 *
 *   bun run scripts/config-inventory.ts [--out <file>]
 *
 * Classifies each variable of `docs/CONFIGURATION.md` by
 *   - the presets (`ATF_PRESET`) that set it (Runtime),
 *   - whether its name marks it as security-relevant,
 *   - how many places in the source read it,
 *   - whether `docs/CONFIGURATION-ESSENTIALS.md` names it,
 * and lists proposals for deprecation. The proposals are only that: nothing is
 * removed or changed (rule R1). A security-relevant variable is never proposed.
 *
 * The report is written outside the repository (default: the system temp
 * directory); a path inside the repository is refused, so a report cannot be
 * committed by accident.
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { PROFILES } from "../apps/runtime/src/config/profiles.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

/** Service section of CONFIGURATION.md -> source directories its variables are read in. */
export const SERVICE_SOURCES: Record<string, string[]> = {
	Runtime: ["apps/runtime/src"],
	Search: ["apps/search/src"],
	Extract: ["apps/extract/src"],
	Gate: ["apps/gate/src"],
	Outpost: ["apps/outpost/src", "packages/outpost-core/src"],
	Control: ["apps/control/src"],
};

/**
 * Names that mark a variable as security-relevant. Deliberately wide: a false
 * positive only keeps a variable off the deprecation list.
 */
export const SECURITY_NAME =
	/AUTH|AUTHN|AUTHZ|TAINT|GUARDRAIL|PII|APPROVAL|SECRET|PASSWORD|ENCRYPT|API_KEY|TOKEN|SIGNING|(^|_)KEY(_|$)|JWT|JWKS|OIDC|TLS|CA_CERT|CORS|TRUST_PROXY|RLS|TENANT|RETENTION|ERASURE|RECEIPT|EGRESS|SANDBOX|ALLOWLIST|COMPLIANCE|POLICY|AUDIT|EVIDENCE|FAIL_CLOSED|REDACT|BYOK|DLP|INJECTION/;

export interface ReferenceVariable {
	service: string;
	name: string;
	type: string;
	required: boolean;
	defaultValue: string;
	description: string;
}

/** The variable rows of each service section of the generated configuration reference. */
export function parseReference(markdown: string): ReferenceVariable[] {
	const out: ReferenceVariable[] = [];
	let service: string | undefined;
	for (const line of markdown.split("\n")) {
		const heading = /^## (.+)$/.exec(line);
		if (heading?.[1] !== undefined) {
			service = heading[1] in SERVICE_SOURCES ? heading[1] : undefined;
			continue;
		}
		if (service === undefined) continue;
		const row = /^\|\s*`([A-Z][A-Z0-9_]*)`\s*\|\s*([^|]*)\|\s*([^|]*)\|\s*([^|]*)\|(.*)\|\s*$/.exec(line);
		if (row?.[1] === undefined) continue;
		out.push({
			service,
			name: row[1],
			type: (row[2] ?? "").trim(),
			required: (row[3] ?? "").trim() === "yes",
			defaultValue: (row[4] ?? "").trim(),
			description: (row[5] ?? "").trim(),
		});
	}
	return out;
}

/** `configKey: env.NAME` pairs of the runtime's `load.ts`. */
export function envToConfigKeys(loadSource: string): Map<string, string> {
	const map = new Map<string, string>();
	for (const m of loadSource.matchAll(/^\s*(\w+):\s*env\.([A-Z][A-Z0-9_]*)\b/gm)) {
		if (m[1] !== undefined && m[2] !== undefined && !map.has(m[2])) map.set(m[2], m[1]);
	}
	return map;
}

/** `configKey: type; // NAME (...)` pairs of the `Config` interface of Search and Extract. */
export function commentToConfigKeys(configSource: string): Map<string, string> {
	const map = new Map<string, string>();
	for (const m of configSource.matchAll(/^\s*(\w+)\??:\s*[^;]+;\s*\/\/\s*([A-Z][A-Z0-9_]*)\b/gm)) {
		if (m[1] !== undefined && m[2] !== undefined && !map.has(m[2])) map.set(m[2], m[1]);
	}
	return map;
}

/** A source text without whole-line and trailing comments, so a mention in prose is not a read. */
export function stripComments(text: string): string {
	return text
		.split("\n")
		.filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
		.map((l) => l.replace(/\s\/\/\s.*$/, ""))
		.join("\n");
}

/** Names of the presets that set `name`. */
export function presetsSetting(name: string): string[] {
	return Object.entries(PROFILES)
		.filter(([, values]) => name in values)
		.map(([preset]) => preset);
}

export interface SourceFile {
	path: string;
	text: string;
}

function walk(dir: string, out: string[]): void {
	for (const entry of readdirSync(dir)) {
		if (entry === "node_modules" || entry === ".next" || entry === "dist") continue;
		const full = join(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) {
			if (entry === "__tests__" || entry === "tests") continue;
			walk(full, out);
		} else if (/\.(ts|tsx)$/.test(entry) && !/\.(test|spec)\.tsx?$/.test(entry)) {
			out.push(full);
		}
	}
}

/** Non-test source files of the given directories (relative to the repository root). */
export function loadSources(dirs: string[]): SourceFile[] {
	const files: string[] = [];
	for (const d of dirs) walk(resolve(ROOT, d), files);
	return files.map((f) => ({ path: relative(ROOT, f), text: stripComments(readFileSync(f, "utf8")) }));
}

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Number of source files that read `name`: files naming it outside the files that
 * declare it, plus (for a mapped variable) the files using its config key.
 */
export function countReadSites(name: string, configKey: string | undefined, files: SourceFile[]): number {
	const nameRe = new RegExp(`\\b${escapeRegex(name)}\\b`);
	const keyRe = configKey === undefined ? undefined : new RegExp(`\\b${escapeRegex(configKey)}\\b`);
	let sites = 0;
	for (const f of files) {
		const base = f.path.split("/").pop() ?? "";
		// The declaration (schema/interface) and, for a mapped variable, the
		// mapping line in load.ts are not reads; a variable `load.ts` reads
		// without a config key is read there.
		if (base === "schema.ts") continue;
		const text = f.text;
		const isConfigFile = base === "config.ts" || base === "load.ts";
		if (isConfigFile) {
			if (keyRe === undefined && nameRe.test(text)) sites++;
			continue;
		}
		if (nameRe.test(text) || (keyRe?.test(text) ?? false)) sites++;
	}
	return sites;
}

export interface InventoryRow extends ReferenceVariable {
	presets: string[];
	security: boolean;
	sites: number;
	inEssentials: boolean;
	deprecated: boolean;
}

export type Proposal = { name: string; service: string; reason: string };

/** Proposals for deprecation. Security-relevant, preset-set, essential and required variables are never proposed. */
export function proposeDeprecations(rows: InventoryRow[]): { unused: Proposal[]; review: Proposal[] } {
	const unused: Proposal[] = [];
	const review: Proposal[] = [];
	for (const r of rows) {
		if (r.security || r.required || r.inEssentials || r.presets.length > 0 || r.deprecated) continue;
		if (r.sites === 0) {
			unused.push({ name: r.name, service: r.service, reason: "declared, but no source file reads it" });
		} else if (r.sites === 1 && r.defaultValue === "—") {
			review.push({ name: r.name, service: r.service, reason: "read in one place, no default, in no preset or essentials page" });
		}
	}
	return { unused, review };
}

export function buildInventory(): InventoryRow[] {
	const reference = readFileSync(join(ROOT, "docs/CONFIGURATION.md"), "utf8");
	const essentials = readFileSync(join(ROOT, "docs/CONFIGURATION-ESSENTIALS.md"), "utf8");
	const essentialNames = new Set<string>();
	for (const m of essentials.matchAll(/^\|\s*`([A-Z][A-Z0-9_]*)`\s*\|/gm)) {
		if (m[1] !== undefined) essentialNames.add(m[1]);
	}
	const keysByService = new Map<string, Map<string, string>>([
		["Runtime", envToConfigKeys(readFileSync(join(ROOT, "apps/runtime/src/config/load.ts"), "utf8"))],
		["Search", commentToConfigKeys(readFileSync(join(ROOT, "apps/search/src/config.ts"), "utf8"))],
		["Extract", commentToConfigKeys(readFileSync(join(ROOT, "apps/extract/src/config.ts"), "utf8"))],
	]);
	const sourcesByService = new Map<string, SourceFile[]>();
	for (const [service, dirs] of Object.entries(SERVICE_SOURCES)) sourcesByService.set(service, loadSources(dirs));

	return parseReference(reference).map((v) => ({
		...v,
		presets: v.service === "Runtime" ? presetsSetting(v.name) : [],
		security: SECURITY_NAME.test(v.name),
		sites: countReadSites(v.name, keysByService.get(v.service)?.get(v.name), sourcesByService.get(v.service) ?? []),
		inEssentials: essentialNames.has(v.name),
		deprecated: /\bdeprecated\b/i.test(v.description),
	}));
}

export function renderReport(rows: InventoryRow[], generatedAt: string): string {
	const { unused, review } = proposeDeprecations(rows);
	const byService = new Map<string, InventoryRow[]>();
	for (const r of rows) byService.set(r.service, [...(byService.get(r.service) ?? []), r]);
	const lines: string[] = [];
	lines.push("# Configuration inventory", "");
	lines.push(`Generated ${generatedAt} by \`scripts/config-inventory.ts\`. Proposals only: nothing is removed (R1).`, "");
	lines.push("## Summary", "");
	lines.push("| Service | Variables | Security-relevant | In a preset | In essentials | No reader found |");
	lines.push("| --- | ---: | ---: | ---: | ---: | ---: |");
	for (const [service, list] of byService) {
		lines.push(
			`| ${service} | ${list.length} | ${list.filter((r) => r.security).length} | ${list.filter((r) => r.presets.length > 0).length} | ${list.filter((r) => r.inEssentials).length} | ${list.filter((r) => r.sites === 0).length} |`,
		);
	}
	lines.push("", "## Deprecation proposals", "");
	lines.push("Security-relevant, required, preset-set, essential and already deprecated variables are excluded.", "");
	lines.push(`### Declared but not read (${unused.length})`, "");
	for (const p of unused) lines.push(`- \`${p.name}\` (${p.service}) — ${p.reason}`);
	lines.push("", `### To review (${review.length})`, "");
	for (const p of review) lines.push(`- \`${p.name}\` (${p.service}) — ${p.reason}`);
	for (const [service, list] of byService) {
		lines.push("", `## ${service}`, "");
		lines.push("| Variable | Presets | Security | Read in files | Essentials |");
		lines.push("| --- | --- | :---: | ---: | :---: |");
		for (const r of list) {
			lines.push(
				`| \`${r.name}\` | ${r.presets.join(", ") || "—"} | ${r.security ? "yes" : ""} | ${r.sites} | ${r.inEssentials ? "yes" : ""} |`,
			);
		}
	}
	return `${lines.join("\n")}\n`;
}

/** Whether `target` lies inside `root`. */
export function isInside(root: string, target: string): boolean {
	const rel = relative(resolve(root), resolve(target));
	return rel === "" || !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

function main(): number {
	const argv = process.argv.slice(2);
	const i = argv.indexOf("--out");
	const out = resolve(i >= 0 && argv[i + 1] !== undefined ? (argv[i + 1] as string) : join(os.tmpdir(), "atf-config-inventory.md"));
	if (isInside(ROOT, out)) {
		console.error(`config-inventory: refusing to write the report inside the repository (${out}); choose a path outside it.`);
		return 2;
	}
	const rows = buildInventory();
	writeFileSync(out, renderReport(rows, new Date().toISOString()));
	const { unused, review } = proposeDeprecations(rows);
	console.log(`config-inventory: ${rows.length} variables, ${unused.length} declared but not read, ${review.length} to review.`);
	console.log(`Report: ${out}`);
	return 0;
}

if (import.meta.main) process.exit(main());
