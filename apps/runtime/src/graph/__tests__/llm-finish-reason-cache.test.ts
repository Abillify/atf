// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS-22-T04d (response-cache path): a cached answer replays the finish reason
 * the live call reported.
 *
 * When a streamed answer is written to the response cache, the LAST step's
 * finish reason is stored on the entry; a later cache hit forwards it as a
 * one-element `finishReasons` at the response point of `setGenAiAttributes`,
 * so `gen_ai.response.finish_reasons` appears on the hit's `chat <model>` span
 * exactly as it did on the miss. The tests run the real engine twice against
 * one cache — first a miss (provider call), then a hit (no provider call).
 */

import { describe, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import type { AppConfig } from "../../config/index.js";
import type { FlowDefinition } from "../../types/flow.js";
import { createGraphEngine } from "../graph-engine.js";
import { createResponseCache } from "../response-cache.js";
import { GEN_AI_ATTRS } from "../../observability/gen-ai-semconv.js";
import type { Span, SpanContext, Tracer } from "../../observability/tracing.js";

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
  llmRetryBackoffMs: 0,
  defaultLlm: { provider: "openai", model: "mock-model" },
};

const flow: FlowDefinition = {
  id: "fr-cache-flow",
  name: "Finish reason cache",
  nodes: [
    {
      id: "n1",
      type: "llm",
      llm: {
        provider: "openai",
        model: "small",
        parameters: { temperature: 0 },
      },
    },
  ],
  edges: [],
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

function chatSpans(started: RecordedSpan[]): RecordedSpan[] {
  return started.filter((s) => s.name.startsWith("chat "));
}

function stream(finish: "stop" | "length") {
  return {
    stream: new ReadableStream({
      start(controller: ReadableStreamDefaultController<unknown>) {
        controller.enqueue({ type: "text-start", id: "1" });
        controller.enqueue({ type: "text-delta", id: "1", delta: "answer" });
        controller.enqueue({ type: "text-end", id: "1" });
        controller.enqueue({
          type: "finish",
          finishReason: { unified: finish, raw: finish },
          usage: {
            inputTokens: {
              total: 100,
              noCache: undefined,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: { total: 50, text: undefined, reasoning: undefined },
          },
        });
        controller.close();
      },
    }),
  } as unknown as import("@ai-sdk/provider").LanguageModelV3StreamResult;
}

describe("per-call chat span · gen_ai.response.finish_reasons (response cache)", () => {
  test("a cache hit replays the reason the live call reported", async () => {
    const { tracer, started } = recordingTracer();
    let providerCalls = 0;
    const engine = createGraphEngine(config, {
      flowRegistry: {
        get: (id) => (id === flow.id ? flow : undefined),
        list: () => [flow],
      },
      tracer,
      llmProviderFactory: () =>
        new MockLanguageModelV3({
          doStream: async () => {
            providerCalls += 1;
            return stream("stop");
          },
        }),
      responseCache: createResponseCache({ enabled: true }),
    });

    // First run: a miss — the provider answers and the entry is written.
    await engine.executeFlow(
      flow.id,
      [{ role: "user", content: "same question" }],
      { ssoToken: "a.b.c", executionId: "exec-fr-cache-1" },
      async () => {},
      async () => {},
    );
    const missSpans = chatSpans(started);
    expect(missSpans.length).toBe(1);
    expect(missSpans[0]?.attributes[GEN_AI_ATTRS.responseFinishReasons]).toBe(
      "stop",
    );

    // Second run: a hit — no provider call, the reason comes from the entry.
    started.length = 0;
    await engine.executeFlow(
      flow.id,
      [{ role: "user", content: "same question" }],
      { ssoToken: "a.b.c", executionId: "exec-fr-cache-2" },
      async () => {},
      async () => {},
    );
    expect(providerCalls).toBe(1);
    const hitSpans = chatSpans(started);
    expect(hitSpans.length).toBe(1);
    expect(hitSpans[0]?.attributes[GEN_AI_ATTRS.responseFinishReasons]).toBe(
      "stop",
    );
  });
});
