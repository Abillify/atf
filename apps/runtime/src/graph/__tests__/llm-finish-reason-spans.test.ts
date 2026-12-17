// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS-22-T04d: the provider finish reason reaches the per-call `chat <model>`
 * span as `gen_ai.response.finish_reasons`.
 *
 * The reason is read off each streamed `finish-step` part in
 * `runAttemptStream` (into `attemptUsage.finishReasons`) and reported at the
 * attempt's response point of `setGenAiAttributes`; the T04 tracker turns the
 * request/response pair into the child span. These tests run the real engine
 * with a mocked provider model and a recording tracer, so they cover the whole
 * chain rather than one function in isolation.
 */

import { describe, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import type { AppConfig } from "../../config/index.js";
import type { FlowDefinition, LlmConfig } from "../../types/flow.js";
import type { FlowRegistry } from "../flow-parser.js";
import { createGraphEngine } from "../graph-engine.js";
import type { McpWrapperService } from "../../mcp/mcp-wrapper.js";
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

type UnifiedFinish = "stop" | "length" | "tool-calls";

/** Stream one text block, ending with the given unified finish reason. */
function textStream(answer: string, finish: UnifiedFinish) {
  return new ReadableStream({
    start(controller: ReadableStreamDefaultController<unknown>) {
      controller.enqueue({ type: "text-start", id: "t" });
      controller.enqueue({ type: "text-delta", id: "t", delta: answer });
      controller.enqueue({ type: "text-end", id: "t" });
      controller.enqueue({
        type: "finish",
        finishReason: { unified: finish, raw: finish },
        usage,
      });
      controller.close();
    },
  });
}

async function runLlmNode(
  model: MockLanguageModelV3,
  executionId: string,
): Promise<RecordedSpan[]> {
  const flow = {
    id: "finish-reason-flow",
    name: "Finish reason",
    nodes: [
      {
        id: "n1",
        type: "llm",
        llm: { provider: "openai", model: "mock-model" } as LlmConfig,
      },
    ],
    edges: [],
  } as unknown as FlowDefinition;
  const registry: FlowRegistry = {
    get: (id) => (id === flow.id ? flow : undefined),
    list: () => [flow],
  };
  const { tracer, started } = recordingTracer();
  const engine = createGraphEngine(baseConfig, {
    flowRegistry: registry,
    tracer,
    llmProviderFactory: () => model,
  });
  await engine.executeFlow(
    flow.id,
    [{ role: "user", content: "frage" }],
    { ssoToken: "a.b.c", executionId },
    async () => {},
    async () => {},
  );
  return started;
}

const chatSpans = (spans: RecordedSpan[]): RecordedSpan[] =>
  spans.filter((s) => s.name.startsWith("chat "));

describe("per-call chat span · gen_ai.response.finish_reasons", () => {
  test("a normal stop is reported on the chat span", async () => {
    const model = new MockLanguageModelV3({
      doStream: async () =>
        ({
          stream: textStream("Antwort.", "stop"),
        }) as unknown as import("@ai-sdk/provider").LanguageModelV3StreamResult,
    });
    const spans = await runLlmNode(model, "exec-fr-stop");
    const chat = chatSpans(spans);
    expect(chat.length).toBeGreaterThanOrEqual(1);
    expect(chat[0]?.attributes[GEN_AI_ATTRS.responseFinishReasons]).toBe(
      "stop",
    );
  });

  test("a length cut-off is reported, not just diagnosed", async () => {
    const model = new MockLanguageModelV3({
      doStream: async () =>
        ({
          stream: textStream("abgebrochen", "length"),
        }) as unknown as import("@ai-sdk/provider").LanguageModelV3StreamResult,
    });
    const spans = await runLlmNode(model, "exec-fr-length");
    const chat = chatSpans(spans);
    expect(chat.length).toBeGreaterThanOrEqual(1);
    expect(chat[0]?.attributes[GEN_AI_ATTRS.responseFinishReasons]).toBe(
      "length",
    );
  });

  test("a tool loop reports every step's reason, in order", async () => {
    const mcp: McpWrapperService = {
      connect: async () => {},
      reconnect: async () => {},
      listTools: async () => ["search"],
      getFilteredToolSchema: async (_server: string, tool: string) => ({
        name: tool,
        inputSchema: { type: "object", properties: {} },
      }),
      refreshSchemaIfChanged: async () => false,
      callTool: async () => ({ content: [{ type: "text", text: "ergebnis" }] }),
      getInstructions: () => undefined,
    } as unknown as McpWrapperService;
    let calls = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        const index = calls++;
        const stream =
          index === 0
            ? new ReadableStream({
                start(controller: ReadableStreamDefaultController<unknown>) {
                  controller.enqueue({
                    type: "tool-call",
                    toolCallId: "call-1",
                    toolName: "kb__search",
                    input: "{}",
                  });
                  controller.enqueue({
                    type: "finish",
                    finishReason: { unified: "tool-calls", raw: "tool-calls" },
                    usage,
                  });
                  controller.close();
                },
              })
            : textStream("Nach dem Tool.", "stop");
        return {
          stream,
        } as unknown as import("@ai-sdk/provider").LanguageModelV3StreamResult;
      },
    });
    const flow = {
      id: "finish-reason-tool-flow",
      name: "Finish reason tool loop",
      nodes: [
        {
          id: "n1",
          type: "llm",
          llm: { provider: "openai", model: "mock-model" } as LlmConfig,
          tools: ["kb/search"],
          config: { maxToolSteps: 2 },
        },
      ],
      edges: [],
    } as unknown as FlowDefinition;
    const registry: FlowRegistry = {
      get: (id) => (id === flow.id ? flow : undefined),
      list: () => [flow],
    };
    const { tracer, started } = recordingTracer();
    const engine = createGraphEngine(baseConfig, {
      flowRegistry: registry,
      tracer,
      mcpWrapper: mcp,
      llmProviderFactory: () => model,
    });
    await engine.executeFlow(
      flow.id,
      [{ role: "user", content: "frage" }],
      { ssoToken: "a.b.c", executionId: "exec-fr-tool" },
      async () => {},
      async () => {},
    );
    // Both steps belong to ONE provider attempt (the tool loop reuses the
    // stream), so the single chat span carries both reasons in stream order.
    const chat = chatSpans(started);
    expect(chat.length).toBe(1);
    expect(chat[0]?.attributes[GEN_AI_ATTRS.responseFinishReasons]).toBe(
      "tool-calls,stop",
    );
  });
});
