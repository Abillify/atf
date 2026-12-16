// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { quantile, runLoad, summarize, usageFromJson } from "./run.ts";

function sse(chunks: unknown[]): string {
	return (
		chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n"
	);
}

/**
 * Streaming mock on port 0: answers with two content chunks and a usage chunk,
 * and fails every request whose counter hits `failEvery` (0 = never).
 */
function startMock(opts: { failEvery?: number; delayMs?: number } = {}) {
	let count = 0;
	const seenAuth: string[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			seenAuth.push(req.headers.get("authorization") ?? "");
			count += 1;
			const failEvery = opts.failEvery ?? 0;
			if (failEvery > 0 && count % failEvery === 0)
				return Response.json({ error: "boom" }, { status: 503 });
			if (opts.delayMs !== undefined) await Bun.sleep(opts.delayMs);
			const body = sse([
				{ choices: [{ delta: { role: "assistant", content: "Hel" } }] },
				{ choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] },
				{ usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } },
			]);
			return new Response(body, { headers: { "content-type": "text/event-stream" } });
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, seenAuth, stop: () => server.stop() };
}

describe("load report", () => {
	test("quantiles", () => {
		expect(quantile([3, 1, 2, 4], 0.5)).toBe(2);
		expect(quantile([1, 2, 3, 4], 0.99)).toBe(4);
		expect(quantile([], 0.5)).toBeNull();
	});

	test("usageFromJson reads total_tokens only when present", () => {
		expect(usageFromJson({ usage: { total_tokens: 12 } })).toBe(12);
		expect(usageFromJson({ usage: {} })).toBeNull();
		expect(usageFromJson(null)).toBeNull();
	});

	test("summarize counts errors, rates and token totals", () => {
		const report = summarize(
			[
				{ latencyMs: 10, firstTokenMs: 4, ok: true, totalTokens: 9 },
				{ latencyMs: 20, firstTokenMs: 5, ok: true, totalTokens: null },
				{ latencyMs: 3, firstTokenMs: null, ok: false, totalTokens: null, error: "HTTP 503" },
			],
			{
				label: "t",
				server: "http://x.test",
				model: "flow",
				rps: 10,
				duration_s: 1,
				concurrency: 2,
				scheduled: 3,
				dropped: 0,
			},
		);
		expect(report.requests).toEqual({
			scheduled: 3,
			dropped: 0,
			total: 3,
			ok: 2,
			failed: 1,
			error_rate: 1 / 3,
		});
		expect(report.tokens).toEqual({ total: 9, reported: 1 });
		expect(report.errors).toEqual({ "HTTP 503": 1 });
		expect(report.latency_ms.p50).toBe(10);
	});
});

describe("runLoad against a streaming mock", () => {
	test("collects latencies, first-token times and tokens", async () => {
		const mock = startMock();
		try {
			const { report, samples } = await runLoad({
				server: mock.url,
				model: "test-flow",
				rps: 50,
				durationS: 0.2,
				concurrency: 4,
			});
			expect(samples.length).toBeGreaterThan(3);
			expect(report.requests.failed).toBe(0);
			expect(report.requests.error_rate).toBe(0);
			expect(report.tokens.reported).toBe(report.requests.ok);
			expect(report.tokens.total).toBe(9 * report.requests.ok);
			expect(report.latency_ms.p95).toBeGreaterThan(0);
			expect(report.first_token_ms.p50).toBeGreaterThan(0);
		} finally {
			mock.stop();
		}
	});

	test("a failing route shows up in the error rate, not as a zero-latency ok", async () => {
		const mock = startMock({ failEvery: 2 });
		try {
			const { report } = await runLoad({
				server: mock.url,
				model: "test-flow",
				rps: 50,
				durationS: 0.2,
				concurrency: 2,
			});
			expect(report.requests.failed).toBeGreaterThan(0);
			expect(report.requests.error_rate).toBeGreaterThan(0);
			expect(report.errors["HTTP 503"]).toBe(report.requests.failed);
		} finally {
			mock.stop();
		}
	});

	test("the concurrency cap drops ticks instead of queueing them", async () => {
		// One in-flight slot, every response takes ~80 ms, schedule is 100 rps:
		// almost every tick must be dropped, and the run must still stop on time.
		const mock = startMock({ delayMs: 80 });
		try {
			const started = performance.now();
			const { report } = await runLoad({
				server: mock.url,
				model: "test-flow",
				rps: 100,
				durationS: 0.2,
				concurrency: 1,
			});
			expect(performance.now() - started).toBeLessThan(1500);
			expect(report.requests.dropped).toBeGreaterThan(report.requests.total);
			expect(report.requests.total).toBeGreaterThanOrEqual(1);
		} finally {
			mock.stop();
		}
	});

	test("the bearer token is sent but never lands in the report", async () => {
		const mock = startMock();
		try {
			const { report } = await runLoad({
				server: mock.url,
				token: "secret-token-value",
				model: "test-flow",
				rps: 50,
				durationS: 0.05,
				concurrency: 2,
			});
			expect(mock.seenAuth).toContain("Bearer secret-token-value");
			expect(JSON.stringify(report)).not.toContain("secret-token-value");
		} finally {
			mock.stop();
		}
	});

	test("CLI writes the JSON report to --out and fails without --model", async () => {
		const dir = await mkdtemp(join(tmpdir(), "atf-load-cli-"));
		const script = join(import.meta.dir, "run.ts");
		const missing = Bun.spawn(["bun", "run", script], { stdout: "pipe", stderr: "pipe" });
		const missingExit = await missing.exited;
		expect(missingExit).toBe(1);
		expect(await new Response(missing.stderr).text()).toContain("--model");

		const mock = startMock();
		try {
			const proc = Bun.spawn(
				[
					"bun", "run", script,
					"--server", mock.url,
					"--model", "test-flow",
					"--rps", "50",
					"--duration", "0.1",
					"--out", join(dir, "load"),
					"--label", "smoke",
				],
				{ stdout: "pipe", stderr: "pipe" },
			);
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			expect(stderr).toBe("");
			expect(exitCode).toBe(0);
			const written = JSON.parse(await readFile(join(dir, "load.smoke.json"), "utf8")) as {
				label: string;
				requests: { ok: number };
			};
			expect(written.label).toBe("smoke");
			expect(written.requests.ok).toBeGreaterThan(0);
			expect(stdout).toContain("report written to");
		} finally {
			mock.stop();
		}
	});
});
