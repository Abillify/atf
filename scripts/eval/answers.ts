// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Asks a running Runtime the questions of a golden set and scores what comes
 * back, without a judge model: did it answer a question that has an answer and
 * decline one that has none, and does it cite the right document? With
 * `--concurrency` it is the load test: throughput, latency, time to the first
 * token, errors.
 *
 *   bun run scripts/eval/answers.ts --fixture <json> --model <flow> \
 *     [--base-url http://127.0.0.1:3000] [--token <t>] [--concurrency 1] [--repeat 1] \
 *     [--out <prefix>] [--label run]
 *
 * Writes `<out>.<label>.json` (score + load report), `<out>.<label>.replies.json`
 * (every reply) and `<out>.<label>.answers.json` — the `{ "<id>": "<answer>" }`
 * map `groundedness.ts --answers` reads, so a live run here feeds groundedness
 * scoring without a second pass over the replies (ADR 0074, WS20-T10).
 *
 * The flow must reply `NO_ANSWER` when it cannot answer and cite as `[1]`
 * (`scripts/eval/docs-set/flows/docs-answers.yaml`).
 */

import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { type GoldenSet, loadGoldenSet } from "./golden-set.ts";

interface Source {
	index?: number;
	title?: string;
	url?: string;
	document_id?: string;
}

export interface Reply {
	id: string;
	text: string;
	sources: Source[];
	status: number;
	firstTokenMs: number | null;
	totalMs: number;
	error?: string;
}

export interface AnswerScore {
	asked: number;
	failed: number;
	/** Answerable questions that got an answer. */
	answeredRate: number | null;
	/** Answered, answerable questions that cite the right document. */
	rightSourceRate: number | null;
	/** … and cite nothing at all. */
	uncitedRate: number | null;
	/** Unanswerable questions that were declined. */
	declinedRate: number | null;
}

const rate = (part: number, whole: number): number | null =>
	whole === 0 ? null : part / whole;

export function declined(text: string): boolean {
	return text.trim() === "" || text.includes("NO_ANSWER");
}

/** The documents an answer cites: titles and references of the `[n]` in it. */
export function cited(reply: Pick<Reply, "text" | "sources">): string[] {
	const numbers = new Set(
		[...reply.text.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)].flatMap((m) =>
			(m[1] ?? "").split(",").map(Number),
		),
	);
	return reply.sources
		.filter((s) => s.index !== undefined && numbers.has(s.index))
		.flatMap((s) => [s.document_id, s.url, s.title])
		.filter((s): s is string => s !== undefined && s !== "");
}

export function scoreAnswers(set: GoldenSet, replies: readonly Reply[]): AnswerScore {
	const questions = new Map(set.questions.map((q) => [q.id, q]));
	const documents = new Map(set.documents.map((d) => [d.id, d]));
	const ok = replies.filter((r) => r.error === undefined);
	const answerable = ok.filter((r) => questions.get(r.id)?.abstain !== true);
	const unanswerable = ok.filter((r) => questions.get(r.id)?.abstain === true);
	const answered = answerable.filter((r) => !declined(r.text));
	const right = answered.filter((r) => {
		const doc = documents.get(questions.get(r.id)?.document ?? "");
		if (doc === undefined) return false;
		return cited(r).some((c) => c.includes(doc.reference) || c === doc.title);
	});
	return {
		asked: replies.length,
		failed: replies.length - ok.length,
		answeredRate: rate(answered.length, answerable.length),
		rightSourceRate: rate(right.length, answered.length),
		uncitedRate: rate(answered.filter((r) => cited(r).length === 0).length, answered.length),
		declinedRate: rate(unanswerable.filter((r) => declined(r.text)).length, unanswerable.length),
	};
}

export function quantile(values: readonly number[], q: number): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? null;
}

/**
 * The reply texts keyed by question id — the format `groundedness.ts --answers`
 * expects. Replies that errored are left out on purpose: a failed request must
 * show up as a *missing* answer there, never as an empty one. With `--repeat`
 * the last reply per id wins.
 */
export function answerMap(replies: readonly Reply[]): Record<string, string> {
	const answers: Record<string, string> = {};
	for (const r of replies) if (r.error === undefined) answers[r.id] = r.text;
	return answers;
}

async function ask(
	url: string,
	token: string | undefined,
	model: string,
	id: string,
	question: string,
): Promise<Reply> {
	const started = performance.now();
	const reply: Reply = { id, text: "", sources: [], status: 0, firstTokenMs: null, totalMs: 0 };
	try {
		const response = await fetch(`${url}/v1/chat/completions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}),
			},
			body: JSON.stringify({
				model,
				stream: true,
				messages: [{ role: "user", content: question }],
			}),
		});
		reply.status = response.status;
		if (!response.ok || response.body === null)
			throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
		let buffer = "";
		for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
			buffer += part;
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
				const chunk = JSON.parse(line.slice(6)) as {
					choices?: { delta?: { content?: string }; finish_reason?: string | null }[];
					sources?: (Source & { source?: { name?: string; url?: string }; metadata?: unknown })[];
				};
				for (const s of chunk.sources ?? []) reply.sources.push(s);
				const choice = chunk.choices?.[0];
				if (choice?.finish_reason === "error") throw new Error("the flow failed");
				const text = choice?.delta?.content ?? "";
				if (text !== "") reply.firstTokenMs ??= performance.now() - started;
				reply.text += text;
			}
		}
	} catch (err) {
		reply.error = err instanceof Error ? err.message : String(err);
	}
	reply.totalMs = performance.now() - started;
	return reply;
}

async function main(): Promise<void> {
	const { values: args } = parseArgs({
		options: {
			fixture: { type: "string" },
			model: { type: "string" },
			"base-url": { type: "string", default: "http://127.0.0.1:3000" },
			token: { type: "string" },
			concurrency: { type: "string", default: "1" },
			repeat: { type: "string", default: "1" },
			out: { type: "string", default: "reports/answers" },
			label: { type: "string", default: "run" },
		},
	});
	if (args.fixture === undefined || args.model === undefined)
		throw new Error("--fixture and --model are required");
	const set = await loadGoldenSet(args.fixture);
	const model = args.model;
	const queue = Array.from({ length: Number(args.repeat) }, () => set.questions).flat();
	const replies: Reply[] = [];
	const started = performance.now();
	const concurrency = Math.max(1, Number(args.concurrency));
	let next = 0;
	await Promise.all(
		Array.from({ length: concurrency }, async () => {
			for (let q = queue[next++]; q !== undefined; q = queue[next++])
				replies.push(await ask(args["base-url"].replace(/\/$/, ""), args.token, model, q.id, q.question));
		}),
	);
	const seconds = (performance.now() - started) / 1000;
	const ok = replies.filter((r) => r.error === undefined);
	const times = ok.map((r) => r.totalMs);
	const first = ok.flatMap((r) => (r.firstTokenMs === null ? [] : [r.firstTokenMs]));
	const report = {
		label: args.label,
		generated_at: new Date().toISOString(),
		fixture: set.version,
		model,
		concurrency,
		score: scoreAnswers(set, replies),
		load: {
			seconds,
			perSecond: ok.length / seconds,
			totalMs: { p50: quantile(times, 0.5), p95: quantile(times, 0.95), p99: quantile(times, 0.99) },
			firstTokenMs: { p50: quantile(first, 0.5), p95: quantile(first, 0.95) },
			errors: Object.fromEntries(
				[...Map.groupBy(replies.filter((r) => r.error !== undefined), (r) => r.error ?? "")].map(
					([message, list]) => [message, list.length],
				),
			),
		},
	};
	await mkdir(dirname(args.out), { recursive: true });
	await Bun.write(`${args.out}.${args.label}.json`, `${JSON.stringify(report, null, "\t")}\n`);
	await Bun.write(`${args.out}.${args.label}.replies.json`, `${JSON.stringify(replies, null, "\t")}\n`);
	await Bun.write(`${args.out}.${args.label}.answers.json`, `${JSON.stringify(answerMap(replies), null, "\t")}\n`);
	console.log(JSON.stringify(report, null, 2));
}

if (import.meta.main) await main();
