// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * End-to-end tests of complexity routing (T14.3): a pool node of the `llm` and
 * of the `classifier` handler rates the request locally and routes it to the
 * member of the matching quality tier, with the decision (but not the request
 * text) in the node's diagnostics.
 */

import { describe, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import type { AppConfig } from "../../config/index.js";
import { InMemoryDebugTraceStore } from "../../monitoring/debug-trace-store.js";
import type { FlowDefinition, LlmConfig, LlmPoolConfig } from "../../types/flow.js";
import type { FlowRegistry } from "../flow-parser.js";
import { createGraphEngine } from "../graph-engine.js";
import { mkGenerateResult } from "./v3-mock-helpers.js";

const baseConfig: AppConfig = {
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

const SMALL: LlmConfig = { provider: "openai", model: "small", qualityTier: 1 };
const BIG: LlmConfig = { provider: "openai", model: "big", qualityTier: 3 };

function poolHost(pool: LlmPoolConfig): LlmConfig {
  return { provider: SMALL.provider, model: SMALL.model, pool };
}

function registry(flow: FlowDefinition): FlowRegistry {
  return { get: (id) => (id === flow.id ? flow : undefined), list: () => [flow] };
}

const llmFlow = (llm: LlmConfig): FlowDefinition => ({
  id: "route-flow",
  name: "Route",
  nodes: [{ id: "n1", type: "llm", llm }],
  edges: [],
});

const classifierFlow = (llm: LlmConfig): FlowDefinition => ({
  id: "route-flow",
  name: "Route",
  nodes: [
    {
      id: "n1",
      type: "classifier",
      systemPrompt: "Pick a mode.",
      llm,
      classifierSchema: {
        classKey: "mode",
        schema: {
          type: "object",
          properties: { mode: { type: "string", enum: ["a", "b"] } },
          required: ["mode"],
        },
      },
      config: { responseFormat: "json" },
    },
  ],
  edges: [],
});

function streamResult(text: string) {
  return {
    stream: new ReadableStream({
      start(controller: ReadableStreamDefaultController<unknown>) {
        controller.enqueue({ type: "text-start", id: "1" });
        controller.enqueue({ type: "text-delta", id: "1", delta: text });
        controller.enqueue({ type: "text-end", id: "1" });
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage: {
            inputTokens: {
              total: 1,
              noCache: undefined,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: { total: 1, text: undefined, reasoning: undefined },
          },
        });
        controller.close();
      },
    }),
  } as unknown as import("@ai-sdk/provider").LanguageModelV3StreamResult;
}

interface Diagnostic {
  code: string;
  details?: Record<string, unknown>;
}

async function run(
  flow: FlowDefinition,
  userText: string,
): Promise<{ called: string[]; diagnostics: Diagnostic[] }> {
  const called: string[] = [];
  const debugStore = new InMemoryDebugTraceStore();
  const engine = createGraphEngine(baseConfig, {
    flowRegistry: registry(flow),
    llmProviderFactory: (candidate: LlmConfig) =>
      new MockLanguageModelV3({
        doStream: async () => {
          called.push(candidate.model);
          return streamResult("ok");
        },
        doGenerate: async () => {
          called.push(candidate.model);
          return mkGenerateResult(JSON.stringify({ mode: "a" }), 1, 1) as never;
        },
      }),
  });
  engine.setDebugStore?.(debugStore);
  await engine.executeFlow(
    flow.id,
    [{ role: "user", content: userText }],
    { ssoToken: "a.b.c", executionId: "exec-route" },
    async () => {},
    async () => {},
  );
  const node = debugStore.getTrace("exec-route")?.nodes.find((n) => n.node_id === "n1");
  return { called, diagnostics: (node?.diagnostics ?? []) as Diagnostic[] };
}

const SIMPLE = "Hallo, wie geht's?";
const COMPLEX =
  "Analysiere die Vor- und Nachteile einer Microservice-Architektur für unsere Abrechnung.";

const complexityPool = (extra: Partial<LlmPoolConfig> = {}): LlmConfig =>
  poolHost({ strategy: "complexity", candidates: [SMALL, BIG], ...extra });

describe("llm node", () => {
  test("a simple request goes to the small model, a complex one to the big model", async () => {
    const flow = llmFlow(complexityPool());
    expect((await run(flow, SIMPLE)).called).toEqual(["small"]);
    expect((await run(flow, COMPLEX)).called).toEqual(["big"]);
  });

  test("the decision is in the node diagnostics, without the request text", async () => {
    const { diagnostics } = await run(llmFlow(complexityPool()), COMPLEX);
    const entry = diagnostics.find((d) => d.code === "llm_pool_complexity");
    expect(entry?.details).toMatchObject({
      level: "complex",
      target_tier: 3,
      selected: "openai/big",
      selected_tier: 3,
    });
    expect(JSON.stringify(diagnostics)).not.toContain("Microservice");
    expect(JSON.stringify(diagnostics)).not.toContain("Abrechnung");
  });

  test("a keyword override in the pool config forces the level", async () => {
    const flow = llmFlow(
      complexityPool({ complexity: { keywords: { complex: ["vertrag"] } } }),
    );
    expect((await run(flow, "Hallo, ein Vertrag")).called).toEqual(["big"]);
    expect((await run(flow, "Hallo")).called).toEqual(["small"]);
  });

  test("a tier table remaps the levels", async () => {
    const flow = llmFlow(complexityPool({ complexity: { tiers: { simple: 3 } } }));
    expect((await run(flow, SIMPLE)).called).toEqual(["big"]);
  });

  test("tools on the node count as a complexity signal", async () => {
    const withTools: FlowDefinition = {
      id: "route-flow",
      name: "Route",
      nodes: [
        { id: "n1", type: "llm", llm: complexityPool(), tools: ["base/datetime"] },
      ],
      edges: [],
    };
    const { diagnostics } = await run(withTools, SIMPLE);
    const entry = diagnostics.find((d) => d.code === "llm_pool_complexity");
    expect((entry?.details?.signals as { tools: boolean } | undefined)?.tools).toBe(true);
  });

  test("a fallback pool is untouched and emits no complexity diagnostic (regression)", async () => {
    const flow = llmFlow(poolHost({ strategy: "fallback", candidates: [BIG, SMALL] }));
    const { called, diagnostics } = await run(flow, SIMPLE);
    expect(called).toEqual(["big"]);
    expect(diagnostics.map((d) => d.code)).not.toContain("llm_pool_complexity");
  });

  test("a complexity pool without any tier keeps the configured order", async () => {
    const flow = llmFlow(
      poolHost({
        strategy: "complexity",
        candidates: [
          { provider: "openai", model: "first" },
          { provider: "openai", model: "second" },
        ],
      }),
    );
    expect((await run(flow, COMPLEX)).called).toEqual(["first"]);
  });
});

describe("classifier node", () => {
  test("routes by complexity too and reports the decision", async () => {
    const flow = classifierFlow(complexityPool());
    expect((await run(flow, SIMPLE)).called).toEqual(["small"]);
    const complex = await run(flow, COMPLEX);
    expect(complex.called).toEqual(["big"]);
    expect(complex.diagnostics.find((d) => d.code === "llm_pool_complexity")?.details).toMatchObject({
      level: "complex",
      selected: "openai/big",
    });
  });

  test("a fallback pool is untouched (regression)", async () => {
    const flow = classifierFlow(poolHost({ strategy: "fallback", candidates: [BIG, SMALL] }));
    const { called, diagnostics } = await run(flow, SIMPLE);
    expect(called).toEqual(["big"]);
    expect(diagnostics.map((d) => d.code)).not.toContain("llm_pool_complexity");
  });
});
