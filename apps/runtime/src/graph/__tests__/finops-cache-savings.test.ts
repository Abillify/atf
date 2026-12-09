// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * End-to-end test of the FinOps savings input (T14.5): a response-cache hit
 * records the tokens it avoided, per model, so the savings report can price
 * them; a miss records nothing.
 */

import { describe, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import type { AppConfig } from "../../config/index.js";
import { createMetrics } from "../../observability/metrics.js";
import { savingsReport } from "../../observability/finops.js";
import type { FlowDefinition } from "../../types/flow.js";
import { createGraphEngine } from "../graph-engine.js";
import { createResponseCache } from "../response-cache.js";

const config: AppConfig = {
  port: 3000,
  flowsDir: "./flows",
  monitoringTransport: "sse",
  mcpServers: [],
  corsOrigins: ["*"],
  monitoringAuthRequired: false,
  logLevel: "error",
  maxToolSteps: 5,
  maxConcurrentExecutions: 50,
  defaultLlm: { provider: "openai", model: "mock-model" },
};

const flow: FlowDefinition = {
  id: "cache-flow",
  name: "Cache",
  nodes: [
    {
      id: "n1",
      type: "llm",
      llm: { provider: "openai", model: "small", parameters: { temperature: 0 } },
    },
  ],
  edges: [],
};

function stream() {
  return {
    stream: new ReadableStream({
      start(controller: ReadableStreamDefaultController<unknown>) {
        controller.enqueue({ type: "text-start", id: "1" });
        controller.enqueue({ type: "text-delta", id: "1", delta: "answer" });
        controller.enqueue({ type: "text-end", id: "1" });
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage: {
            inputTokens: { total: 1000, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 500, text: undefined, reasoning: undefined },
          },
        });
        controller.close();
      },
    }),
  } as unknown as import("@ai-sdk/provider").LanguageModelV3StreamResult;
}

async function run(engine: ReturnType<typeof createGraphEngine>, id: string): Promise<void> {
  await engine.executeFlow(
    flow.id,
    [{ role: "user", content: "same question" }],
    { ssoToken: "a.b.c", executionId: id },
    async () => {},
    async () => {},
  );
}

describe("response-cache hit savings", () => {
  test("a hit records the avoided tokens for the model, a miss does not", async () => {
    const metrics = createMetrics(true);
    let providerCalls = 0;
    const engine = createGraphEngine(config, {
      flowRegistry: { get: (id) => (id === flow.id ? flow : undefined), list: () => [flow] },
      llmProviderFactory: () =>
        new MockLanguageModelV3({
          doStream: async () => {
            providerCalls += 1;
            return stream();
          },
        }),
      responseCache: createResponseCache({ enabled: true }),
      metrics,
    });

    await run(engine, "exec-1"); // miss: provider call, nothing saved
    expect(metrics.summary().cacheSavedTokensByModel).toEqual({});

    await run(engine, "exec-2"); // hit
    await run(engine, "exec-3"); // hit
    expect(providerCalls).toBe(1);
    const summary = metrics.summary();
    expect(summary.cacheHits).toBe(2);
    expect(summary.cacheSavedTokensByModel).toEqual({
      "openai/small": { prompt: 2000, completion: 1000 },
    });

    // The report prices those hits on the baseline in full.
    const report = savingsReport({
      baseline: { provider: "t", model: "big" },
      usageByModel: {},
      costByModel: {},
      cacheSavedByModel: Object.fromEntries(
        Object.entries(summary.cacheSavedTokensByModel).map(([k, v]) => [
          k,
          { promptTokens: v.prompt, completionTokens: v.completion },
        ]),
      ),
      pricing: { "t/big": { prompt: 10, completion: 20 } },
    });
    expect(report.cacheSavings).toBe(0.04); // 2000 * 10/1e6 + 1000 * 20/1e6
    expect(report.totalSavings).toBe(0.04);
  });
});
