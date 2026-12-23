// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Integration tests for GraphEngine.executeFlow wiring of the output guardrail
 * and the semantic cache, with a mocked LLM provider (no network).
 */

import { describe, test, expect } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import { createGraphEngine } from "../graph-engine.js";
import { createOutputGuardrail } from "../output-guardrails.js";
import {
  createSemanticCache,
  type Embedder,
  type SemanticCache,
} from "../semantic-cache.js";
import type { FlowRegistry } from "../flow-parser.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { AppConfig } from "../../config/index.js";
import type { ChatCompletionChunk } from "../../types/openai.js";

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

function mockLlmFactory(tokens: string[]) {
  return () =>
    new MockLanguageModelV3({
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
}

function singleNodeRegistry(flow: FlowDefinition): FlowRegistry {
  const map = new Map<string, FlowDefinition>([[flow.id, flow]]);
  return { get: (id) => map.get(id), list: () => [...map.values()] };
}

const flow: FlowDefinition = {
  id: "g-flow",
  name: "Guardrail Flow",
  nodes: [{ id: "llm-1", type: "llm" }],
  edges: [],
};

/** Same flow, but the engine must not append a synthetic user turn. */
const flowWithoutUserTurn: FlowDefinition = {
  id: "g-flow",
  name: "Guardrail Flow",
  nodes: [
    { id: "llm-1", type: "llm", config: { allowTrailingAssistantTurn: true } },
  ],
  edges: [],
};

async function collect(
  engine: ReturnType<typeof createGraphEngine>,
): Promise<string> {
  const chunks: ChatCompletionChunk[] = [];
  await engine.executeFlow(
    "g-flow",
    [{ role: "user", content: "hi" }],
    { ssoToken: "a.b.c", executionId: "exec-1", userId: "user-1" },
    async (chunk) => {
      chunks.push(chunk);
    },
    async () => {},
  );
  return chunks.map((c) => c.choices[0]?.delta?.content ?? "").join("");
}

describe("executeFlow — output guardrail", () => {
  test("redacts PII in streamed output, including across delta boundaries", async () => {
    const guardrail = createOutputGuardrail({ enabled: true, redactPii: true });
    // Stream an email split across two deltas, padded so the buffer flushes.
    const pad = "word ".repeat(80);
    const engine = createGraphEngine(baseConfig, {
    flowRegistry: singleNodeRegistry(flow),
    llmProviderFactory: mockLlmFactory([pad, "mail me at jane.", "doe@example.com please ", pad]),
    outputGuardrail: guardrail,
  });

    const out = await collect(engine);
    expect(out).not.toContain("jane.doe@example.com");
    expect(out).toContain("[REDACTED_EMAIL]");
  });

  test("passes clean output through unchanged", async () => {
    const guardrail = createOutputGuardrail({ enabled: true, redactPii: true });
    const engine = createGraphEngine(baseConfig, {
    flowRegistry: singleNodeRegistry(flow),
    llmProviderFactory: mockLlmFactory(["Hello ", "world"]),
    outputGuardrail: guardrail,
  });
    expect(await collect(engine)).toBe("Hello world");
  });
});

describe("executeFlow — semantic cache", () => {
  test("a near-duplicate prompt reuses the cached response (no second provider call)", async () => {
    // Both prompts embed to almost the same vector → semantic hit.
    const embedder: Embedder = {
      embed: async (text: string) => {
        if (text.includes("hi")) return [1, 0, 0];
        return [0.99, 0.01, 0];
      },
    };
    const semCache = createSemanticCache(
      { enabled: true, threshold: 0.9, ttlSeconds: 300 },
      embedder,
    );
    if (semCache === undefined) throw new Error("expected the semantic cache to be enabled");

    let calls = 0;
    const countingFactory = () => {
      calls++;
      return new MockLanguageModelV3({
        doStream: async () =>
          ({
            stream: new ReadableStream({
              start(controller: ReadableStreamDefaultController<unknown>) {
                controller.enqueue({ type: "text-start", id: "1" });
                controller.enqueue({
                  type: "text-delta",
                  id: "1",
                  delta: "Paris",
                });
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

    const engine = createGraphEngine({
        ...baseConfig,
        defaultLlm: {
          provider: "openai",
          model: "mock-model",
          parameters: { temperature: 0 },
        },
      }, {
    flowRegistry: singleNodeRegistry(flow),
    llmProviderFactory: countingFactory,
    semanticCache: semCache,
  });

    const first = await collect(engine);
    expect(first).toBe("Paris");
    expect(calls).toBe(1);

    // Second, paraphrased request → served from semantic cache.
    const chunks: ChatCompletionChunk[] = [];
    await engine.executeFlow(
      "g-flow",
      [{ role: "user", content: "different but similar" }],
      { ssoToken: "a.b.c", executionId: "exec-2", userId: "user-1" },
      async (c) => {
        chunks.push(c);
      },
      async () => {},
    );
    const second = chunks
      .map((c) => c.choices[0]?.delta?.content ?? "")
      .join("");
    expect(second).toBe("Paris");
    expect(calls).toBe(1); // no new provider call
  });

  test("a near-duplicate prompt from a DIFFERENT tenant never reuses another tenant's cached response (regression)", async () => {
    const embedder: Embedder = {
      embed: async (text: string) => {
        if (text.includes("hi")) return [1, 0, 0];
        return [0.99, 0.01, 0];
      },
    };
    const semCache = createSemanticCache(
      { enabled: true, threshold: 0.9, ttlSeconds: 300 },
      embedder,
    );
    if (semCache === undefined) throw new Error("expected the semantic cache to be enabled");

    let calls = 0;
    const countingFactory = () => {
      calls++;
      return new MockLanguageModelV3({
        doStream: async () =>
          ({
            stream: new ReadableStream({
              start(controller: ReadableStreamDefaultController<unknown>) {
                controller.enqueue({ type: "text-start", id: "1" });
                controller.enqueue({
                  type: "text-delta",
                  id: "1",
                  delta: "Paris",
                });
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

    const engine = createGraphEngine(
      {
        ...baseConfig,
        defaultLlm: {
          provider: "openai",
          model: "mock-model",
          parameters: { temperature: 0 },
        },
      },
      {
        flowRegistry: singleNodeRegistry(flow),
        llmProviderFactory: countingFactory,
        semanticCache: semCache,
      },
    );

    const chunksA: ChatCompletionChunk[] = [];
    await engine.executeFlow(
      "g-flow",
      [{ role: "user", content: "hi" }],
      { ssoToken: "a.b.c", executionId: "exec-a", clientId: "tenant-a", userId: "user-1" },
      async (c) => {
        chunksA.push(c);
      },
      async () => {},
    );
    expect(chunksA.map((c) => c.choices[0]?.delta?.content ?? "").join("")).toBe(
      "Paris",
    );
    expect(calls).toBe(1);

    // A near-duplicate prompt from tenant-b must NOT hit tenant-a's cache
    // entry — it must issue its own provider call.
    const chunksB: ChatCompletionChunk[] = [];
    await engine.executeFlow(
      "g-flow",
      [{ role: "user", content: "different but similar" }],
      { ssoToken: "x.y.z", executionId: "exec-b", clientId: "tenant-b", userId: "user-1" },
      async (c) => {
        chunksB.push(c);
      },
      async () => {},
    );
    expect(chunksB.map((c) => c.choices[0]?.delta?.content ?? "").join("")).toBe(
      "Paris",
    );
    expect(calls).toBe(2); // a SECOND provider call — no cross-tenant reuse
  });

  test("a metadata-only run never writes a cache entry (T14.12)", async () => {
    // Same embedder as the reuse test: the two prompts are near-duplicates, so
    // a normal run would serve the second from cache. A metadata-only tenant
    // must not persist the response text, so the write is skipped and the
    // second request pays for its own provider call.
    const embedder: Embedder = {
      embed: async (text: string) => {
        if (text.includes("hi")) return [1, 0, 0];
        return [0.99, 0.01, 0];
      },
    };
    const semCache = createSemanticCache(
      { enabled: true, threshold: 0.9, ttlSeconds: 300 },
      embedder,
    );
    if (semCache === undefined) throw new Error("expected the semantic cache to be enabled");

    let calls = 0;
    const countingFactory = () => {
      calls++;
      return new MockLanguageModelV3({
        doStream: async () =>
          ({
            stream: new ReadableStream({
              start(controller: ReadableStreamDefaultController<unknown>) {
                controller.enqueue({ type: "text-start", id: "1" });
                controller.enqueue({
                  type: "text-delta",
                  id: "1",
                  delta: "Paris",
                });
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

    const engine = createGraphEngine(
      {
        ...baseConfig,
        defaultLlm: {
          provider: "openai",
          model: "mock-model",
          parameters: { temperature: 0 },
        },
      },
      {
        flowRegistry: singleNodeRegistry(flow),
        llmProviderFactory: countingFactory,
        semanticCache: semCache,
      },
    );

    await engine.executeFlow(
      "g-flow",
      [{ role: "user", content: "hi" }],
      {
        ssoToken: "a.b.c",
        executionId: "exec-cl",
        clientId: "tenant-cl",
        userId: "user-1",
        contentLogging: "metadata-only",
      },
      async () => {},
      async () => {},
    );
    expect(calls).toBe(1);

    // The metadata-only run stored nothing, so the near-duplicate pays for a
    // fresh provider call instead of hitting a cache entry it must not have.
    await engine.executeFlow(
      "g-flow",
      [{ role: "user", content: "different but similar" }],
      {
        ssoToken: "a.b.c",
        executionId: "exec-cl-2",
        clientId: "tenant-cl",
        userId: "user-1",
        contentLogging: "metadata-only",
      },
      async () => {},
      async () => {},
    );
    expect(calls).toBe(2);
  });

  test("embeds only the last user message, not the shared system prompt", async () => {
    // The system prompt is long and identical for both requests. The fake
    // embedder maps each question to an orthogonal vector, so a hit is only
    // possible if the embedding text is the question alone.
    const systemPrompt = `SYSTEM-PROMPT-MARKER ${"policy ".repeat(200)}`;
    const embedded: string[] = [];
    const embedder: Embedder = {
      embed: async (text: string) => {
        embedded.push(text);
        if (text.includes("capital of france")) return [1, 0, 0];
        return [0, 1, 0];
      },
    };
    const semCache = createSemanticCache(
      { enabled: true, threshold: 0.9, ttlSeconds: 300 },
      embedder,
    );
    if (semCache === undefined) throw new Error("expected the semantic cache to be enabled");

    let calls = 0;
    const modelFactory = mockLlmFactory(["Paris"]);
    const countingFactory = () => {
      calls++;
      return modelFactory();
    };
    const engine = createGraphEngine(
      {
        ...baseConfig,
        defaultLlm: {
          provider: "openai",
          model: "mock-model",
          parameters: { temperature: 0 },
        },
      },
      {
        flowRegistry: singleNodeRegistry({
          id: "g-flow",
          name: "Guardrail Flow",
          nodes: [{ id: "llm-1", type: "llm", systemPrompt }],
          edges: [],
        }),
        llmProviderFactory: countingFactory,
        semanticCache: semCache,
      },
    );

    await engine.executeFlow(
      "g-flow",
      [{ role: "user", content: "what is the capital of france" }],
      { ssoToken: "a.b.c", executionId: "exec-1", userId: "user-1" },
      async () => {},
      async () => {},
    );
    await engine.executeFlow(
      "g-flow",
      [{ role: "user", content: "how do I reset my password" }],
      { ssoToken: "a.b.c", executionId: "exec-2", userId: "user-1" },
      async () => {},
      async () => {},
    );

    // Two unrelated questions → no semantic hit despite the shared prompt.
    expect(calls).toBe(2);
    // The system prompt is not part of the embedding text any more: every text
    // handed to the embedder (lookup and store) is only the last user message.
    expect([...new Set(embedded)].sort()).toEqual([
      "user: how do I reset my password",
      "user: what is the capital of france",
    ]);
    for (const text of embedded) {
      expect(text).not.toContain("SYSTEM-PROMPT-MARKER");
      expect(text).not.toContain("policy");
    }
  });

  test.each([
    ["no user identity", {}, {}, 2],
    ["one API key, no user identity", { apiKeyId: "key-1" }, { apiKeyId: "key-1" }, 2],
    ["the same user ID", { userId: "alice" }, { userId: "alice" }, 1],
    ["the same e-mail address", { userEmail: "alice@example.com" }, { userEmail: "alice@example.com" }, 1],
    ["different users on one API key", { apiKeyId: "key-1", userId: "alice" }, { apiKeyId: "key-1", userId: "bob" }, 2],
  ])("semantic reuse with %s", async (_name, firstIdentity, secondIdentity, expectedCalls) => {
    // Tenant isolation is off in `baseConfig`, so callers without an identity
    // share the sentinel scopes. They must still not share similar answers.
    const semCache = createSemanticCache(
      { enabled: true, threshold: 0.9, ttlSeconds: 300 },
      { embed: async (text) => (text.includes("hi") ? [1, 0, 0] : [0.99, 0.01, 0]) },
    );
    if (semCache === undefined) throw new Error("expected the semantic cache to be enabled");
    let calls = 0;
    const answer = mockLlmFactory(["Paris"]);
    const engine = createGraphEngine(
      {
        ...baseConfig,
        defaultLlm: {
          provider: "openai",
          model: "mock-model",
          parameters: { temperature: 0 },
        },
      },
      {
        flowRegistry: singleNodeRegistry(flow),
        llmProviderFactory: (...args: Parameters<typeof answer>) => {
          calls++;
          return answer(...args);
        },
        semanticCache: semCache,
      },
    );
    for (const [content, executionId, identity] of [
      ["hi", "exec-first", firstIdentity],
      ["different but similar", "exec-second", secondIdentity],
    ] as const) {
      await engine.executeFlow(
        "g-flow",
        [{ role: "user", content }],
        { ssoToken: "a.b.c", executionId, ...identity },
        async () => {},
        async () => {},
      );
    }
    expect(calls).toBe(expectedCalls);
  });

  test("a prompt without a user message is not semantically cached", async () => {
    let lookups = 0;
    let stores = 0;
    const inner = createSemanticCache(
      { enabled: true, threshold: 0.9, ttlSeconds: 300 },
      { embed: async () => [1, 0, 0] },
    );
    if (inner === undefined) throw new Error("expected the semantic cache to be enabled");
    const semCache: SemanticCache = {
      enabled: inner.enabled,
      isCacheable: (opts) => inner.isCacheable(opts),
      get: async (input) => {
        lookups++;
        return inner.get(input);
      },
      set: async (input, value) => {
        stores++;
        await inner.set(input, value);
      },
      eraseUser: (tenantScope, userScope) =>
        inner.eraseUser(tenantScope, userScope),
    };

    const engine = createGraphEngine(
      {
        ...baseConfig,
        defaultLlm: {
          provider: "openai",
          model: "mock-model",
          parameters: { temperature: 0 },
        },
      },
      {
        // `allowTrailingAssistantTurn` keeps the engine from appending its own
        // user turn, so the prompt really does have no user role.
        flowRegistry: singleNodeRegistry(flowWithoutUserTurn),
        llmProviderFactory: mockLlmFactory(["Paris"]),
        semanticCache: semCache,
      },
    );

    const chunks: ChatCompletionChunk[] = [];
    await engine.executeFlow(
      "g-flow",
      [{ role: "assistant", content: "no user turn here" }],
      { ssoToken: "a.b.c", executionId: "exec-1", userId: "user-1" },
      async (c) => {
        chunks.push(c);
      },
      async () => {},
    );
    expect(chunks.map((c) => c.choices[0]?.delta?.content ?? "").join("")).toBe(
      "Paris",
    );
    expect(lookups).toBe(0);
    expect(stores).toBe(0);
  });
});
