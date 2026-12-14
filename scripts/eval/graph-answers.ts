// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS-19 (T04): answer-level A/B between the captured hybrid+rerank hits and
 * the same list fused with the graph leg. Both arms ask the SAME question with
 * the SAME prompt and the same numbered-context shape — only the passages
 * differ — so the delta measures the retrieval leg, not the flow. Replies are
 * scored with the shared answer metrics (`scoreAnswers`), broken down per
 * question group.
 *
 * This is a measurement rig under `scripts/eval/`, not product code.
 * Configuration comes from the environment:
 *
 *   GRAPH_EVAL_DATABASE_URL  Postgres DSN of the eval database (required)
 *   GRAPH_LLM_BASE_URL       chat-completions base URL (required)
 *   GRAPH_LLM_MODEL          answer model (required)
 *   GRAPH_LLM_API_KEY        optional bearer token
 *
 *   bun run scripts/eval/graph-answers.ts --capture capture.json \
 *     --golden golden.json [--depth 2] [--seed-kinds all|section|...] \
 *     [--concurrency 4] [--out report.json]
 */

import { parseArgs } from "node:util";
import { SQL } from "bun";
import {
	type AnswerScore,
	quantile,
	type Reply,
	scoreAnswers,
} from "./answers.ts";
import { type GoldenSet, loadGoldenSet } from "./golden-set.ts";
import {
	expandGraph,
	findSeeds,
	fuseRrfEntries,
	type ProtoEntityRow,
} from "./graph-retrieval.ts";
import type { SearchHit } from "./retrieval.ts";

interface GroupAnswerScore extends AnswerScore {
	group: string;
}

interface AnswersReport {
	depth: number;
	/** Entity kinds allowed as seeds ("all", or a comma-separated list). */
	seedKinds: string;
	arms: { capture: AnswerScore; fused: AnswerScore };
	byGroup: { capture: GroupAnswerScore[]; fused: GroupAnswerScore[] };
	p50TotalMs: { capture: number | null; fused: number | null };
	p95TotalMs: { capture: number | null; fused: number | null };
}

interface ContentRow {
	reference: string;
	base_ref: string;
	title: string | null;
	content: string;
}

interface Passage {
	text: string;
	documentId: string;
	title: string;
}

const SYSTEM_PROMPT = [
	"Du beantwortest Fragen ausschliesslich anhand der nummerierten Textstellen.",
	"Belege jede Aussage mit der Nummer der Textstelle, z. B. [2].",
	"Wenn die Textstellen die Antwort nicht hergeben, antworte genau: NO_ANSWER",
].join("\n");

/** Ask the gateway one question with numbered context passages. */
async function ask(
	url: string,
	model: string,
	apiKey: string | undefined,
	question: string,
	passages: readonly Passage[],
): Promise<{ text: string; totalMs: number; error?: string }> {
	const started = performance.now();
	const user = `${passages
		.map((p, i) => `[${i + 1}] ${p.text}`)
		.join("\n\n")}\n\nFrage: ${question}`;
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
			}),
		});
		const body = (await response.json()) as {
			choices?: { message?: { content?: string } }[];
		};
		return {
			text: body.choices?.[0]?.message?.content ?? "",
			totalMs: performance.now() - started,
		};
	} catch (error) {
		return {
			text: "",
			totalMs: performance.now() - started,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

function toReply(
	id: string,
	asked: { text: string; totalMs: number; error?: string },
	passages: readonly Passage[],
): Reply {
	return {
		id,
		text: asked.text,
		sources: passages.map((p, i) => ({
			index: i + 1,
			document_id: p.documentId,
			title: p.title,
		})),
		status: asked.error === undefined ? 200 : 0,
		firstTokenMs: null,
		totalMs: Math.round(asked.totalMs),
		...(asked.error !== undefined ? { error: asked.error } : {}),
	};
}

function groupOf(id: string): string {
	return /^q-([a-z])/.exec(id)?.[1] ?? "?";
}

function byGroup(set: GoldenSet, replies: Reply[]): GroupAnswerScore[] {
	const groups = new Map<string, Reply[]>();
	for (const reply of replies) {
		const list = groups.get(groupOf(reply.id));
		if (list === undefined) groups.set(groupOf(reply.id), [reply]);
		else list.push(reply);
	}
	return [...groups.entries()]
		.sort((a, b) => (a[0] < b[0] ? -1 : 1))
		.map(([group, list]) => ({ group, ...scoreAnswers(set, list) }));
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			capture: { type: "string" },
			golden: { type: "string" },
			depth: { type: "string", default: "2" },
			"seed-kinds": { type: "string", default: "all" },
			concurrency: { type: "string", default: "4" },
			out: { type: "string" },
		},
	});
	if (values.capture === undefined || values.golden === undefined) {
		throw new Error("--capture and --golden are required");
	}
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
	const depth = Math.max(1, Number(values.depth) || 2);
	const seedKindsArg = values["seed-kinds"] ?? "all";
	const seedKinds =
		seedKindsArg === "all"
			? undefined
			: new Set(
					seedKindsArg
						.split(",")
						.map((kind) => kind.trim())
						.filter((kind) => kind.length > 0),
				);
	const concurrency = Math.max(1, Number(values.concurrency) || 4);

	const set: GoldenSet = await loadGoldenSet(values.golden);
	const capture = (await Bun.file(values.capture).json()) as Record<
		string,
		SearchHit[]
	>;
	const titleOfBase = new Map(
		set.documents.map((doc) => [doc.reference, doc.title]),
	);

	const sql = new SQL(databaseUrl);
	try {
		const entityRows = (await sql.unsafe(
			`SELECT DISTINCT name_norm, kind, doc_base,
			        page_start, page_end, chunk_ref
			   FROM proto_entities`,
		)) as unknown as ProtoEntityRow[];
		const baseTitleRows = (await sql.unsafe(
			`SELECT DISTINCT ON (base_ref) base_ref, title
			   FROM vc_multihop
			  WHERE title IS NOT NULL
			  ORDER BY base_ref`,
		)) as unknown as { base_ref: string; title: string }[];
		const dbTitleOfBase = new Map(
			baseTitleRows.map((row) => [
				row.base_ref,
				row.title.toLowerCase().replace(/\s+/g, " ").trim(),
			]),
		);
		const contentByRef = new Map(
			(
				(await sql.unsafe(
					`SELECT reference, base_ref, title, content FROM vc_multihop`,
				)) as unknown as ContentRow[]
			).map((row) => [row.reference, row]),
		);

		const passagesFor = (refs: readonly string[]): Passage[] =>
			refs
				.map((ref) => contentByRef.get(ref))
				.filter((row): row is ContentRow => row !== undefined)
				.map((row) => ({
					text: row.content,
					documentId: row.base_ref,
					title:
						titleOfBase.get(row.base_ref) ?? row.title ?? row.base_ref,
				}));

		const captureReplies: Reply[] = [];
		const fusedReplies: Reply[] = [];
		const captureTimes: number[] = [];
		const fusedTimes: number[] = [];

		for (let start = 0; start < set.questions.length; start += concurrency) {
			const batch = set.questions.slice(start, start + concurrency);
			const arms = await Promise.all(
				batch.map(async (question) => {
					const hits = capture[question.id] ?? [];
					const seeds = findSeeds(
						question.question,
						entityRows,
						dbTitleOfBase,
						seedKinds,
					);
					const graph = await expandGraph(sql, seeds, depth);
					const capturePassages = passagesFor(
						hits.map((hit) => hit.reference),
					);
					const fusedPassages = passagesFor(
						fuseRrfEntries(hits, graph).map((entry) => entry.reference),
					);
					const [captureAsked, fusedAsked] = await Promise.all([
						ask(
							gatewayUrl,
							model,
							apiKey,
							question.question,
							capturePassages,
						),
						ask(
							gatewayUrl,
							model,
							apiKey,
							question.question,
							fusedPassages,
						),
					]);
					return {
						capture: toReply(question.id, captureAsked, capturePassages),
						fused: toReply(question.id, fusedAsked, fusedPassages),
					};
				}),
			);
			for (const arm of arms) {
				captureReplies.push(arm.capture);
				fusedReplies.push(arm.fused);
				captureTimes.push(arm.capture.totalMs);
				fusedTimes.push(arm.fused.totalMs);
			}
			console.error(
				`answered ${Math.min(start + concurrency, set.questions.length)}/${set.questions.length}`,
			);
		}

		const report: AnswersReport = {
			depth,
			seedKinds: seedKindsArg,
			arms: {
				capture: scoreAnswers(set, captureReplies),
				fused: scoreAnswers(set, fusedReplies),
			},
			byGroup: {
				capture: byGroup(set, captureReplies),
				fused: byGroup(set, fusedReplies),
			},
			p50TotalMs: {
				capture: quantile(captureTimes, 0.5),
				fused: quantile(fusedTimes, 0.5),
			},
			p95TotalMs: {
				capture: quantile(captureTimes, 0.95),
				fused: quantile(fusedTimes, 0.95),
			},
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
