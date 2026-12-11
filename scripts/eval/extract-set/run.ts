// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Sends the documents of `build.ts` through a running Extract, one after the
 * other, and saves the page records for `extract-quality.ts`. Process diagrams
 * are scored here, because a quality set has no place for them.
 *
 *   bun run scripts/eval/extract-set/run.ts --base-url http://127.0.0.1:3004 \
 *     --token <t> --database-url <url> [--out reports/extract-set/<model>]
 *   bun run eval:extract-quality -- --set scripts/eval/extract-set/out/scan \
 *     --produced reports/extract-set/<model>/scan
 *
 * Extract's database is where the finished records are read. Each document is
 * a new job; nothing has to be indexed, so Extract needs no Search.
 */

import { SQL } from "bun";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { bpmnRecall } from "../extraction-metrics.ts";
import { DIAGRAMS, LAW_FURNITURE } from "./build.ts";

const { values } = parseArgs({
	options: {
		"base-url": { type: "string", default: "http://127.0.0.1:3004" },
		token: { type: "string" },
		"database-url": { type: "string" },
		out: { type: "string", default: "reports/extract-set/run" },
		variants: { type: "string", default: "digital,scan" },
		only: { type: "string" },
	},
});
if (values["database-url"] === undefined) throw new Error("--database-url is required");
const sql = new SQL(values["database-url"]);
const headers = { ...(values.token !== undefined ? { authorization: `Bearer ${values.token}` } : {}) };

async function call(path: string, init: RequestInit): Promise<{ body: Record<string, unknown>; headers: Headers }> {
	const res = await fetch(`${values["base-url"]}${path}`, { ...init, headers: { ...headers, ...(init.headers as Record<string, string>) } });
	const text = await res.text();
	if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
	return { body: text === "" ? {} : JSON.parse(text), headers: res.headers };
}
const json = { "content-type": "application/json" };

interface Graph {
	nodes: { id: string; label: string }[];
	edges: { from: string; to: string }[];
}

/** Every process transcription in the records, however deep it sits. */
function graphs(value: unknown): Graph[] {
	if (Array.isArray(value)) return value.flatMap(graphs);
	if (typeof value !== "object" || value === null) return [];
	const v = value as Record<string, unknown>;
	if (v.format === "process") return [v as unknown as Graph];
	return Object.values(v).flatMap(graphs);
}

for (const variant of values.variants.split(",")) {
	const dir = resolve(import.meta.dir, "out", variant);
	const out = `${values.out}/${variant}`;
	await mkdir(out, { recursive: true });
	const { cases } = (await Bun.file(`${dir}/manifest.json`).json()) as { cases: { id: string }[] };
	const summary: object[] = [];
	for (const { id } of cases) {
		if (values.only !== undefined && !values.only.split(",").includes(id)) continue;
		const bytes = await Bun.file(`${dir}/${id}.pdf`).bytes();
		const reference = `extract-set/${variant}/${id}-${Date.now()}.pdf`;
		const open = await call("/v2/uploads", { method: "POST", headers: { ...json, "x-reference": reference }, body: JSON.stringify({ reference, size: bytes.length }) });
		const uploadId = String(open.body.upload_id ?? open.body.uploadId);
		await call(`/v2/uploads/${uploadId}`, { method: "PATCH", headers: { "content-type": "application/octet-stream", "upload-offset": "0" }, body: bytes });
		const done = await call(`/v2/uploads/${uploadId}/complete`, { method: "POST", headers: json, body: "{}" });
		const started = Date.now();
		const job = await call("/v2/jobs", { method: "POST", headers: json, body: JSON.stringify({ reference, sourceSha256: done.body.sha256, filename: `${id}.pdf`, dedup: "off" }) });
		const jobId = String(job.body.jobId ?? job.body.id);
		let status = "";
		for (;;) {
			await Bun.sleep(1000);
			status = String((await call(`/v2/jobs/${jobId}`, {})).body.status);
			if (["completed", "failed", "paused", "cancelled"].includes(status)) break;
			const [{ n } = { n: 0 }] = (await sql`SELECT count(*)::int AS n FROM extract.emit_outbox WHERE job_id = ${jobId}`) as { n: number }[];
			if (status === "emitting" && n > 0) break;
			if (Date.now() - started > 30 * 60_000) throw new Error(`${id}: still ${status} after 30 minutes`);
		}
		const seconds = (Date.now() - started) / 1000;
		const rows = (await sql`SELECT payload->'record' AS record FROM extract.emit_outbox WHERE job_id = ${jobId} ORDER BY page_from`) as { record: unknown }[];
		const records = rows.map((r) => (typeof r.record === "string" ? JSON.parse(r.record) : r.record)) as ({ type?: string; blocks?: { text?: string }[]; warnings?: unknown } | null)[];
		for (const r of records) if (id === "bdsg" && r?.blocks !== undefined) r.blocks = r.blocks.filter((b) => !LAW_FURNITURE.test((b.text ?? "").trim()));
		await Bun.write(`${out}/${id}.ndjson`, records.filter((r) => r !== null).map((r) => JSON.stringify(r)).join("\n") + "\n");
		const diagram = DIAGRAMS.find((d) => d.id === id);
		const found = graphs(records);
		const line = {
			id,
			status,
			seconds,
			pages: records.filter((r) => r?.type === "page").length,
			...(diagram !== undefined
				? { process: bpmnRecall(diagram.nodes.map((n) => ({ ...n, id: `expected-${n.id}` })), diagram.edges.map((e) => ({ from: `expected-${e.from}`, to: `expected-${e.to}` })), { nodes: found.flatMap((g) => g.nodes), edges: found.flatMap((g) => g.edges) }), producedNodes: found.flatMap((g) => g.nodes).length, producedEdges: found.flatMap((g) => g.edges).length }
				: {}),
		};
		summary.push(line);
		console.log(variant, JSON.stringify(line));
	}
	await Bun.write(`${out}/summary.json`, `${JSON.stringify(summary, null, 2)}\n`);
}
await sql.end();
