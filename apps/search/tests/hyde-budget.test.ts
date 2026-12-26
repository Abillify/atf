// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * HYDE_TIME_BUDGET_MS: a search waits for its HyDE expansion only this long,
 * then embeds the query itself. The late expansion still fills the cache.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import { loadConfig } from "../src/config.js";
import { runRetrievalPipeline } from "../src/handlers/retrieval-pipeline.js";
import {
  createBudgetedHydeClient,
  createHydeClient,
  type HydeClient,
} from "../src/hyde-client.js";

const logger = pino({ level: "silent" });
const realFetch = globalThis.fetch;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  globalThis.fetch = realFetch;
});

describe("createBudgetedHydeClient", () => {
  it("returns an expansion that is in time and leaves no timer behind", async () => {
    const inner: HydeClient = { expand: async () => ({ ok: true, result: "doc" }) };
    const out = await createBudgetedHydeClient(inner, 500).expand("q", "t");
    expect(out).toEqual({ ok: true, result: "doc" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resolves with HYDE_BUDGET_EXCEEDED when the expansion is too slow", async () => {
    const inner: HydeClient = { expand: () => new Promise(() => undefined) };
    const pending = createBudgetedHydeClient(inner, 500).expand("q");
    await vi.advanceTimersByTimeAsync(500);
    expect(await pending).toMatchObject({
      ok: false,
      error: { code: "HYDE_BUDGET_EXCEEDED" },
    });
  });

  it("lets the late expansion fill the cache for the next search", async () => {
    const fetchMock = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return new Response(JSON.stringify({ choices: [{ message: { content: "doc" } }] }));
    });
    globalThis.fetch = fetchMock as never;
    const client = createBudgetedHydeClient(
      createHydeClient({ url: "http://hyde.invalid", model: "m", logger, cacheTtlMs: 60_000 }),
      500,
    );
    const first = client.expand("q", "t");
    await vi.advanceTimersByTimeAsync(500);
    expect((await first).ok).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await client.expand("q", "t")).toEqual({ ok: true, result: "doc" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("retrieval pipeline", () => {
  it("embeds the query and reports budget-exceeded", async () => {
    const embed = vi.fn(async () => ({ ok: true, result: [0.1, 0.2] }));
    const out = await runRetrievalPipeline(
      {
        embeddingClient: { embed },
        postgresClient: { search: vi.fn(async () => ({ ok: true, result: [] })) },
        queryCache: null,
        sparseClient: null,
        rerankerClient: null,
        hydeClient: {
          expand: async () => ({
            ok: false,
            error: { code: "HYDE_BUDGET_EXCEEDED", message: "slow" },
          }),
        },
      } as never,
      logger,
      {
        query: "frage",
        embedText: "frage",
        hyde: true,
        collection: "c",
        scope: { tenantId: "t" },
        limit: 5,
        fetchLimit: 5,
        hybrid: false,
        includeAllVersions: false,
        offset: 0,
        candidateMultiplier: 4,
        ftsOnly: false,
        logSparseFailure: false,
        rerank: { active: false },
        documentGroups: false,
        diversify: "none",
        groupBy: "none",
        minScore: { threshold: undefined, position: "before-slice" },
        resolveFigures: false,
      } as never,
    );
    expect(out.hyde).toEqual({ applied: false, fallbackReason: "budget-exceeded" });
    expect(String((embed.mock.calls as unknown[][])[0]?.[0])).toContain("frage");
  });
});

describe("HYDE_TIME_BUDGET_MS", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("is off by default and rejects values that are not a positive number", () => {
    process.env["POSTGRES_URL"] = "postgres://x";
    process.env["EMBED_URL"] = "http://embed";
    process.env["EMBED_MODEL"] = "m";
    delete process.env["HYDE_TIME_BUDGET_MS"];
    expect(loadConfig().hydeTimeBudgetMs).toBeNull();
    process.env["HYDE_TIME_BUDGET_MS"] = "1500";
    expect(loadConfig().hydeTimeBudgetMs).toBe(1500);
    process.env["HYDE_TIME_BUDGET_MS"] = "0";
    expect(() => loadConfig()).toThrow("HYDE_TIME_BUDGET_MS");
  });
});
