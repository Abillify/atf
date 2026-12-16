// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	listStatementFiles,
	mergeVexDocuments,
	readStatementFiles,
	type VexDocument,
} from "./generate-vex.ts";
import { validateOpenVexDocument } from "./openvex-validate.ts";

const SCHEMA_FILE = new URL(
	"../security/vex/schema/openvex_json_schema_0.2.0.json",
	import.meta.url,
);

const tempDirs: string[] = [];
afterEach(async () => {
	await Promise.all(
		tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

async function makeDir(files: Record<string, unknown>): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "atf-vex-"));
	tempDirs.push(dir);
	for (const [name, content] of Object.entries(files)) {
		await writeFile(join(dir, name), JSON.stringify(content), "utf8");
	}
	return dir;
}

function statement(
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		vulnerability: { name: "GHSA-aaaa-bbbb-cccc" },
		products: [{ identifiers: { purl: "pkg:npm/widget@1.0.0" } }],
		status: "not_affected",
		justification: "vulnerable_code_not_present",
		status_notes: "The vulnerable module is never imported by ATF.",
		...overrides,
	};
}

function document(
	statements: unknown[],
	overrides: Record<string, unknown> = {},
): VexDocument {
	return {
		"@context": "https://openvex.dev/ns/v0.2.0",
		"@id": "https://aiperator.dev/vex/test-doc",
		author: "Abillify Technology GmbH <info@abillify.me>",
		timestamp: "2026-12-13T00:00:00Z",
		version: 1,
		statements,
		...overrides,
	};
}

describe("validateOpenVexDocument", () => {
	test("accepts a minimal valid document", () => {
		expect(validateOpenVexDocument(document([statement()]))).toEqual([]);
	});

	test("accepts the committed statement files in security/vex/", async () => {
		const dir = join(new URL("..", import.meta.url).pathname, "security/vex");
		const files = await listStatementFiles(dir);
		expect(files.length).toBeGreaterThan(0);
		const docs = await readStatementFiles(dir);
		for (const { file, doc } of docs) {
			expect(validateOpenVexDocument(doc), file).toEqual([]);
		}
	});

	test("rejects a non-object document", () => {
		expect(validateOpenVexDocument("nope").length).toBe(1);
	});

	test("rejects missing required members", () => {
		const issues = validateOpenVexDocument({ statements: [statement()] });
		const paths = issues.map((i) => i.path);
		for (const key of [
			"/@context",
			"/@id",
			"/author",
			"/timestamp",
			"/version",
		]) {
			expect(paths).toContain(key);
		}
	});

	test("rejects a wrong @context", () => {
		const issues = validateOpenVexDocument(
			document([statement()], { "@context": "https://example.invalid/ns" }),
		);
		expect(issues.some((i) => i.path === "/@context")).toBe(true);
	});

	test("rejects an empty statements array", () => {
		const issues = validateOpenVexDocument(document([]));
		expect(issues.some((i) => i.path === "/statements")).toBe(true);
	});

	test("rejects unknown properties at every level", () => {
		const doc = document([
			statement({
				typo_field: "x",
				vulnerability: { name: "GHSA-x", bogus: 1 },
			}),
		]) as Record<string, unknown>;
		doc.surprise = true;
		const paths = validateOpenVexDocument(doc).map((i) => i.path);
		expect(paths).toContain("/surprise");
		expect(paths).toContain("/statements/0/typo_field");
		expect(paths).toContain("/statements/0/vulnerability/bogus");
	});

	test("requires justification or impact_statement for not_affected", () => {
		const bare = statement();
		delete bare.justification;
		delete bare.status_notes;
		const issues = validateOpenVexDocument(document([bare]));
		expect(
			issues.some((i) =>
				i.message.includes("justification or impact_statement"),
			),
		).toBe(true);
		const withImpact = statement();
		delete withImpact.justification;
		withImpact.impact_statement = "Not exploitable in this build.";
		expect(validateOpenVexDocument(document([withImpact]))).toEqual([]);
	});

	test("requires action_statement for affected", () => {
		const issues = validateOpenVexDocument(
			document([statement({ status: "affected" })]),
		);
		expect(
			issues.some((i) => i.path === "/statements/0/action_statement"),
		).toBe(true);
		const fixed = validateOpenVexDocument(
			document([
				statement({ status: "affected", action_statement: "Upgrade to 2.0." }),
			]),
		);
		expect(fixed).toEqual([]);
	});

	test("rejects unknown status and justification values", () => {
		const issues = validateOpenVexDocument(
			document([statement({ status: "probably_fine" })]),
		);
		expect(issues.some((i) => i.path === "/statements/0/status")).toBe(true);
		const issues2 = validateOpenVexDocument(
			document([statement({ justification: "trust_me" })]),
		);
		expect(issues2.some((i) => i.path === "/statements/0/justification")).toBe(
			true,
		);
	});

	test("requires a vulnerability name", () => {
		const issues = validateOpenVexDocument(
			document([statement({ vulnerability: {} })]),
		);
		expect(
			issues.some((i) => i.path === "/statements/0/vulnerability/name"),
		).toBe(true);
	});

	test("requires @id or identifiers on products", () => {
		const issues = validateOpenVexDocument(
			document([
				statement({
					products: [{ identifiers: { cpe22: "cpe:/a:example:x" } }],
				}),
			]),
		);
		expect(issues).toEqual([]);
		const empty = validateOpenVexDocument(
			document([statement({ products: [{}] })]),
		);
		expect(empty.some((i) => i.path === "/statements/0/products/0")).toBe(true);
	});

	test("requires at least one of purl/cpe22/cpe23 in identifiers", () => {
		const issues = validateOpenVexDocument(
			document([statement({ products: [{ identifiers: { swid: "x" } }] })]),
		);
		expect(
			issues.some((i) => i.path === "/statements/0/products/0/identifiers"),
		).toBe(true);
	});

	test("checks formats: iri, date-time, integer version", () => {
		const issues = validateOpenVexDocument(
			document([statement()], {
				"@id": "not-an-iri",
				timestamp: "yesterday",
				version: 0,
			}),
		);
		const paths = issues.map((i) => i.path);
		expect(paths).toContain("/@id");
		expect(paths).toContain("/timestamp");
		expect(paths).toContain("/version");
	});

	test("rejects duplicate statements (uniqueItems)", () => {
		const issues = validateOpenVexDocument(
			document([statement(), statement()]),
		);
		expect(issues.some((i) => i.message.includes("duplicate"))).toBe(true);
	});
});

describe("encoding matches the vendored OpenVEX schema", () => {
	// The hand-rolled validator in openvex-validate.ts must track the official
	// schema. These assertions read the vendored schema file itself, so an
	// update to it fails here instead of drifting silently.
	type SchemaNode = Record<string, unknown> & {
		properties?: Record<string, SchemaNode>;
		required?: string[];
		enum?: string[];
		items?: SchemaNode;
		allOf?: Array<{
			if?: { properties?: Record<string, { const?: string }> };
			then?: SchemaNode;
		}>;
		anyOf?: Array<{ required?: string[] }>;
		additionalProperties?: boolean;
		defs?: Record<string, SchemaNode>;
	};

	async function schema(): Promise<SchemaNode> {
		const fs = await import("node:fs/promises");
		return JSON.parse(await fs.readFile(SCHEMA_FILE, "utf8")) as SchemaNode;
	}

	test("top-level required and property lists match", async () => {
		const s = await schema();
		const doc = document([statement()], { tooling: "test" }) as Record<
			string,
			unknown
		>;
		const schemaProps = Object.keys(s.properties ?? {});
		// Every property the validator accepts must exist in the schema.
		for (const prop of Object.keys(doc))
			expect(schemaProps, prop).toContain(prop);
		// Every property the schema declares must be known to the validator —
		// checked by the absence of an "unknown property" issue, not by
		// overall validity (a placeholder value can legitimately fail format
		// checks, which is a different constraint).
		for (const prop of schemaProps) {
			const extended = document([statement()]) as Record<string, unknown>;
			extended[prop] = prop === "statements" ? [statement()] : "x";
			const unknown = validateOpenVexDocument(extended).some(
				(i) => i.path === `/${prop}` && i.message.includes("unknown property"),
			);
			expect(unknown, prop).toBe(false);
		}
		// And every required member the validator enforces matches the schema.
		for (const req of s.required ?? []) {
			const stripped = document([statement()]) as Record<string, unknown>;
			delete stripped[req];
			expect(
				validateOpenVexDocument(stripped).some((i) => i.path === `/${req}`),
				req,
			).toBe(true);
		}
	});

	test("status and justification enums match the schema exactly", async () => {
		const s = await schema();
		const stmt = s.properties?.statements?.items as SchemaNode;
		const statusNode = stmt.properties?.status as SchemaNode | undefined;
		const justificationNode = stmt.properties?.justification as
			| SchemaNode
			| undefined;
		const statusEnum = statusNode?.enum ?? [];
		const justificationEnum = justificationNode?.enum ?? [];
		for (const status of statusEnum) {
			const extra: Record<string, unknown> = { status };
			if (status === "not_affected") extra.impact_statement = "x";
			if (status === "affected") extra.action_statement = "x";
			const issues = validateOpenVexDocument(document([statement(extra)]));
			expect(
				issues.some((i) => i.path === "/statements/0/status"),
				status,
			).toBe(false);
		}
		for (const justification of justificationEnum) {
			const issues = validateOpenVexDocument(
				document([statement({ status: "not_affected", justification })]),
			);
			expect(
				issues.some((i) => i.path === "/statements/0/justification"),
				justification,
			).toBe(false);
		}
		// And nothing extra is accepted: one more than the schema lists.
		expect(statusEnum.length).toBe(4);
		expect(justificationEnum.length).toBe(5);
	});

	test("if/then rules match the schema", async () => {
		const s = await schema();
		const stmt = s.properties?.statements?.items as SchemaNode;
		const rules = stmt.allOf ?? [];
		const notAffected = rules.find(
			(r) => r.if?.properties?.status?.const === "not_affected",
		);
		const affected = rules.find(
			(r) => r.if?.properties?.status?.const === "affected",
		);
		expect(notAffected).toBeDefined();
		expect(affected).toBeDefined();
		expect(
			notAffected?.then?.anyOf?.flatMap((a) => a.required ?? []).sort(),
		).toEqual(["impact_statement", "justification"]);
		expect(affected?.then?.required).toEqual(["action_statement"]);
	});

	test("component anyOf and identifiers anyOf match the schema", async () => {
		const s = await schema();
		const defs = (s.defs ?? (s as Record<string, unknown>).$defs) as Record<
			string,
			SchemaNode
		>;
		expect(
			defs.component?.anyOf?.flatMap((a) => a.required ?? []).sort(),
		).toEqual(["@id", "identifiers"]);
		expect(
			defs.identifiers?.anyOf?.flatMap((a) => a.required ?? []).sort(),
		).toEqual(["cpe22", "cpe23", "purl"]);
	});
});

describe("mergeVexDocuments", () => {
	const meta = {
		id: "https://aiperator.dev/vex/atf-0.0.0",
		timestamp: "2026-12-13T12:00:00Z",
		version: 1,
	};

	test("merges statements from multiple documents", () => {
		const a = document([statement()]);
		const b = document([
			statement({ vulnerability: { name: "GHSA-dddd-eeee-ffff" } }),
		]);
		const merged = mergeVexDocuments([a, b], meta);
		expect(merged.statements).toHaveLength(2);
		expect(merged["@id"]).toBe(meta.id);
		expect(merged.timestamp).toBe(meta.timestamp);
		expect(validateOpenVexDocument(merged)).toEqual([]);
	});

	test("drops exact duplicates across documents", () => {
		const dup = statement();
		const merged = mergeVexDocuments([document([dup]), document([dup])], meta);
		expect(merged.statements).toHaveLength(1);
	});

	test("fails closed on conflicting statements for the same subject", () => {
		const a = document([statement()]);
		const b = document([
			statement({
				status: "affected",
				action_statement: "Upgrade.",
				status_notes: undefined,
			}),
		]);
		expect(() => mergeVexDocuments([a, b], meta)).toThrow(
			/Conflicting VEX statements/,
		);
	});

	test("output is deterministic regardless of input order", () => {
		const a = document([
			statement({ vulnerability: { name: "GHSA-1111-1111-1111" } }),
		]);
		const b = document([
			statement({ vulnerability: { name: "GHSA-2222-2222-2222" } }),
		]);
		const first = mergeVexDocuments([a, b], meta);
		const second = mergeVexDocuments([b, a], meta);
		expect(JSON.stringify(first)).toBe(JSON.stringify(second));
	});
});

describe("readStatementFiles", () => {
	test("reads and validates files, skipping non-JSON", async () => {
		const dir = await makeDir({
			"a.json": document([statement()]),
			"README.md": "# not a statement",
		});
		const docs = await readStatementFiles(dir);
		expect(docs.map((d) => d.file)).toEqual(["a.json"]);
	});

	test("fails on an invalid statement file with the file name", async () => {
		const dir = await makeDir({
			"bad.json": { statements: [{ status: "nope" }] },
		});
		expect(readStatementFiles(dir)).rejects.toThrow(/bad\.json/);
	});

	test("fails on an empty directory — a release must publish VEX", async () => {
		const dir = await makeDir({});
		expect(readStatementFiles(dir)).rejects.toThrow(/No VEX statement files/);
	});

	test("fails on malformed JSON", async () => {
		const dir = await mkdtemp(join(tmpdir(), "atf-vex-"));
		tempDirs.push(dir);
		await writeFile(join(dir, "broken.json"), "{ not json", "utf8");
		expect(readStatementFiles(dir)).rejects.toThrow(/not valid JSON/);
	});
});
