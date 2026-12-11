// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

// T8.1: two-stage rerank cascade, rerank time budget, and the optional
// `rerank_state` response field. Without the new variables nothing changes.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import {
	createBudgetedRerankerClient,
	createCascadeRerankerClient,
	type RerankResponse,
	type RerankerClient,
} from "../src/reranker-client.js";
import { rerankResultsWithStatus, createSearchHandler } from "../src/handlers/search.js";
import { createSearchV2Handler } from "../src/handlers/search-v2.js";
import { loadConfig } from "../src/index.js";
import type { PostgresClient, SearchResult } from "../src/postgres-client.js";
import type { EmbeddingClient } from "../src/embedding-client.js";

const logger = pino({ level: "silent" });

const docs = (n: number): string[] => Array.from({ length: n }, (_, i) => `doc${i}`);

/** A reranker that scores `doc<k>` with `scoreOf(k)` and records its calls. */
function scorer(scoreOf: (k: number) => number, extra: Partial<RerankResponse & { ok: true }> = {}) {
	const calls: string[][] = [];
	const client: RerankerClient = {
		async rerank(_q, documents) {
			calls.push(documents);
			return {
				ok: true,
				result: documents.map((d, index) => ({ index, score: scoreOf(Number(d.slice(3))) })),
				...extra,
			} as RerankResponse;
		},
	};
	return { client, calls };
}

const failing = (): RerankerClient => ({
	async rerank() {
		return { ok: false, error: { code: "RERANK_UNREACHABLE", message: "down" } };
	},
});

describe("cascade reranker", () => {
	it("scores the first N with the fast stage and passes the best M to the main stage", async () => {
		const fast = scorer((k) => (k % 2 === 0 ? 0.9 - k / 100 : 0.1));
		const main = scorer((k) => 1 - k / 100);
		const c = createCascadeRerankerClient(fast.client, main.client, { topN: 6, topM: 3, logger });
		const out = await c.rerank("q", docs(10));
		expect(fast.calls[0]).toEqual(docs(6));
		// even docs 0, 2, 4 are the best fast scores
		expect(main.calls[0]).toEqual(["doc0", "doc2", "doc4"]);
		expect(out.ok && out.result.map((r) => r.index).sort()).toEqual([0, 2, 4]);
	});

	it("maps the main scores back to indices of the ORIGINAL list and flags the result partial", async () => {
		const fast = scorer((k) => (k === 7 ? 1 : k === 3 ? 0.8 : 0.1));
		const main = scorer((k) => (k === 3 ? 0.99 : 0.5));
		const c = createCascadeRerankerClient(fast.client, main.client, { topN: 10, topM: 2, logger });
		const out = await c.rerank("q", docs(10));
		if (!out.ok) throw new Error("expected ok");
		expect(out.partial).toBe(true);
		expect(out.result).toEqual([
			{ index: 7, score: 0.5 },
			{ index: 3, score: 0.99 },
		]);
	});

	it("skips the fast stage when the list already fits the main stage", async () => {
		const fast = scorer(() => 1);
		const main = scorer(() => 0.5);
		const c = createCascadeRerankerClient(fast.client, main.client, { topN: 100, topM: 5, logger });
		const out = await c.rerank("q", docs(5));
		expect(fast.calls).toHaveLength(0);
		expect(out.ok && out.partial).toBeFalsy();
	});

	it("falls back to the main reranker over ALL documents when the fast stage fails", async () => {
		const main = scorer(() => 0.5);
		const c = createCascadeRerankerClient(failing(), main.client, { topN: 5, topM: 2, logger });
		const out = await c.rerank("q", docs(8));
		expect(main.calls[0]).toEqual(docs(8));
		expect(out.ok && out.result).toHaveLength(8);
	});

	it("falls back the same way when the fast stage returns nothing", async () => {
		const empty: RerankerClient = { rerank: async () => ({ ok: true, result: [] }) };
		const main = scorer(() => 0.5);
		const c = createCascadeRerankerClient(empty, main.client, { topN: 5, topM: 2, logger });
		await c.rerank("q", docs(8));
		expect(main.calls[0]).toEqual(docs(8));
	});

	it("returns the main stage error unchanged", async () => {
		const fast = scorer((k) => k);
		const c = createCascadeRerankerClient(fast.client, failing(), { topN: 5, topM: 2, logger });
		const out = await c.rerank("q", docs(8));
		expect(out).toEqual({ ok: false, error: { code: "RERANK_UNREACHABLE", message: "down" } });
	});

	it("adds up the usage of both stages", async () => {
		const fast = scorer((k) => k, { usage: { inputTokens: 10, outputTokens: 1, cost: 0.1 } });
		const main = scorer((k) => k, { usage: { inputTokens: 5, outputTokens: 2, cost: 0.2 } });
		const c = createCascadeRerankerClient(fast.client, main.client, { topN: 5, topM: 2, logger });
		const out = await c.rerank("q", docs(8));
		expect(out.ok && out.usage).toEqual({ inputTokens: 15, outputTokens: 3, cost: expect.closeTo(0.3) });
	});

	it("ignores out-of-range indices from the fast stage", async () => {
		const odd: RerankerClient = {
			rerank: async () => ({
				ok: true,
				result: [
					{ index: 99, score: 1 },
					{ index: -1, score: 1 },
					{ index: 2, score: 0.5 },
				],
			}),
		};
		const main = scorer(() => 0.5);
		const c = createCascadeRerankerClient(odd, main.client, { topN: 5, topM: 2, logger });
		await c.rerank("q", docs(8));
		expect(main.calls[0]).toEqual(["doc2"]);
	});
});

describe("rerank time budget", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("returns the inner answer when it is in time", async () => {
		const { client } = scorer(() => 0.5);
		const out = await createBudgetedRerankerClient(client, 1000).rerank("q", docs(2));
		expect(out.ok).toBe(true);
	});

	it("resolves with RERANK_BUDGET_EXCEEDED when the inner call is too slow", async () => {
		const slow: RerankerClient = { rerank: () => new Promise(() => undefined) };
		const p = createBudgetedRerankerClient(slow, 250).rerank("q", docs(2));
		await vi.advanceTimersByTimeAsync(250);
		const out = await p;
		expect(out.ok).toBe(false);
		expect(!out.ok && out.error.code).toBe("RERANK_BUDGET_EXCEEDED");
	});

	it("does not leave a timer behind after an in-time answer", async () => {
		const { client } = scorer(() => 0.5);
		await createBudgetedRerankerClient(client, 1000).rerank("q", docs(2));
		expect(vi.getTimerCount()).toBe(0);
	});
});

const hit = (id: string, score: number): SearchResult =>
	({
		id,
		score,
		content: `text ${id}`,
		created: new Date(0),
		metadata: {},
	}) as unknown as SearchResult;

describe("rerankResultsWithStatus and the budget", () => {
	it("reports budget-exceeded and keeps the fused order", async () => {
		const budgeted: RerankerClient = {
			rerank: async () => ({ ok: false, error: { code: "RERANK_BUDGET_EXCEEDED", message: "slow" } }),
		};
		const input = [hit("a", 0.9), hit("b", 0.8)];
		const out = await rerankResultsWithStatus(budgeted, "q", input, logger);
		expect(out.applied).toBe(false);
		expect(out.fallbackReason).toBe("budget-exceeded");
		expect(out.results.map((r) => r.id)).toEqual(["a", "b"]);
	});

	it("keeps 'failed' for every other error", async () => {
		const out = await rerankResultsWithStatus(failing(), "q", [hit("a", 1), hit("b", 1)], logger);
		expect(out.fallbackReason).toBe("failed");
	});

	it("short-circuits an empty candidate list without calling the reranker", async () => {
		// A zero-hit search must not reach the reranker and must not log the
		// misleading "Reranking produced no scores" warning: an empty list is
		// not a reranker failure.
		const never = scorer(() => 0.5);
		const out = await rerankResultsWithStatus(never.client, "q", [], logger);
		expect(never.calls.length).toBe(0);
		expect(out.applied).toBe(false);
		expect(out.complete).toBe(true);
		expect(out.scoredCount).toBe(0);
		expect(out.inputCount).toBe(0);
		expect(out.fallbackReason).toBeNull();
		expect(out.results).toEqual([]);
	});
});

function pgWith(results: SearchResult[]): PostgresClient {
	return {
		search: vi.fn(async () => ({ ok: true, result: results })),
		recordSearchStat: vi.fn(),
	} as unknown as PostgresClient;
}
const embedding = {
	embed: vi.fn(async () => ({ ok: true, result: { vector: [0.1] } })),
} as unknown as EmbeddingClient;

function res() {
	const r = { statusCode: 200, body: null as unknown, locals: {} as Record<string, unknown> } as {
		statusCode: number;
		body: unknown;
		locals: Record<string, unknown>;
		status: (c: number) => unknown;
		json: (d: unknown) => unknown;
		setHeader: () => void;
	};
	r.status = (c) => {
		r.statusCode = c;
		return r;
	};
	r.json = (d) => {
		r.body = d;
		return r;
	};
	r.setHeader = () => undefined;
	return r;
}

describe("v2 response field rerank_state", () => {
	const principal = { userId: undefined, userGroups: undefined, tenantId: "t1", source: "service" };
	const run = async (client: RerankerClient) => {
		const handler = createSearchV2Handler(embedding, pgWith([hit("a", 0.9), hit("b", 0.8)]), logger, {
			rerankerClient: client,
		});
		const r = res();
		await handler(
			{ body: { query: "x", rerank: true, include_assets: "none" }, headers: {}, locals: {}, principal } as never,
			r as never,
			vi.fn(),
		);
		return r.body as Record<string, unknown>;
	};

	it("is `skipped_budget` only when the budget cut the rerank short", async () => {
		const body = await run({
			rerank: async () => ({ ok: false, error: { code: "RERANK_BUDGET_EXCEEDED", message: "slow" } }),
		});
		expect(body.rerank_state).toBe("skipped_budget");
	});

	it("is absent after a successful rerank and after another failure", async () => {
		const ok = await run(scorer(() => 0.7).client);
		expect("rerank_state" in ok).toBe(false);
		const bad = await run(failing());
		expect("rerank_state" in bad).toBe(false);
	});
});

describe("v1 /search response field rerank_state", () => {
	it("appears for the sync path when the budget was exceeded", async () => {
		const handler = createSearchHandler(
			embedding,
			pgWith([hit("a", 0.9), hit("b", 0.8)]),
			logger,
			{
				rerankerClient: {
					rerank: async () => ({ ok: false, error: { code: "RERANK_BUDGET_EXCEEDED", message: "slow" } }),
				},
			} as never,
		);
		const r = res();
		await handler(
			{
				body: "query",
				query: {},
				headers: { "x-rerank": "true", "content-type": "text/plain" },
				params: { collection: "docs" },
				locals: {},
				principal: { userId: undefined, userGroups: undefined, tenantId: "t1", source: "service" },
			} as never,
			r as never,
			vi.fn(),
		);
		if (r.statusCode === 200) expect((r.body as Record<string, unknown>).rerank_state).toBe("skipped_budget");
		else throw new Error(`unexpected status ${r.statusCode}`);
	});
});

describe("configuration", () => {
	const saved = { ...process.env };
	beforeEach(() => {
		process.env["POSTGRES_URL"] = "postgres://x";
		process.env["EMBED_URL"] = "http://embed";
		process.env["EMBED_MODEL"] = "m";
		for (const k of Object.keys(process.env)) if (k.startsWith("RERANK_CASCADE") || k === "RERANK_TIME_BUDGET_MS") delete process.env[k];
	});
	afterEach(() => {
		process.env = { ...saved };
	});

	it("is off by default", () => {
		expect(loadConfig()).toMatchObject({
			rerankCascadeModel: null,
			rerankCascadeUrl: null,
			rerankTimeBudgetMs: null,
		});
	});

	it("enables the cascade with its model, defaults the URL to RERANK_URL and N/M to 100/20", () => {
		process.env["RERANK_URL"] = "http://rr/rerank";
		process.env["RERANK_CASCADE_MODEL"] = "tiny";
		expect(loadConfig()).toMatchObject({
			rerankCascadeModel: "tiny",
			rerankCascadeUrl: "http://rr/rerank",
			rerankCascadeTopN: 100,
			rerankCascadeTopM: 20,
		});
	});

	it("rejects M greater than N", () => {
		process.env["RERANK_CASCADE_MODEL"] = "tiny";
		process.env["RERANK_CASCADE_TOP_N"] = "10";
		process.env["RERANK_CASCADE_TOP_M"] = "20";
		expect(() => loadConfig()).toThrow("RERANK_CASCADE_TOP_M");
	});

	it("parses the time budget and rejects nonsense", () => {
		process.env["RERANK_TIME_BUDGET_MS"] = "800";
		expect(loadConfig().rerankTimeBudgetMs).toBe(800);
		process.env["RERANK_TIME_BUDGET_MS"] = "0";
		expect(() => loadConfig()).toThrow("RERANK_TIME_BUDGET_MS");
		process.env["RERANK_TIME_BUDGET_MS"] = "abc";
		expect(() => loadConfig()).toThrow("RERANK_TIME_BUDGET_MS");
	});
});
