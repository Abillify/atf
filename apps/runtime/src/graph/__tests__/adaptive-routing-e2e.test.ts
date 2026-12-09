// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * End-to-end tests of adaptive routing (T14.4): an `llm` / `classifier` node with
 * an `adaptive` pool picks a member by bandit sampling, reports the decision
 * (posteriors, never the request text) and learns from reward signals keyed by
 * execution id.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import type { AppConfig } from "../../config/index.js";
import { InMemoryDebugTraceStore } from "../../monitoring/debug-trace-store.js";
import type { FlowDefinition, LlmConfig, LlmPoolConfig } from "../../types/flow.js";
import type { FlowRegistry } from "../flow-parser.js";
import { createGraphEngine } from "../graph-engine.js";
import { adaptiveRouter } from "../adaptive-router.js";
import { adaptiveRoutingRefusal, flowsUsingAdaptiveRouting } from "../adaptive-governance.js";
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

const GOOD: LlmConfig = { provider: "openai", model: "good" };
const BAD: LlmConfig = { provider: "openai", model: "bad" };

function poolHost(pool: LlmPoolConfig): LlmConfig {
  return { provider: GOOD.provider, model: GOOD.model, pool };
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
  executionId = "exec-route",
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
    { ssoToken: "a.b.c", executionId },
    async () => {},
    async () => {},
  );
  const node = debugStore.getTrace(executionId)?.nodes.find((n) => n.node_id === "n1");
  return { called, diagnostics: (node?.diagnostics ?? []) as Diagnostic[] };
}


function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const adaptivePool = (extra: Partial<LlmPoolConfig> = {}): LlmConfig =>
  poolHost({ strategy: "adaptive", candidates: [GOOD, BAD], ...extra });

const realRandom = Math.random;
function withSeed(seed: number): void {
  Math.random = seeded(seed);
}
afterEach(() => {
  Math.random = realRandom;
  adaptiveRouter.reset();
});

describe("llm node", () => {
  test("reports the decision with posteriors and no request text", async () => {
    withSeed(1);
    const { called, diagnostics } = await run(
      llmFlow(adaptivePool()),
      "Analysiere die Abrechnung von Kunde Mustermann",
      "exec-diag",
    );
    expect(called).toHaveLength(1);
    const entry = diagnostics.find((d) => d.code === "llm_pool_adaptive");
    expect(entry?.details).toMatchObject({ request_type: "analysis" });
    expect(entry?.details?.members).toHaveLength(2);
    expect(JSON.stringify(diagnostics)).not.toContain("Mustermann");
  });

  test("learns from feedback: the member users like is chosen later", async () => {
    withSeed(42);
    const flow = llmFlow(adaptivePool({ adaptive: { maxExploreShare: 0.1 } }));
    let lateGood = 0;
    const rounds = 80;
    for (let i = 0; i < rounds; i += 1) {
      const id = `exec-learn-${i}`;
      const { called } = await run(flow, "Fix this bug in my function", id);
      const model = called[0];
      if (i >= rounds / 2 && model === "good") lateGood += 1;
      adaptiveRouter.recordReward(id, {
        source: "feedback",
        rating: model === "good" ? "up" : "down",
      });
    }
    expect(lateGood / (rounds / 2)).toBeGreaterThan(0.8);
  });

  test("a tool error is a negative reward for the pick of that execution", async () => {
    withSeed(3);
    const flow = llmFlow(adaptivePool());
    const { diagnostics } = await run(flow, "Hallo", "exec-neg");
    const details = diagnostics.find((d) => d.code === "llm_pool_adaptive")?.details;
    const picked = String(details === undefined ? "" : details.selected);
    expect(adaptiveRouter.recordReward("exec-neg", { source: "tool_error" })).toBe(1);
    const post = adaptiveRouter.size();
    expect(post).toBeGreaterThan(0);
    expect(picked).toMatch(/^openai\/(good|bad)$/);
  });

  test("a fallback pool is untouched and emits no adaptive diagnostic (regression)", async () => {
    const flow = llmFlow(poolHost({ strategy: "fallback", candidates: [BAD, GOOD] }));
    const { called, diagnostics } = await run(flow, "Hallo");
    expect(called).toEqual(["bad"]);
    expect(diagnostics.map((d) => d.code)).not.toContain("llm_pool_adaptive");
    expect(adaptiveRouter.size()).toBe(0);
  });
});

describe("pool without selection inputs", () => {
  test("orders like fallback and learns nothing", async () => {
    const { buildPoolCandidateChain } = await import("../model-pool.js");
    const chain = buildPoolCandidateChain(adaptivePool(), "k");
    expect(chain.map((c) => c.model)).toEqual(["good", "bad"]);
    expect(adaptiveRouter.size()).toBe(0);
  });
});

describe("classifier node", () => {
  test("routes adaptively too and reports the decision", async () => {
    withSeed(5);
    const { called, diagnostics } = await run(classifierFlow(adaptivePool()), "Hallo", "exec-cls");
    expect(called).toHaveLength(1);
    expect(diagnostics.some((d) => d.code === "llm_pool_adaptive")).toBe(true);
  });
});

describe("governance", () => {
  const adaptiveFlow = llmFlow(adaptivePool());
  const nested = llmFlow(
    poolHost({
      strategy: "fallback",
      candidates: [{ ...GOOD, pool: { strategy: "adaptive", candidates: [GOOD, BAD] } }, BAD],
    }),
  );
  const plain = llmFlow(poolHost({ strategy: "fallback", candidates: [GOOD, BAD] }));

  test("finds flows with an adaptive pool at any level", () => {
    expect(flowsUsingAdaptiveRouting([adaptiveFlow])).toEqual(["route-flow"]);
    expect(flowsUsingAdaptiveRouting([nested])).toEqual(["route-flow"]);
    expect(flowsUsingAdaptiveRouting([plain])).toEqual([]);
  });

  test("an adaptive pool in a node override is found too", () => {
    const withOverride: FlowDefinition = {
      id: "ov-flow",
      name: "Override",
      nodes: [
        {
          id: "n1",
          type: "llm",
          llm: GOOD,
          overrides: [{ whenClass: "x", llm: adaptivePool() } as never],
        },
      ],
      edges: [],
    };
    expect(flowsUsingAdaptiveRouting([withOverride, plain])).toEqual(["ov-flow"]);
  });

  test("the regulated profiles refuse startup, naming the flow", () => {
    for (const profile of ["regulated", "regulated-multitenant"]) {
      const message = adaptiveRoutingRefusal(profile, [adaptiveFlow]);
      expect(message).toContain(profile);
      expect(message).toContain("route-flow");
    }
  });

  test("other profiles and flows without the strategy start", () => {
    for (const profile of [undefined, "dev", "secure", "trust-proxy"]) {
      expect(adaptiveRoutingRefusal(profile, [adaptiveFlow])).toBeUndefined();
    }
    expect(adaptiveRoutingRefusal("regulated", [plain])).toBeUndefined();
    expect(adaptiveRoutingRefusal("regulated", [])).toBeUndefined();
  });
});
