// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the per-provider-call `chat <model>` span tracker
 * (`src/graph/graph-engine/llm-call-spans.ts`).
 */

import { describe, expect, it } from "bun:test";
import { GEN_AI_ATTRS } from "../../../observability/gen-ai-semconv.js";
import type { Span, Tracer } from "../../../observability/tracing.js";
import type { FlowSpanManager } from "../spans.js";
import { createLlmCallSpanTracker } from "../llm-call-spans.js";
import { createDelegationSpanRegistry } from "../delegation-spans.js";

/** A started span captured by the recording tracer. */
interface RecordedSpan {
  name: string;
  kind?: string;
  parent?: unknown;
  startTime?: number;
  attributes: Record<string, unknown>;
  ended: boolean;
}

/**
 * Build a tracer + node-span stub. `nodeSpans` maps a flow-node id to whether
 * its span is currently alive; the tracker looks spans up by the flow-node id
 * (state keys are reduced with `nodeIdOfStateKey`).
 */
function harness(opts?: {
  nodeSpans?: Record<string, boolean>;
  now?: () => number;
}): {
  tracer: Tracer;
  spanManager: FlowSpanManager;
  started: RecordedSpan[];
  nodeContext: { traceId: string; spanId: string; sampled: boolean };
} {
  const nodeSpans = opts?.nodeSpans ?? {};
  const started: RecordedSpan[] = [];
  let counter = 0;
  const nodeContext = {
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
    sampled: true,
  };

  const tracer: Tracer = {
    enabled: true,
    startSpan(name, spanOpts) {
      const rec: RecordedSpan = {
        name,
        attributes: { ...(spanOpts?.attributes ?? {}) },
        ended: false,
        ...(spanOpts?.kind !== undefined ? { kind: spanOpts.kind } : {}),
        ...(spanOpts?.parent !== undefined ? { parent: spanOpts.parent } : {}),
        ...(spanOpts?.startTime !== undefined
          ? { startTime: spanOpts.startTime }
          : {}),
      };
      started.push(rec);
      counter += 1;
      const span: Span = {
        spanContext: () => ({
          ...nodeContext,
          spanId: `llm${counter}`.padEnd(16, "0"),
        }),
        setAttribute(key, value) {
          rec.attributes[key] = value;
          return this;
        },
        setAttributes(a) {
          Object.assign(rec.attributes, a);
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
          rec.ended = true;
        },
      };
      return span;
    },
    flush: async () => {},
    shutdown: async () => {},
  };

  const spanManager = {
    flowSpanContext: nodeContext,
    getNodeSpan: (nodeId: string) =>
      nodeSpans[nodeId] === false
        ? undefined
        : ({ spanContext: () => nodeContext } as Span),
    // WS-22-T08: unlimited budget by default; budget tests override.
    tryAcquireChildSpan: () => true,
  } as unknown as FlowSpanManager;

  return { tracer, spanManager, started, nodeContext };
}

describe("createLlmCallSpanTracker", () => {
  it("emits one chat span pairing a request with its response", () => {
    const { tracer, spanManager, started, nodeContext } = harness();
    const tracker = createLlmCallSpanTracker({ tracer, spanManager });

    tracker.note("n1", { provider: "openai", model: "gpt-4o" });
    tracker.note("n1", undefined, { inputTokens: 100, outputTokens: 40 });

    expect(started).toHaveLength(1);
    const span = started[0];
    expect(span?.name).toBe("chat gpt-4o");
    expect(span?.kind).toBe("client");
    expect(span?.parent).toBe(nodeContext);
    expect(span?.attributes[GEN_AI_ATTRS.requestModel]).toBe("gpt-4o");
    expect(span?.attributes[GEN_AI_ATTRS.usageInputTokens]).toBe(100);
    expect(span?.attributes[GEN_AI_ATTRS.usageOutputTokens]).toBe(40);
    expect(span?.ended).toBe(true);
  });

  it("backdates the span to the request time so a late child keeps duration", () => {
    let clock = 1_000;
    const { tracer, spanManager, started } = harness({
      now: () => clock,
    });
    const tracker = createLlmCallSpanTracker({
      tracer,
      spanManager,
      now: () => clock,
    });

    tracker.note("n1", { provider: "openai", model: "gpt-4o" });
    clock = 2_500;
    tracker.note("n1", undefined, { inputTokens: 10, outputTokens: 5 });

    // The span is created at the response (clock 2500) but backdated to the
    // request (clock 1000), so it carries the call's real 1500 ms duration.
    expect(started[0]?.startTime).toBe(1_000);
  });

  it("honours an explicit req.startedAt over the tracker clock", () => {
    const { tracer, spanManager, started } = harness({ now: () => 9_999 });
    const tracker = createLlmCallSpanTracker({
      tracer,
      spanManager,
      now: () => 9_999,
    });
    tracker.note("n1", {
      provider: "openai",
      model: "gpt-4o",
      startedAt: 4_242,
    });
    tracker.note("n1", undefined, { inputTokens: 1, outputTokens: 1 });
    expect(started[0]?.startTime).toBe(4_242);
  });

  it("estimates per-call cost from the call's own usage", () => {
    const { tracer, spanManager, started } = harness();
    const tracker = createLlmCallSpanTracker({
      tracer,
      spanManager,
      pricing: { "openai/gpt-4o": { prompt: 10, completion: 20 } },
    });
    tracker.note("n1", { provider: "openai", model: "gpt-4o" });
    tracker.note("n1", undefined, { inputTokens: 1_000, outputTokens: 500 });
    // (1000/1e6)*10 + (500/1e6)*20 = 0.01 + 0.01 = 0.02
    expect(started[0]?.attributes[GEN_AI_ATTRS.usageCost]).toBe(0.02);
  });

  it("omits cost when the model has no known price", () => {
    const { tracer, spanManager, started } = harness();
    const tracker = createLlmCallSpanTracker({ tracer, spanManager });
    tracker.note("n1", { provider: "ollama", model: "llama-local" });
    tracker.note("n1", undefined, { inputTokens: 1_000, outputTokens: 500 });
    expect(started[0]?.attributes[GEN_AI_ATTRS.usageCost]).toBeUndefined();
  });

  it("drops a response with no pending request and no model to name it", () => {
    const { tracer, spanManager, started } = harness();
    const tracker = createLlmCallSpanTracker({ tracer, spanManager });
    tracker.note("n1", undefined, { inputTokens: 10, outputTokens: 5 });
    expect(started).toHaveLength(0);
  });

  it("emits a span for a response-only report that carries the model", () => {
    const { tracer, spanManager, started } = harness();
    const tracker = createLlmCallSpanTracker({ tracer, spanManager });
    tracker.note("n1", undefined, {
      model: "gpt-4o",
      inputTokens: 10,
      outputTokens: 5,
    });
    expect(started).toHaveLength(1);
    expect(started[0]?.name).toBe("chat gpt-4o");
  });

  it("skips the call entirely when the node span is gone", () => {
    const { tracer, spanManager, started } = harness({
      nodeSpans: { n1: false },
    });
    const tracker = createLlmCallSpanTracker({ tracer, spanManager });
    tracker.note("n1", { provider: "openai", model: "gpt-4o" });
    tracker.note("n1", undefined, { inputTokens: 10, outputTokens: 5 });
    expect(started).toHaveLength(0);
  });

  it("resolves a delegation state key to its flow-node span", () => {
    const { tracer, spanManager, started } = harness({
      nodeSpans: { child: true },
    });
    const tracker = createLlmCallSpanTracker({ tracer, spanManager });
    // A delegation instance reports under `child#1`; the parent must be the
    // `child` node span, not a per-instance span.
    tracker.note("child#1", { provider: "openai", model: "gpt-4o" });
    tracker.note("child#1", undefined, { inputTokens: 3, outputTokens: 2 });
    expect(started).toHaveLength(1);
    expect(started[0]?.name).toBe("chat gpt-4o");
  });

  it("a fresh request replaces a pending one (fallback candidate)", () => {
    const { tracer, spanManager, started } = harness();
    const tracker = createLlmCallSpanTracker({ tracer, spanManager });
    tracker.note("n1", { provider: "openai", model: "gpt-4o" });
    tracker.note("n1", { provider: "anthropic", model: "claude-3" });
    tracker.note("n1", undefined, { inputTokens: 10, outputTokens: 5 });
    // Only the surviving (fallback) request produces a span.
    expect(started).toHaveLength(1);
    expect(started[0]?.name).toBe("chat claude-3");
    expect(started[0]?.attributes[GEN_AI_ATTRS.providerName]).toBe("anthropic");
  });

  it("sweepAll closes a request that never got a response", () => {
    const { tracer, spanManager, started } = harness();
    const tracker = createLlmCallSpanTracker({ tracer, spanManager });
    tracker.note("n1", { provider: "openai", model: "gpt-4o" });
    tracker.sweepAll();
    expect(started).toHaveLength(1);
    expect(started[0]?.name).toBe("chat gpt-4o");
    expect(started[0]?.ended).toBe(true);
    // No usage was reported, so no cost attribute is written.
    expect(started[0]?.attributes[GEN_AI_ATTRS.usageCost]).toBeUndefined();
  });

  it("sweepAll is idempotent and clears pending calls", () => {
    const { tracer, spanManager, started } = harness();
    const tracker = createLlmCallSpanTracker({ tracer, spanManager });
    tracker.note("n1", { provider: "openai", model: "gpt-4o" });
    tracker.sweepAll();
    tracker.sweepAll();
    expect(started).toHaveLength(1);
  });

  it("sweepAll skips an open call whose node span already ended", () => {
    const { tracer, spanManager, started } = harness({
      nodeSpans: { n1: false },
    });
    const tracker = createLlmCallSpanTracker({ tracer, spanManager });
    tracker.note("n1", { provider: "openai", model: "gpt-4o" });
    tracker.sweepAll();
    expect(started).toHaveLength(0);
  });

  it("pairs a cache-hit response with the earlier request (documented)", () => {
    // The llm handler reports the request before its cache lookup; a cache hit
    // then reports usage without a provider call. The tracker pairs them into
    // one span — the tokens are real, only the "call" framing is approximate.
    const { tracer, spanManager, started } = harness();
    const tracker = createLlmCallSpanTracker({ tracer, spanManager });
    tracker.note("n1", { provider: "openai", model: "gpt-4o" });
    tracker.note("n1", undefined, { inputTokens: 50, outputTokens: 20 });
    expect(started).toHaveLength(1);
    expect(started[0]?.attributes[GEN_AI_ATTRS.usageInputTokens]).toBe(50);
  });

  it("tracks each node instance independently", () => {
    const { tracer, spanManager, started } = harness();
    const tracker = createLlmCallSpanTracker({ tracer, spanManager });
    tracker.note("a", { provider: "openai", model: "gpt-4o" });
    tracker.note("b", { provider: "openai", model: "gpt-4o-mini" });
    tracker.note("a", undefined, { inputTokens: 1, outputTokens: 1 });
    tracker.note("b", undefined, { inputTokens: 2, outputTokens: 2 });
    expect(started).toHaveLength(2);
    expect(started.map((s) => s.name)).toEqual([
      "chat gpt-4o",
      "chat gpt-4o-mini",
    ]);
  });

  it("parents chat spans to an open delegation transfer span", () => {
    const { tracer, spanManager, started, nodeContext } = harness();
    const delegationSpan = createDelegationSpanRegistry({ tracer, spanManager });
    delegationSpan.open({
      parentStateKey: "harness",
      target: "worker",
      instance: "t1",
    });
    const transferContext = delegationSpan.parentFor("worker#t1");
    expect(transferContext).toBeDefined();
    expect(transferContext).not.toEqual(nodeContext);
    const tracker = createLlmCallSpanTracker({ tracer, spanManager, delegationSpan });
    tracker.note("worker#t1", { provider: "openai", model: "gpt-4o" });
    tracker.note("worker#t1", undefined, { inputTokens: 5, outputTokens: 5 });
    // started[0] is the transfer span, started[1] the chat span under it.
    expect(started).toHaveLength(2);
    expect(started[1]?.name).toBe("chat gpt-4o");
    expect(started[1]?.parent).toEqual(transferContext);
    // Outside the delegation instance the node span is the parent again.
    tracker.note("other", { provider: "openai", model: "gpt-4o" });
    tracker.note("other", undefined, { inputTokens: 1, outputTokens: 1 });
    expect(started[2]?.parent).toEqual(nodeContext);
  });
});
