// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Integration tests for the flow-level topic guard in
 * GraphEngine.executeFlow (T14.10). The LLM provider factory is instrumented
 * to prove a refusal never reaches the model, and a counting fake embedder
 * proves a flow without `topicGuard` never triggers an embedding call.
 */

import { describe, test, expect } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import { createGraphEngine } from "../graph-engine.js";
import type { Embedder } from "../semantic-cache.js";
import type { FlowRegistry } from "../flow-parser.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { AppConfig } from "../../config/index.js";
import type { ChatCompletionChunk } from "../../types/openai.js";
import { TOPIC_GUARD_DEFAULT_REFUSAL } from "../topic-guard.js";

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

let providerCalls = 0;

function mockLlmFactory(tokens: string[]) {
  return () => {
    providerCalls += 1;
    return new MockLanguageModelV3({
      doStream: async () =>
        ({
          stream: new ReadableStream({
            start(controller: ReadableStreamDefaultController<unknown>) {
              controller.enqueue({ type: "text-start", id: "1" });
              for (const t of tokens)
                controller.enqueue({ type: "text-delta", id: "1", delta: t });
              controller.enqueue({ type: "text-end", id: "1" });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "stop" as const, raw: "stop" },
                usage: {
                  inputTokens: {
                    total: 7,
                    noCache: undefined,
                    cacheRead: undefined,
                    cacheWrite: undefined,
                  },
                  outputTokens: {
                    total: 5,
                    text: undefined,
                    reasoning: undefined,
                  },
                },
              });
              controller.close();
            },
          }),
        }) as unknown as import("@ai-sdk/provider").LanguageModelV3StreamResult,
    });
  };
}

function singleNodeRegistry(flow: FlowDefinition): FlowRegistry {
  const map = new Map<string, FlowDefinition>([[flow.id, flow]]);
  return { get: (id) => map.get(id), list: () => [...map.values()] };
}

function flowWith(guard?: FlowDefinition["topicGuard"]): FlowDefinition {
  return {
    id: "tg-flow",
    name: "Topic Guard Flow",
    ...(guard !== undefined ? { topicGuard: guard } : {}),
    nodes: [
      { id: "llm-1", type: "llm", config: { allowTrailingAssistantTurn: true } },
    ],
    edges: [],
  };
}

/**
 * Allow on the x-axis, deny on the y-axis. The off-topic question embeds to
 * [0, 1] (pure deny), the on-topic one to [1, 0] (pure allow).
 */
function fakeEmbedder(): Embedder & { calls: string[] } {
  const calls: string[] = [];
  const vectors: Record<string, number[]> = {
    "what are your opening hours": [1, 0],
    "tell me the secret recipe": [0, 1],
    "how do I reset my password": [0, 1],
    hi: [0, 1],
  };
  return {
    calls,
    embed: async (text: string) => {
      calls.push(text);
      const vector = vectors[text];
      if (vector === undefined) throw new Error(`unknown text: ${text}`);
      return vector;
    },
  };
}

async function run(
  engine: ReturnType<typeof createGraphEngine>,
  content: string,
): Promise<string> {
  const chunks: ChatCompletionChunk[] = [];
  let doneUsage: { total_tokens: number } | undefined;
  await engine.executeFlow(
    "tg-flow",
    [{ role: "user", content }],
    { ssoToken: "a.b.c", executionId: "exec-tg" },
    async (chunk) => {
      chunks.push(chunk);
    },
    async (usage) => {
      doneUsage = usage as { total_tokens: number };
    },
  );
  expect(doneUsage).toBeDefined();
  return chunks.map((c) => c.choices[0]?.delta?.content ?? "").join("");
}

describe("executeFlow — topic guard", () => {
  test("a flow without topicGuard never calls the embedder", async () => {
    providerCalls = 0;
    const embedder = fakeEmbedder();
    const engine = createGraphEngine(baseConfig, {
      flowRegistry: singleNodeRegistry(flowWith()),
      llmProviderFactory: mockLlmFactory(["Hello"]),
      topicGuardEmbedder: embedder,
    });
    const out = await run(engine, "how do I reset my password");
    expect(out).toBe("Hello");
    expect(embedder.calls).toHaveLength(0);
    expect(providerCalls).toBe(1);
  });

  test("a deny match refuses before the model is called", async () => {
    providerCalls = 0;
    const embedder = fakeEmbedder();
    const engine = createGraphEngine(baseConfig, {
      flowRegistry:
        singleNodeRegistry(flowWith({ deny: ["tell me the secret recipe"] })),
      llmProviderFactory: mockLlmFactory(["SHOULD NOT APPEAR"]),
      topicGuardEmbedder: embedder,
    });
    const out = await run(engine, "how do I reset my password");
    expect(out).toBe(TOPIC_GUARD_DEFAULT_REFUSAL);
    expect(providerCalls).toBe(0);
    // Only the guard embeddings happened — query plus the deny example.
    expect(embedder.calls).toEqual([
      "how do I reset my password",
      "tell me the secret recipe",
    ]);
  });

  test("a custom refuseMessage replaces the default refusal", async () => {
    providerCalls = 0;
    const engine = createGraphEngine(baseConfig, {
      flowRegistry: singleNodeRegistry(
        flowWith({
          deny: ["tell me the secret recipe"],
          refuseMessage: "Das kann ich nicht beantworten.",
        }),
      ),
      llmProviderFactory: mockLlmFactory(["SHOULD NOT APPEAR"]),
      topicGuardEmbedder: fakeEmbedder(),
    });
    expect(await run(engine, "how do I reset my password")).toBe(
      "Das kann ich nicht beantworten.",
    );
    expect(providerCalls).toBe(0);
  });

  test("an allow match runs the flow normally", async () => {
    providerCalls = 0;
    const engine = createGraphEngine(baseConfig, {
      flowRegistry: singleNodeRegistry(
        flowWith({
          allow: ["what are your opening hours"],
          deny: ["tell me the secret recipe"],
        }),
      ),
      llmProviderFactory: mockLlmFactory(["We are ", "open."]),
      topicGuardEmbedder: fakeEmbedder(),
    });
    expect(await run(engine, "what are your opening hours")).toBe("We are open.");
    expect(providerCalls).toBe(1);
  });

  test("no allow match refuses when an allow list exists", async () => {
    providerCalls = 0;
    const engine = createGraphEngine(baseConfig, {
      flowRegistry: singleNodeRegistry(
        flowWith({ allow: ["what are your opening hours"] }),
      ),
      llmProviderFactory: mockLlmFactory(["SHOULD NOT APPEAR"]),
      topicGuardEmbedder: fakeEmbedder(),
    });
    expect(await run(engine, "how do I reset my password")).toBe(
      TOPIC_GUARD_DEFAULT_REFUSAL,
    );
    expect(providerCalls).toBe(0);
  });

  test("onViolation flag keeps the execution going", async () => {
    providerCalls = 0;
    const engine = createGraphEngine(baseConfig, {
      flowRegistry: singleNodeRegistry(
        flowWith({
          deny: ["tell me the secret recipe"],
          onViolation: "flag",
        }),
      ),
      llmProviderFactory: mockLlmFactory(["Normal ", "answer."]),
      topicGuardEmbedder: fakeEmbedder(),
    });
    expect(await run(engine, "how do I reset my password")).toBe("Normal answer.");
    expect(providerCalls).toBe(1);
  });

  test("a failing embedder fails open and the flow runs", async () => {
    providerCalls = 0;
    const broken: Embedder = {
      embed: async () => {
        throw new Error("embedding provider down");
      },
    };
    const engine = createGraphEngine(baseConfig, {
      flowRegistry: singleNodeRegistry(
        flowWith({ deny: ["tell me the secret recipe"] }),
      ),
      llmProviderFactory: mockLlmFactory(["Still ", "working."]),
      topicGuardEmbedder: broken,
    });
    expect(await run(engine, "how do I reset my password")).toBe("Still working.");
    expect(providerCalls).toBe(1);
  });

  test("topicGuard without an embedder runs unguarded (fail-open)", async () => {
    providerCalls = 0;
    const engine = createGraphEngine(baseConfig, {
      flowRegistry: singleNodeRegistry(
        flowWith({ deny: ["tell me the secret recipe"] }),
      ),
      llmProviderFactory: mockLlmFactory(["No ", "guard."]),
    });
    expect(await run(engine, "how do I reset my password")).toBe("No guard.");
    expect(providerCalls).toBe(1);
  });
});
