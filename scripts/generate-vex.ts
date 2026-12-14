// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * OpenVEX release document generator (ADR 0062, CRA Annex I Part II).
 *
 * Merges every curated statement file in `security/vex/*.json` into the single
 * OpenVEX 0.2.0 document that a release publishes as an asset and attests
 * (`actions/attest` with the OpenVEX predicate), and that the image scan hands
 * to Trivy via `--vex`. The input files are themselves valid OpenVEX
 * documents (see security/vex/README.md), so this step only has to:
 *
 * 1. validate every input and the merged output against the vendored schema
 *    (scripts/openvex-validate.ts) — an invalid statement never ships, and
 * 2. produce a deterministic document: same inputs and flags, same bytes.
 *    Determinism is what makes the release attestation reviewable and lets
 *    `--check` diff the output in CI.
 *
 * Conflicts fail closed: two statements about the same vulnerability and the
 * same product with different statuses mean the curation is inconsistent, and
 * guessing which one wins is exactly what a VEX document must not do.
 *
 * Usage:
 *   bun run scripts/generate-vex.ts [--dir security/vex] [--output FILE]
 *     [--check] [--timestamp ISO8601] [--tooling NAME]
 *   --check   validate inputs and the merged document, write nothing
 *   --output  write the merged document to FILE (default: stdout)
 *   --timestamp  fixed timestamp for deterministic output (default: now)
 */

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	assertValidOpenVexDocument,
	validateOpenVexDocument,
} from "./openvex-validate.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

const CONTEXT = "https://openvex.dev/ns/v0.2.0";
const AUTHOR = "Abillify Technology GmbH <info@abillify.me>";
const TOOLING = "scripts/generate-vex.ts (ATF release tooling)";

export interface VexStatement {
	[key: string]: unknown;
	vulnerability: { name?: string; [key: string]: unknown };
	status: string;
	products?: unknown[];
}

export interface VexDocument {
	[key: string]: unknown;
	"@context": string;
	"@id": string;
	author: string;
	timestamp: string;
	version: number;
	statements: VexStatement[];
}

/** Stable serialisation used for dedup, conflict keys, and ordering. */
function canonicalKey(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalKey).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		return `{${Object.keys(value)
			.sort()
			.map(
				(k) =>
					`${JSON.stringify(k)}:${canonicalKey((value as Record<string, unknown>)[k])}`,
			)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "undefined";
}

/** The identity a statement is about: vulnerability name + sorted product purls. */
function statementSubject(statement: VexStatement): string {
	const name = String(statement.vulnerability?.name ?? "");
	const products = (statement.products ?? []).map((p) => {
		const identifiers = (p as { identifiers?: { purl?: string } }).identifiers;
		return identifiers?.purl ?? canonicalKey(p);
	});
	return `${name}\u0000${products.sort().join("\u0000")}`;
}

/**
 * Merge parsed input documents into one release document. Throws on a
 * conflicting curation (same vulnerability + products, different statements).
 */
export function mergeVexDocuments(
	docs: VexDocument[],
	meta: { id: string; timestamp: string; version: number; tooling?: string },
): VexDocument {
	const bySubject = new Map<string, VexStatement>();
	const exactDuplicates = new Set<string>();
	for (const doc of docs) {
		for (const statement of doc.statements) {
			const subject = statementSubject(statement);
			const key = canonicalKey(statement);
			const existing = bySubject.get(subject);
			if (existing) {
				if (canonicalKey(existing) === key) {
					exactDuplicates.add(key);
					continue;
				}
				throw new Error(
					`Conflicting VEX statements for ${subject.split("\u0000")[0]}: ` +
						`"${existing.status}" vs "${statement.status}". ` +
						`Fix security/vex/ — a release document must not guess.`,
				);
			}
			bySubject.set(subject, statement);
		}
	}
	const statements = [...bySubject.values()].sort(
		(a, b) =>
			statementSubject(a).localeCompare(statementSubject(b)) ||
			canonicalKey(a).localeCompare(canonicalKey(b)),
	);
	const document: VexDocument = {
		"@context": CONTEXT,
		"@id": meta.id,
		author: AUTHOR,
		timestamp: meta.timestamp,
		version: meta.version,
		tooling: meta.tooling ?? TOOLING,
		statements,
	};
	assertValidOpenVexDocument(document, "merged VEX document");
	return document;
}

/** List the statement files in a vex directory (JSON files, not subdirectories). */
export async function listStatementFiles(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	return entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
		.map((entry) => entry.name)
		.sort();
}

/** Read, parse and validate every statement file; returns documents with their file names. */
export async function readStatementFiles(
	dir: string,
): Promise<Array<{ file: string; doc: VexDocument }>> {
	const files = await listStatementFiles(dir);
	if (files.length === 0) {
		throw new Error(
			`No VEX statement files found in ${dir} — a release must publish VEX (ADR 0062).`,
		);
	}
	const docs: Array<{ file: string; doc: VexDocument }> = [];
	for (const file of files) {
		const path = join(dir, file);
		let parsed: unknown;
		try {
			parsed = JSON.parse(await readFile(path, "utf8"));
		} catch (error) {
			throw new Error(`${path} is not valid JSON: ${(error as Error).message}`);
		}
		const issues = validateOpenVexDocument(parsed);
		if (issues.length > 0) {
			const detail = issues
				.map((i) => `  ${i.path || "(root)"}: ${i.message}`)
				.join("\n");
			throw new Error(
				`${path} is not a valid OpenVEX 0.2.0 document:\n${detail}`,
			);
		}
		docs.push({ file, doc: parsed as VexDocument });
	}
	return docs;
}

interface Options {
	dir: string;
	output: string | null;
	check: boolean;
	timestamp: string | null;
	tooling: string | null;
}

function parseArgs(argv: string[]): Options {
	const options: Options = {
		dir: join(ROOT, "security/vex"),
		output: null,
		check: false,
		timestamp: null,
		tooling: null,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--check") options.check = true;
		else if (arg === "--dir") options.dir = argv[++i] as string;
		else if (arg === "--output") options.output = argv[++i] as string;
		else if (arg === "--timestamp") options.timestamp = argv[++i] as string;
		else if (arg === "--tooling") options.tooling = argv[++i] as string;
		else throw new Error(`Unknown argument: ${arg}`);
	}
	return options;
}

export async function main(argv: string[]): Promise<number> {
	const options = parseArgs(argv);
	const productVersion = String(
		JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")).version ??
			"0.0.0",
	);
	const docs = await readStatementFiles(options.dir);
	const document = mergeVexDocuments(
		docs.map((entry) => entry.doc),
		{
			id: `https://aiperator.dev/vex/atf-${productVersion}`,
			timestamp:
				options.timestamp ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
			version: 1,
			tooling: options.tooling ?? undefined,
		},
	);
	const rendered = `${JSON.stringify(document, null, 2)}\n`;
	if (options.check) {
		console.log(
			`vex:check passed: ${docs.length} statement file(s), ` +
				`${document.statements.length} statement(s), valid OpenVEX 0.2.0.`,
		);
		return 0;
	}
	if (options.output) {
		await mkdir(dirname(options.output), { recursive: true });
		await writeFile(options.output, rendered, "utf8");
		console.log(
			`Wrote ${options.output}: ${document.statements.length} statement(s) from ` +
				`${docs.length} file(s), document ${document["@id"]}.`,
		);
	} else {
		process.stdout.write(rendered);
	}
	return 0;
}

if (import.meta.main) {
	main(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(error) => {
			console.error(String((error as Error).message ?? error));
			process.exit(1);
		},
	);
}
