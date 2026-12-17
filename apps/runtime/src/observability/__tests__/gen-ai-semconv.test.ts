// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for OTel GenAI semantic-convention helpers
 * (`src/observability/gen-ai-semconv.ts`).
 */

import { describe, expect, it } from "bun:test";
import {
  endWithError,
  GEN_AI_ATTRS,
  genAiSpanName,
  genAiSystem,
  setGenAiRequestAttributes,
  setGenAiResponseAttributes,
  startAgentSpan,
  startLlmSpan,
  startToolSpan,
} from "../gen-ai-semconv.js";
import { createTracer, type Span, type Tracer } from "../tracing.js";

/** Minimal Span stub that records attribute writes. */
function recordingSpan(): { span: Span; attrs: Record<string, unknown> } {
  const attrs: Record<string, unknown> = {};
  const span: Span = {
    spanContext: () => ({
      traceId: "0".repeat(32),
      spanId: "0".repeat(16),
      sampled: true,
    }),
    setAttribute(key, value) {
      attrs[key] = value;
      return this;
    },
    setAttributes(a) {
      Object.assign(attrs, a);
      return this;
    },
    setStatus() {
      return this;
    },
    recordException() {
      return this;
    },
    updateName() {
      return this;
    },
    end() {
      /* no-op */
    },
  };
  return { span, attrs };
}

/** Enabled tracer recording the name + attributes of every started span. */
function recordingTracer(): {
  tracer: Tracer;
  started: {
    name: string;
    attributes: Record<string, unknown>;
    startTime?: number;
    kind?: string;
    parent?: unknown;
  }[];
} {
  const started: {
    name: string;
    attributes: Record<string, unknown>;
    startTime?: number;
    kind?: string;
    parent?: unknown;
  }[] = [];
  const tracer: Tracer = {
    enabled: true,
    startSpan(name, opts) {
      started.push({
        name,
        attributes: { ...(opts?.attributes ?? {}) },
        ...(opts?.startTime !== undefined ? { startTime: opts.startTime } : {}),
        ...(opts?.kind !== undefined ? { kind: opts.kind } : {}),
        ...(opts?.parent !== undefined ? { parent: opts.parent } : {}),
      });
      const { span } = recordingSpan();
      return span;
    },
    flush: async () => {},
    shutdown: async () => {},
  };
  return { tracer, started };
}

describe("genAiSystem", () => {
  it("maps internal providers to conventional system values", () => {
    expect(genAiSystem("openai")).toBe("openai");
    expect(genAiSystem("google")).toBe("gcp.gemini");
    expect(genAiSystem("azure")).toBe("azure.ai.openai");
    expect(genAiSystem("bedrock")).toBe("aws.bedrock");
    expect(genAiSystem("ollama")).toBe("ollama");
  });
  it("passes through unknown providers", () => {
    expect(genAiSystem("custom")).toBe("custom");
  });
});

describe("genAiSpanName", () => {
  it("follows the '{operation} {model}' convention", () => {
    expect(genAiSpanName("chat", "gpt-4o-mini")).toBe("chat gpt-4o-mini");
    expect(genAiSpanName("embeddings", "text-embedding-3-small")).toBe(
      "embeddings text-embedding-3-small",
    );
  });
});

describe("setGenAiRequestAttributes", () => {
  it("sets provider, operation, model and optional sampling params", () => {
    const { span, attrs } = recordingSpan();
    setGenAiRequestAttributes(span, {
      provider: "openai",
      model: "gpt-4o",
      temperature: 0.7,
      maxTokens: 1024,
    });
    expect(attrs[GEN_AI_ATTRS.providerName]).toBe("openai");
    expect(attrs[GEN_AI_ATTRS.operationName]).toBe("chat");
    expect(attrs[GEN_AI_ATTRS.requestModel]).toBe("gpt-4o");
    expect(attrs[GEN_AI_ATTRS.requestTemperature]).toBe(0.7);
    expect(attrs[GEN_AI_ATTRS.requestMaxTokens]).toBe(1024);
  });

  it("no longer writes the retired gen_ai.system (ADR 0076)", () => {
    const { span, attrs } = recordingSpan();
    setGenAiRequestAttributes(span, { provider: "openai", model: "gpt-4o" });
    expect(attrs["gen_ai.provider.name"]).toBe("openai");
    expect(attrs["gen_ai.system"]).toBeUndefined();
  });

  it("omits sampling params when unset", () => {
    const { span, attrs } = recordingSpan();
    setGenAiRequestAttributes(span, { provider: "ollama", model: "llama3.2" });
    expect(attrs[GEN_AI_ATTRS.requestTemperature]).toBeUndefined();
    expect(attrs[GEN_AI_ATTRS.requestMaxTokens]).toBeUndefined();
  });
});

describe("setGenAiResponseAttributes", () => {
  it("sets usage, response model, finish reasons and cost", () => {
    const { span, attrs } = recordingSpan();
    setGenAiResponseAttributes(span, {
      model: "gpt-4o-2024",
      inputTokens: 120,
      outputTokens: 40,
      finishReasons: ["stop"],
      cost: 0.0012,
    });
    expect(attrs[GEN_AI_ATTRS.responseModel]).toBe("gpt-4o-2024");
    expect(attrs[GEN_AI_ATTRS.usageInputTokens]).toBe(120);
    expect(attrs[GEN_AI_ATTRS.usageOutputTokens]).toBe(40);
    expect(attrs[GEN_AI_ATTRS.responseFinishReasons]).toBe("stop");
    expect(attrs[GEN_AI_ATTRS.usageCost]).toBe(0.0012);
  });

  it("ignores empty finish-reason arrays", () => {
    const { span, attrs } = recordingSpan();
    setGenAiResponseAttributes(span, { finishReasons: [] });
    expect(attrs[GEN_AI_ATTRS.responseFinishReasons]).toBeUndefined();
  });
});

describe("startLlmSpan", () => {
  it("returns a no-op span when tracing is disabled (no throw)", () => {
    const tracer = createTracer({ tracingEnabled: false });
    const span = startLlmSpan(tracer, {
      provider: "openai",
      model: "gpt-4o-mini",
    });
    expect(span).toBeDefined();
    span.end();
  });

  it("names the span chat <model> with client kind and request attributes", () => {
    const { tracer, started } = recordingTracer();
    startLlmSpan(tracer, {
      provider: "openai",
      model: "gpt-4o",
      temperature: 0.2,
      maxTokens: 512,
    });
    expect(started[0]?.name).toBe("chat gpt-4o");
    expect(started[0]?.kind).toBe("client");
    expect(started[0]?.attributes[GEN_AI_ATTRS.operationName]).toBe("chat");
    expect(started[0]?.attributes[GEN_AI_ATTRS.providerName]).toBe("openai");
    expect(started[0]?.attributes[GEN_AI_ATTRS.requestModel]).toBe("gpt-4o");
    expect(started[0]?.attributes[GEN_AI_ATTRS.requestTemperature]).toBe(0.2);
    expect(started[0]?.attributes[GEN_AI_ATTRS.requestMaxTokens]).toBe(512);
    // Retired attribute: must not come back (ADR 0076).
    expect(started[0]?.attributes["gen_ai.system"]).toBeUndefined();
  });

  it("backdates the span to req.startedAt so a late child keeps its duration", () => {
    const { tracer, started } = recordingTracer();
    const startedAt = 1_700_000_000_000;
    startLlmSpan(tracer, {
      provider: "openai",
      model: "gpt-4o",
      startedAt,
    });
    expect(started[0]?.startTime).toBe(startedAt);
  });

  it("omits startTime when the call start is unknown", () => {
    const { tracer, started } = recordingTracer();
    startLlmSpan(tracer, { provider: "openai", model: "gpt-4o" });
    expect(started[0]?.startTime).toBeUndefined();
  });

  it("passes the parent context through to the tracer", () => {
    const { tracer, started } = recordingTracer();
    const parent = {
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      sampled: true,
    };
    startLlmSpan(tracer, { provider: "openai", model: "gpt-4o" }, parent);
    expect(started[0]?.parent).toBe(parent);
  });
});

describe("usage attribute spelling (spec v0.1.0)", () => {
  it("uses gen_ai.usage.cache_read.input_tokens", () => {
    expect(GEN_AI_ATTRS.usageCachedInputTokens).toBe(
      "gen_ai.usage.cache_read.input_tokens",
    );
  });
});

describe("startToolSpan", () => {
  it("names the span execute_tool <toolRef> with spec attributes", () => {
    const { tracer, started } = recordingTracer();
    startToolSpan(tracer, {
      toolRef: "crm/lookup",
      callId: "call_42",
      toolType: "extension",
    });
    expect(started[0]?.name).toBe("execute_tool crm/lookup");
    expect(started[0]?.attributes[GEN_AI_ATTRS.operationName]).toBe(
      "execute_tool",
    );
    expect(started[0]?.attributes[GEN_AI_ATTRS.toolName]).toBe("crm/lookup");
    expect(started[0]?.attributes[GEN_AI_ATTRS.toolCallId]).toBe("call_42");
    expect(started[0]?.attributes[GEN_AI_ATTRS.toolType]).toBe("extension");
  });

  it("defaults the tool type to extension and omits an absent call id", () => {
    const { tracer, started } = recordingTracer();
    startToolSpan(tracer, { toolRef: "crm/lookup" });
    expect(started[0]?.attributes[GEN_AI_ATTRS.toolType]).toBe("extension");
    expect(started[0]?.attributes[GEN_AI_ATTRS.toolCallId]).toBeUndefined();
  });

  it("returns a no-op span when tracing is disabled (no throw)", () => {
    const tracer = createTracer({ tracingEnabled: false });
    const span = startToolSpan(tracer, { toolRef: "crm/lookup" });
    expect(span).toBeDefined();
    span.end();
  });
});

describe("startAgentSpan", () => {
  it("names the span invoke_agent <name> with agent.name", () => {
    const { tracer, started } = recordingTracer();
    startAgentSpan(tracer, {
      name: "orders/enrich",
      conversationId: "sess-7",
    });
    expect(started[0]?.name).toBe("invoke_agent orders/enrich");
    expect(started[0]?.attributes[GEN_AI_ATTRS.operationName]).toBe(
      "invoke_agent",
    );
    expect(started[0]?.attributes[GEN_AI_ATTRS.agentName]).toBe(
      "orders/enrich",
    );
    expect(started[0]?.attributes[GEN_AI_ATTRS.conversationId]).toBe("sess-7");
    // ADR 0076: no provider-assigned agent id exists, so none is written.
    expect(started[0]?.attributes["gen_ai.agent.id"]).toBeUndefined();
  });

  it("omits conversation.id when no session exists", () => {
    const { tracer, started } = recordingTracer();
    startAgentSpan(tracer, { name: "orders" });
    expect(started[0]?.attributes[GEN_AI_ATTRS.conversationId]).toBeUndefined();
  });
});

describe("endWithError", () => {
  it("records the error class name as error.type, never the message", () => {
    const attrs: Record<string, unknown> = {};
    let ended = false;
    let status = "unset";
    const { span } = recordingSpan();
    const guarded: Span = {
      ...span,
      setAttribute(key, value) {
        attrs[key] = value;
        return this;
      },
      setStatus(s) {
        status = s;
        return this;
      },
      end() {
        ended = true;
      },
    };
    endWithError(guarded, new TypeError("secret customer email x@y.z"));
    expect(attrs[GEN_AI_ATTRS.errorType]).toBe("TypeError");
    expect(status).toBe("error");
    expect(ended).toBe(true);
    // Canary: the message (which may carry user data) must not appear in
    // any attribute value (ADR 0076).
    for (const value of Object.values(attrs)) {
      expect(String(value)).not.toContain("secret customer email");
    }
  });

  it("prefers an explicit stable code and falls back to _OTHER", () => {
    const { span: s1, attrs: a1 } = recordingSpan();
    endWithError(s1, new Error("boom"), "tool_timeout");
    expect(a1[GEN_AI_ATTRS.errorType]).toBe("tool_timeout");

    const { span: s2, attrs: a2 } = recordingSpan();
    endWithError(s2, "plain string failure");
    expect(a2[GEN_AI_ATTRS.errorType]).toBe("_OTHER");
  });
});
