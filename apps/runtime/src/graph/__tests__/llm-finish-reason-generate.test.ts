// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS-22-T04d (generate paths): the provider finish reason reaches the per-call
 * `chat <model>` span for the NON-streaming call sites too — the classifier
 * node and the structured-output (`outputSchema`) path of the llm node.
 *
 * These go through `generateObject`/`generateText`, whose result carries a
 * single `finishReason`; the handler forwards it as a one-element
 * `finishReasons` at the response point of `setGenAiAttributes`. The tests run
 * the real engine with a mocked provider model and a recording tracer.
 */

import { describe, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import type { LanguageModelV3GenerateResult } from "@ai-sdk/provider";
import type { AppConfig } from "../../config/index.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { FlowRegistry } from "../flow-parser.js";
import { createGraphEngine } from "../graph-engine.js";
import { GEN_AI_ATTRS } from "../../observability/gen-ai-semconv.js";
import type { Span, SpanContext, Tracer } from "../../observability/tracing.js";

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
  llmRetryBackoffMs: 0,
  defaultLlm: { provider: "openai", model: "mock-model" },
};

interface RecordedSpan {
  name: string;
  attributes: Record<string, unknown>;
}

/** Enabled tracer recording every span's name and final attributes. */
function recordingTracer(): { tracer: Tracer; started: RecordedSpan[] } {
  const started: RecordedSpan[] = [];
  let counter = 0;
  const ctx = (id: number): SpanContext => ({
    traceId: "a".repeat(31) + id.toString(16),
    spanId: "b".repeat(15) + id.toString(16),
    sampled: true,
  });
  const tracer: Tracer = {
    enabled: true,
    startSpan(name, opts) {
      counter += 1;
      const attributes: Record<string, unknown> = {
        ...(opts?.attributes ?? {}),
      };
      started.push({ name, attributes });
      const self: Span = {
        spanContext: () => ctx(counter),
        setAttribute(key, value) {
          attributes[key] = value;
          return self;
        },
        setAttributes(attrs) {
          Object.assign(attributes, attrs);
          return self;
        },
        setStatus: () => self,
        recordException: () => self,
        updateName: () => self,
        end: () => {},
      };
      return self;
    },
    flush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
  return { tracer, started };
}

const usage = {
  inputTokens: {
    total: 7,
    noCache: undefined,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 3, text: undefined, reasoning: undefined },
};

/** doGenerate result carrying a specific unified finish reason. */
function generateResult(
  text: string,
  finish: string,
): LanguageModelV3GenerateResult {
  return {
    content: [{ type: "text", text }],
    finishReason: { unified: finish, raw: finish },
    usage,
    warnings: [],
  } as unknown as LanguageModelV3GenerateResult;
}

function singleNodeRegistry(flow: FlowDefinition): FlowRegistry {
  const map = new Map<string, FlowDefinition>([[flow.id, flow]]);
  return { get: (id) => map.get(id), list: () => [...map.values()] };
}

function chatSpans(started: RecordedSpan[]): RecordedSpan[] {
  return started.filter((s) => s.name.startsWith("chat "));
}

describe("per-call chat span · gen_ai.response.finish_reasons (generate paths)", () => {
  test("a classifier node reports its finish reason", async () => {
    const flow = {
      id: "fr-classifier-flow",
      name: "Finish reason classifier",
      nodes: [
        {
          id: "route",
          type: "classifier",
          systemPrompt: "Classify the request.",
          classifierSchema: {
            schema: {
              type: "object",
              properties: { route: { type: "string" } },
              required: ["route"],
            },
            classKey: "route",
          },
        },
      ],
      edges: [],
    } as unknown as FlowDefinition;
    const { tracer, started } = recordingTracer();
    const engine = createGraphEngine(baseConfig, {
      flowRegistry: singleNodeRegistry(flow),
      tracer,
      llmProviderFactory: () =>
        new MockLanguageModelV3({
          doGenerate: async () =>
            generateResult(
              JSON.stringify({ route: "default" }),
              "stop",
            ) as never,
        }),
    });
    await engine.executeFlow(
      flow.id,
      [{ role: "user", content: "hi" }],
      { ssoToken: "a.b.c", executionId: "exec-fr-cls" },
      async () => {},
      async () => {},
    );
    const chat = chatSpans(started);
    expect(chat.length).toBe(1);
    expect(chat[0]?.attributes[GEN_AI_ATTRS.responseFinishReasons]).toBe("stop");
  });

  test("a length cut-off on a classifier is reported, not swallowed", async () => {
    const flow = {
      id: "fr-classifier-length-flow",
      name: "Finish reason classifier length",
      nodes: [
        {
          id: "route",
          type: "classifier",
          systemPrompt: "Classify the request.",
          classifierSchema: {
            schema: {
              type: "object",
              properties: { route: { type: "string" } },
              required: ["route"],
            },
            classKey: "route",
          },
        },
      ],
      edges: [],
    } as unknown as FlowDefinition;
    const { tracer, started } = recordingTracer();
    const engine = createGraphEngine(baseConfig, {
      flowRegistry: singleNodeRegistry(flow),
      tracer,
      llmProviderFactory: () =>
        new MockLanguageModelV3({
          doGenerate: async () =>
            generateResult(
              JSON.stringify({ route: "default" }),
              "length",
            ) as never,
        }),
    });
    await engine.executeFlow(
      flow.id,
      [{ role: "user", content: "hi" }],
      { ssoToken: "a.b.c", executionId: "exec-fr-cls-len" },
      async () => {},
      async () => {},
    );
    const chat = chatSpans(started);
    expect(chat.length).toBe(1);
    expect(chat[0]?.attributes[GEN_AI_ATTRS.responseFinishReasons]).toBe(
      "length",
    );
  });

  test("a structured-output node reports its finish reason", async () => {
    const flow = {
      id: "fr-structured-flow",
      name: "Finish reason structured",
      nodes: [
        {
          id: "eval",
          type: "llm",
          systemPrompt: "Bewerte die Story.",
          llm: { provider: "openai", model: "mock-model" },
          config: {
            outputSchema: {
              name: "evaluation",
              schema: {
                type: "object",
                properties: { score: { type: "number" } },
                required: ["score"],
              },
            },
          },
        },
      ],
      edges: [],
    } as unknown as FlowDefinition;
    const { tracer, started } = recordingTracer();
    const engine = createGraphEngine(baseConfig, {
      flowRegistry: singleNodeRegistry(flow),
      tracer,
      llmProviderFactory: () =>
        new MockLanguageModelV3({
          doGenerate: async () =>
            generateResult(JSON.stringify({ score: 9 }), "stop") as never,
        }),
    });
    await engine.executeFlow(
      flow.id,
      [{ role: "user", content: "Story X" }],
      { ssoToken: "a.b.c", executionId: "exec-fr-struct" },
      async () => {},
      async () => {},
    );
    const chat = chatSpans(started);
    expect(chat.length).toBe(1);
    expect(chat[0]?.attributes[GEN_AI_ATTRS.responseFinishReasons]).toBe("stop");
  });
});
