// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Open-loop load runner for a running Runtime (ADR 0074, WS20-T11): fires
 * `POST /v1/chat/completions` at a fixed rate for a fixed duration, bounded by
 * a concurrency cap, and writes p50/p95/p99 latency, the error rate and the
 * token totals as JSON under `reports/load/` (gitignored).
 *
 *   bun run scripts/load/run.ts --server http://127.0.0.1:3000 --model <flowId> \
 *     [--rps 1] [--duration 10] [--concurrency 8] [--token <t>] \
 *     [--out reports/load/load] [--label run]
 *
 * Open loop means the schedule does not wait for slow responses: if the
 * concurrency cap is saturated at a tick, that request is counted as
 * `dropped` instead of shifting the schedule — a closed-loop runner would hide
 * exactly the latency blow-up a load test is for. The auth token is never
 * written to the report or the log. Token totals come from the `usage` field
 * when the server reports one (the request asks for it via
 * `stream_options.include_usage`); requests without a usage report are counted
 * separately so a zero total is never mistaken for a measurement.
 *
 * Against the quickstart model mock this is a function test of the runner and
 * the multi-replica compose stack (`deploy/examples/compose.load.yaml`), not a
 * measurement — real numbers need real models (docs/BENCHMARKS.md).
 */

import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";

export interface Sample {
	/** Wall-clock latency from request start to last streamed byte. */
	latencyMs: number;
	/** Time to the first streamed content chunk, null if none arrived. */
	firstTokenMs: number | null;
	ok: boolean;
	/** `usage.total_tokens` when the server reported one. */
	totalTokens: number | null;
	error?: string;
}

export interface LoadReport {
	label: string;
	generated_at: string;
	server: string;
	model: string;
	rps: number;
	duration_s: number;
	concurrency: number;
	requests: {
		scheduled: number;
		/** Ticks where the concurrency cap was saturated; no request fired. */
		dropped: number;
		total: number;
		ok: number;
		failed: number;
		error_rate: number;
	};
	latency_ms: { p50: number | null; p95: number | null; p99: number | null };
	first_token_ms: { p50: number | null; p95: number | null };
	tokens: {
		total: number;
		/** Requests whose response carried a usage report. */
		reported: number;
	};
	errors: Record<string, number>;
}

export function quantile(values: readonly number[], q: number): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? null;
}

/** Deterministic aggregation of samples into the report body (no I/O). */
export function summarize(
	samples: readonly Sample[],
	meta: Pick<LoadReport, "label" | "server" | "model" | "rps" | "duration_s" | "concurrency"> & {
		scheduled: number;
		dropped: number;
	},
): LoadReport {
	const ok = samples.filter((s) => s.ok);
	const failed = samples.filter((s) => s.ok !== true);
	const withUsage = samples.filter((s) => s.totalTokens !== null);
	const first = ok.flatMap((s) => (s.firstTokenMs === null ? [] : [s.firstTokenMs]));
	return {
		...meta,
		generated_at: new Date().toISOString(),
		requests: {
			scheduled: meta.scheduled,
			dropped: meta.dropped,
			total: samples.length,
			ok: ok.length,
			failed: failed.length,
			error_rate: samples.length === 0 ? 0 : failed.length / samples.length,
		},
		latency_ms: {
			p50: quantile(ok.map((s) => s.latencyMs), 0.5),
			p95: quantile(ok.map((s) => s.latencyMs), 0.95),
			p99: quantile(ok.map((s) => s.latencyMs), 0.99),
		},
		first_token_ms: { p50: quantile(first, 0.5), p95: quantile(first, 0.95) },
		tokens: {
			total: withUsage.reduce((sum, s) => sum + (s.totalTokens ?? 0), 0),
			reported: withUsage.length,
		},
		errors: Object.fromEntries(
			[...Map.groupBy(failed, (s) => s.error ?? "unknown")].map(
				([message, list]) => [message, list.length],
			),
		),
	};
}

/** `usage.total_tokens` from a non-streaming JSON payload, if reported. */
export function usageFromJson(payload: unknown): number | null {
	const usage = (payload as { usage?: { total_tokens?: unknown } })?.usage;
	return typeof usage?.total_tokens === "number" ? usage.total_tokens : null;
}

/**
 * One streamed SSE body into a sample: first-token time, total latency and the
 * usage chunk (`stream_options.include_usage` puts it in a final chunk).
 */
export async function streamSample(
	response: Response,
	started: number,
): Promise<Sample> {
	const sample: Sample = {
		latencyMs: 0,
		firstTokenMs: null,
		ok: false,
		totalTokens: null,
	};
	try {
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
					choices?: { delta?: { content?: string } }[];
					usage?: { total_tokens?: unknown };
				};
				if (typeof chunk.usage?.total_tokens === "number")
					sample.totalTokens = chunk.usage.total_tokens;
				if ((chunk.choices?.[0]?.delta?.content ?? "") !== "")
					sample.firstTokenMs ??= performance.now() - started;
			}
		}
		sample.ok = true;
	} catch (err) {
		sample.error = err instanceof Error ? err.message : String(err);
	}
	sample.latencyMs = performance.now() - started;
	return sample;
}

/** One request; never throws — failures become samples with `error`. */
export async function fire(
	server: string,
	token: string | undefined,
	model: string,
): Promise<Sample> {
	const started = performance.now();
	try {
		const response = await fetch(`${server}/v1/chat/completions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}),
			},
			body: JSON.stringify({
				model,
				stream: true,
				stream_options: { include_usage: true },
				messages: [{ role: "user", content: "load probe" }],
			}),
		});
		const contentType = response.headers.get("content-type") ?? "";
		if (!response.ok || !contentType.includes("event-stream")) {
			const payload = await response.json().catch(() => null);
			const sample = {
				latencyMs: performance.now() - started,
				firstTokenMs: null,
				ok: response.ok,
				totalTokens: usageFromJson(payload),
				...(response.ok ? {} : { error: `HTTP ${response.status}` }),
			};
			return sample;
		}
		return await streamSample(response, started);
	} catch (err) {
		return {
			latencyMs: performance.now() - started,
			firstTokenMs: null,
			ok: false,
			totalTokens: null,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

/**
 * Open-loop schedule: one tick every 1/rps seconds until `durationS` elapsed.
 * A tick with the concurrency cap saturated counts as dropped and is not
 * retried; in-flight requests may finish after the last tick.
 */
export async function runLoad(
	opts: {
		server: string;
		token?: string;
		model: string;
		rps: number;
		durationS: number;
		concurrency: number;
	},
): Promise<{ report: LoadReport; samples: Sample[] }> {
	const samples: Sample[] = [];
	let scheduled = 0;
	let dropped = 0;
	let active = 0;
	const pending: Promise<void>[] = [];
	const intervalMs = 1000 / opts.rps;
	const until = performance.now() + opts.durationS * 1000;
	while (performance.now() < until) {
		scheduled += 1;
		if (active >= opts.concurrency) {
			dropped += 1;
		} else {
			active += 1;
			pending.push(
				fire(opts.server, opts.token, opts.model).then((s) => {
					samples.push(s);
					active -= 1;
				}),
			);
		}
		await Bun.sleep(intervalMs);
	}
	await Promise.all(pending);
	return {
		report: summarize(samples, {
			label: "",
			server: opts.server,
			model: opts.model,
			rps: opts.rps,
			duration_s: opts.durationS,
			concurrency: opts.concurrency,
			scheduled,
			dropped,
		}),
		samples,
	};
}

async function main(): Promise<void> {
	const { values: args } = parseArgs({
		options: {
			server: { type: "string", default: "http://127.0.0.1:3000" },
			model: { type: "string" },
			token: { type: "string" },
			rps: { type: "string", default: "1" },
			duration: { type: "string", default: "10" },
			concurrency: { type: "string", default: "8" },
			out: { type: "string", default: "reports/load/load" },
			label: { type: "string", default: "run" },
		},
	});
	if (args.model === undefined) throw new Error("--model <flowId> is required");
	const server = args.server.replace(/\/$/, "");
	if (!/^https?:\/\//.test(server)) throw new Error("--server must be an http(s) URL");
	const rps = Number(args.rps);
	const durationS = Number(args.duration);
	const concurrency = Math.max(1, Number(args.concurrency));
	if (!(rps > 0) || !(durationS > 0)) throw new Error("--rps and --duration must be > 0");
	const { report } = await runLoad({
		server,
		token: args.token,
		model: args.model,
		rps,
		durationS,
		concurrency,
	});
	report.label = args.label;
	const path = `${args.out}.${args.label}.json`;
	await mkdir(dirname(path), { recursive: true });
	await Bun.write(path, `${JSON.stringify(report, null, "\t")}\n`);
	console.log(JSON.stringify(report, null, 2));
	console.log(`report written to ${path}`);
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
