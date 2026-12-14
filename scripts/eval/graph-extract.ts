// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS-19 (T03): prototype LLM extraction of entities and references over the
 * multi-hop eval corpus. This is a measurement rig, not product code: every
 * chunk of `vc_multihop` is sent to an OpenAI-compatible chat gateway, which
 * reports the entities it mentions and the directed references between them.
 * The results land in two scratch tables (`proto_entities`, `proto_relations`)
 * beside the corpus; no product table or product code path is touched.
 *
 * Prompt and completion tokens are counted so the benchmark can report
 * extraction cost per 1000 pages, as decision D-06 requires.
 *
 * Configuration comes from the environment so no deployment detail is baked
 * into the repository:
 *
 *   GRAPH_EVAL_DATABASE_URL  Postgres DSN of the eval database (required)
 *   GRAPH_LLM_BASE_URL       chat-completions base URL (required)
 *   GRAPH_LLM_MODEL          model used for extraction (required)
 *   GRAPH_LLM_API_KEY        optional bearer token
 *
 *   bun run scripts/eval/graph-extract.ts [--concurrency 4] \
 *     [--corpus-pages 66] [--out report.json]
 */

import { parseArgs } from "node:util";
import { SQL } from "bun";

type EntityKind = "document" | "section" | "term" | "role";
type EdgeType =
	| "references_section"
	| "references_term"
	| "references_matrix_row";

interface ExtractedEntity {
	name: string;
	kind: EntityKind;
}

export interface ExtractedEdge {
	from: string;
	to: string;
	type: EdgeType;
	/** Exact title of the referenced document, for cross-document edges. */
	to_document?: string;
}

interface Extraction {
	entities: ExtractedEntity[];
	edges: ExtractedEdge[];
}

interface ChunkRow {
	reference: string;
	base_ref: string;
	title: string | null;
	page_start: number | null;
	page_end: number | null;
	content: string;
}

interface Usage {
	prompt_tokens: number;
	completion_tokens: number;
}

interface ExtractReport {
	chunks: number;
	failures: number;
	entities: number;
	relations: number;
	promptTokens: number;
	completionTokens: number;
	corpusPages: number;
	tokensPer1000Pages: number;
}

const ENTITY_KINDS = ["document", "section", "term", "role"] as const;
const EDGE_TYPES = [
	"references_section",
	"references_term",
	"references_matrix_row",
] as const;

/** Case-insensitive, whitespace-insensitive entity key. */
const norm = (value: string): string =>
	value.trim().toLowerCase().replace(/\s+/g, " ");

const SYSTEM_PROMPT = [
	"You extract entities and directed references from one chunk of a synthetic",
	"German process-documentation corpus. Reply with JSON only, no prose:",
	'{"entities":[{"name":string,"kind":"document"|"section"|"term"|"role"}],',
	'"edges":[{"from":string,"to":string,',
	'"type":"references_section"|"references_term"|"references_matrix_row",',
	'"to_document":string (optional)}]}',
	"Rules:",
	'- A "section" name is the section heading inside the chunk, e.g. "Abschnitt 3".',
	'- A "term" name is a glossary term the chunk defines or refers to.',
	'- A "role" name is a responsibility-matrix role the chunk names.',
	"- A document entity is the full document title when the chunk names one.",
	"- An edge means the source entity explicitly refers to the target entity.",
	"- When an edge points at a section of ANOTHER document, set to_document to",
	"  that document's exact title; omit it for references inside this document.",
	"- Never invent entities or references the text does not state.",
].join("\n");

function isEntityKind(value: unknown): value is EntityKind {
	return (
		typeof value === "string" &&
		(ENTITY_KINDS as readonly string[]).includes(value)
	);
}

function isEdgeType(value: unknown): value is EdgeType {
	return (
		typeof value === "string" &&
		(EDGE_TYPES as readonly string[]).includes(value)
	);
}

/** Parse the gateway reply into an Extraction, or undefined when malformed. */
export function parseExtraction(content: string): Extraction | undefined {
	const trimmed = content
		.trim()
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/```\s*$/, "");
	let raw: unknown;
	try {
		raw = JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	if (typeof raw !== "object" || raw === null) return undefined;
	const obj = raw as Record<string, unknown>;
	if (!Array.isArray(obj.entities) || !Array.isArray(obj.edges)) {
		return undefined;
	}
	const entities: ExtractedEntity[] = [];
	for (const item of obj.entities) {
		if (typeof item !== "object" || item === null) continue;
		const rec = item as Record<string, unknown>;
		if (typeof rec.name !== "string" || !isEntityKind(rec.kind)) continue;
		if (rec.name.trim() === "") continue;
		entities.push({ name: rec.name.trim(), kind: rec.kind });
	}
	const edges: ExtractedEdge[] = [];
	for (const item of obj.edges) {
		if (typeof item !== "object" || item === null) continue;
		const rec = item as Record<string, unknown>;
		if (
			typeof rec.from !== "string" ||
			typeof rec.to !== "string" ||
			!isEdgeType(rec.type)
		) {
			continue;
		}
		edges.push({
			from: rec.from.trim(),
			to: rec.to.trim(),
			type: rec.type,
			...(typeof rec.to_document === "string" &&
			rec.to_document.trim() !== ""
				? { to_document: rec.to_document.trim() }
				: {}),
		});
	}
	return { entities, edges };
}

/**
 * Scope of an entity occurrence: sections are document-local, everything else
 * (terms, roles, document titles) is corpus-global. Two occurrences with the
 * same (name, scope) are the same graph node.
 */
export function entityScope(
	kind: EntityKind,
	docBase: string,
): string {
	return kind === "section" ? docBase : "";
}

/** Resolve the document base a cross-document edge points at. */
export function edgeTargetBase(
	edge: ExtractedEdge,
	kindByName: Map<string, EntityKind>,
	docBase: string,
	titleToBase: Map<string, string>,
): string {
	const toKind = kindByName.get(norm(edge.to));
	if (toKind !== "section") return "";
	if (edge.to_document === undefined) return docBase;
	return titleToBase.get(norm(edge.to_document)) ?? docBase;
}

async function extractChunk(
	url: string,
	model: string,
	apiKey: string | undefined,
	chunk: ChunkRow,
): Promise<{ extraction?: Extraction; usage: Usage }> {
	const total: Usage = { prompt_tokens: 0, completion_tokens: 0 };
	const user = `Document: ${chunk.title ?? chunk.base_ref}\n\n${chunk.content}`;
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const response = await fetch(`${url}/chat/completions`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					...(apiKey !== undefined
						? { Authorization: `Bearer ${apiKey}` }
						: {}),
				},
				body: JSON.stringify({
					model,
					messages: [
						{ role: "system", content: SYSTEM_PROMPT },
						{ role: "user", content: user },
					],
					temperature: 0,
					max_tokens: 8192,
					response_format: { type: "json_object" },
				}),
			});
			if (!response.ok) {
				if (attempt === 1) return { usage: total };
				continue;
			}
			const body = (await response.json()) as {
				choices?: { message?: { content?: string } }[];
				usage?: Usage;
			};
			if (body.usage !== undefined) {
				total.prompt_tokens += body.usage.prompt_tokens;
				total.completion_tokens += body.usage.completion_tokens;
			}
			const content = body.choices?.[0]?.message?.content;
			const extraction =
				content === undefined ? undefined : parseExtraction(content);
			if (extraction !== undefined) return { extraction, usage: total };
		} catch {
			if (attempt === 1) return { usage: total };
		}
	}
	return { usage: total };
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			concurrency: { type: "string", default: "4" },
			"corpus-pages": { type: "string" },
			out: { type: "string" },
		},
	});
	const databaseUrl = process.env.GRAPH_EVAL_DATABASE_URL;
	const gatewayUrl = process.env.GRAPH_LLM_BASE_URL;
	const model = process.env.GRAPH_LLM_MODEL;
	if (
		databaseUrl === undefined ||
		gatewayUrl === undefined ||
		model === undefined
	) {
		throw new Error(
			"GRAPH_EVAL_DATABASE_URL, GRAPH_LLM_BASE_URL and GRAPH_LLM_MODEL are required",
		);
	}
	const apiKey = process.env.GRAPH_LLM_API_KEY;
	const concurrency = Math.max(1, Number(values.concurrency) || 4);

	const sql = new SQL(databaseUrl);
	try {
		await sql.unsafe(`
CREATE TABLE IF NOT EXISTS proto_entities (
  id bigserial PRIMARY KEY,
  chunk_ref text NOT NULL,
  doc_base text NOT NULL,
  page_start int,
  page_end int,
  name text NOT NULL,
  name_norm text NOT NULL,
  kind text NOT NULL
);
CREATE TABLE IF NOT EXISTS proto_relations (
  id bigserial PRIMARY KEY,
  from_norm text NOT NULL,
  from_kind text NOT NULL,
  from_scope text NOT NULL,
  to_norm text NOT NULL,
  to_kind text NOT NULL,
  to_scope text NOT NULL,
  type text NOT NULL
);
CREATE INDEX IF NOT EXISTS proto_entities_norm_idx
  ON proto_entities (name_norm);
CREATE INDEX IF NOT EXISTS proto_relations_from_idx
  ON proto_relations (from_norm, from_scope);
`);
		await sql.unsafe("DELETE FROM proto_relations");
		await sql.unsafe("DELETE FROM proto_entities");

		const rows = (await sql.unsafe(
			`SELECT reference, base_ref, title,
			        (chunk->>'page_start')::int AS page_start,
			        (chunk->>'page_end')::int AS page_end,
			        content
			   FROM vc_multihop
			  ORDER BY base_ref,
			           (chunk->>'page_start')::int NULLS LAST,
			           reference`,
		)) as unknown as ChunkRow[];

		const titleRows = (await sql.unsafe(
			`SELECT DISTINCT ON (base_ref) base_ref, title
			   FROM vc_multihop
			  WHERE title IS NOT NULL
			  ORDER BY base_ref`,
		)) as unknown as { base_ref: string; title: string }[];
		const titleToBase = new Map(
			titleRows.map((row) => [norm(row.title), row.base_ref]),
		);

		let promptTokens = 0;
		let completionTokens = 0;
		let failures = 0;
		let entityCount = 0;
		let relationCount = 0;

		for (let start = 0; start < rows.length; start += concurrency) {
			const batch = rows.slice(start, start + concurrency);
			const results = await Promise.all(
				batch.map((chunk) =>
					extractChunk(gatewayUrl, model, apiKey, chunk),
				),
			);
			for (const [index, result] of results.entries()) {
				const chunk = batch[index];
				if (chunk === undefined) continue;
				// Failed attempts still billed tokens; count them before the
				// failure check so the cost figure is honest.
				promptTokens += result.usage.prompt_tokens;
				completionTokens += result.usage.completion_tokens;
				if (result.extraction === undefined) {
					failures++;
					continue;
				}
				const kindByName = new Map<string, EntityKind>();
				const seen = new Set<string>();
				for (const entity of result.extraction.entities) {
					const key = `${norm(entity.name)}\u0000${entity.kind}`;
					if (seen.has(key)) continue;
					seen.add(key);
					kindByName.set(norm(entity.name), entity.kind);
					await sql.unsafe(
						`INSERT INTO proto_entities
						   (chunk_ref, doc_base, page_start, page_end,
						    name, name_norm, kind)
						 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
						[
							chunk.reference,
							chunk.base_ref,
							chunk.page_start,
							chunk.page_end,
							entity.name,
							norm(entity.name),
							entity.kind,
						],
					);
					entityCount++;
				}
				for (const edge of result.extraction.edges) {
					const fromKind = kindByName.get(norm(edge.from));
					const toKind = kindByName.get(norm(edge.to));
					if (fromKind === undefined || toKind === undefined) {
						continue;
					}
					await sql.unsafe(
						`INSERT INTO proto_relations
						   (from_norm, from_kind, from_scope,
						    to_norm, to_kind, to_scope, type)
						 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
						[
							norm(edge.from),
							fromKind,
							entityScope(fromKind, chunk.base_ref),
							norm(edge.to),
							toKind,
							edgeTargetBase(
								edge,
								kindByName,
								chunk.base_ref,
								titleToBase,
							),
							edge.type,
						],
					);
					relationCount++;
				}
			}
			console.error(
				`extracted ${Math.min(start + concurrency, rows.length)}/${rows.length}`,
			);
		}

		const pageRows = (await sql.unsafe(
			`SELECT base_ref,
			        max(coalesce((chunk->>'page_end')::int,
			                     (chunk->>'page_start')::int, 0)) AS pages
			   FROM vc_multihop
			  GROUP BY base_ref`,
		)) as unknown as { base_ref: string; pages: number }[];
		const corpusPages =
			values["corpus-pages"] !== undefined
				? Number(values["corpus-pages"])
				: pageRows.reduce((sum, row) => sum + row.pages, 0);
		const totalTokens = promptTokens + completionTokens;
		const report: ExtractReport = {
			chunks: rows.length,
			failures,
			entities: entityCount,
			relations: relationCount,
			promptTokens,
			completionTokens,
			corpusPages,
			tokensPer1000Pages:
				corpusPages > 0
					? Math.round((totalTokens / corpusPages) * 1000)
					: 0,
		};
		const rendered = JSON.stringify(report, null, 2);
		if (values.out !== undefined) {
			await Bun.write(values.out, `${rendered}\n`);
		}
		console.log(rendered);
	} finally {
		await sql.end();
	}
}

if (import.meta.main) {
	await main();
}
