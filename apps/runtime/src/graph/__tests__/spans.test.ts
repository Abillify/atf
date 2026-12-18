// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Unit tests for graph-engine/spans.ts — FlowSpanManager
 *
 * Validates: Requirements 5.1
 */

import { describe, test, expect } from "bun:test";
import { createFlowSpanManager } from "../graph-engine/spans.js";
import { createTracer } from "../../observability/tracing.js";
import type { Span, SpanContext, Tracer } from "../../observability/tracing.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Creates a no-op tracer for testing span lifecycle without export. */
function noopTracer() {
  return createTracer({ tracingEnabled: false });
}

/** Creates a real (enabled) tracer without an endpoint (logs spans only). */
function enabledTracer() {
  return createTracer({ tracingEnabled: true, otelServiceName: "test" });
}

interface StartedSpan {
  name: string;
  attributes: Record<string, string | number | boolean>;
}

/**
 * A minimal enabled tracer that records every `startSpan` call (name and
 * initial attributes) without exporting. Used to assert span naming.
 */
function recordingTracer(): {
  tracer: Tracer;
  started: StartedSpan[];
} {
  const started: StartedSpan[] = [];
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
      const attributes: Record<string, string | number | boolean> = {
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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("FlowSpanManager", () => {
  test("creates a flow span with correct context propagation", () => {
    const tracer = enabledTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "test-flow",
      executionId: "exec-1",
      tenantId: "tenant-a",
    });

    const ctx = mgr.flowSpanContext;
    expect(ctx.traceId).toHaveLength(32);
    expect(ctx.spanId).toHaveLength(16);
    expect(ctx.sampled).toBe(true);

    mgr.endFlow("ok");
  });

  test("creates child node spans linked to the flow span", () => {
    const tracer = enabledTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "flow-1",
      executionId: "exec-2",
    });

    const nodeSpan = mgr.startNodeSpan("node-a");
    const nodeCtx = nodeSpan.spanContext();

    // Node span shares the same traceId as the flow span (parent-child relationship).
    expect(nodeCtx.traceId).toBe(mgr.flowSpanContext.traceId);
    // But has its own unique spanId.
    expect(nodeCtx.spanId).not.toBe(mgr.flowSpanContext.spanId);
    expect(nodeCtx.spanId).toHaveLength(16);

    mgr.endNodeSpan("node-a", "ok");
    mgr.endFlow("ok");
  });

  test("getNodeSpan returns the active span", () => {
    const tracer = enabledTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "flow-1",
      executionId: "exec-3",
    });

    expect(mgr.getNodeSpan("node-x")).toBeUndefined();

    mgr.startNodeSpan("node-x");
    expect(mgr.getNodeSpan("node-x")).toBeDefined();

    mgr.endNodeSpan("node-x", "ok");
    // After ending, the span is no longer tracked.
    expect(mgr.getNodeSpan("node-x")).toBeUndefined();

    mgr.endFlow("ok");
  });

  test("endNodeSpan with error sets error status", () => {
    const tracer = enabledTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "flow-1",
      executionId: "exec-4",
    });

    mgr.startNodeSpan("failing-node");
    // Should not throw
    mgr.endNodeSpan("failing-node", "error", "something went wrong", {
      "aiperator.latency_ms": 42,
    });

    mgr.endFlow("error");
  });

  test("endFlow closes all dangling node spans", () => {
    const tracer = enabledTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "flow-1",
      executionId: "exec-5",
    });

    mgr.startNodeSpan("node-1");
    mgr.startNodeSpan("node-2");
    // Don't explicitly end the node spans — endFlow should handle it.
    mgr.endFlow("ok");

    // After endFlow, node spans are no longer accessible.
    expect(mgr.getNodeSpan("node-1")).toBeUndefined();
    expect(mgr.getNodeSpan("node-2")).toBeUndefined();
  });

  test("endFlow is idempotent", () => {
    const tracer = enabledTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "flow-1",
      executionId: "exec-6",
    });

    mgr.endFlow("ok");
    // Second call should not throw.
    mgr.endFlow("error");
  });

  test("recordFlowException does not throw", () => {
    const tracer = enabledTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "flow-1",
      executionId: "exec-7",
    });

    mgr.recordFlowException(new Error("test error"));
    mgr.recordFlowException("string error");
    mgr.endFlow("error");
  });

  test("works with a no-op tracer (zero-cost path)", () => {
    const tracer = noopTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "flow-noop",
      executionId: "exec-noop",
    });

    const nodeSpan = mgr.startNodeSpan("node-noop");
    expect(nodeSpan).toBeDefined();

    mgr.endNodeSpan("node-noop", "ok");
    mgr.endFlow("ok");
  });

  test("respects parent trace context for cross-service correlation", () => {
    const tracer = enabledTracer();
    const parentContext: SpanContext = {
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      sampled: true,
    };

    const mgr = createFlowSpanManager(tracer, {
      flowId: "flow-child",
      executionId: "exec-child",
      parentContext,
    });

    // The flow span inherits the parent's traceId.
    expect(mgr.flowSpanContext.traceId).toBe("a".repeat(32));
    // But has its own spanId.
    expect(mgr.flowSpanContext.spanId).not.toBe("b".repeat(16));

    mgr.endFlow("ok");
  });

  test("startNodeSpan accepts custom attributes", () => {
    const tracer = enabledTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "flow-attrs",
      executionId: "exec-attrs",
    });

    // Should not throw when passing extra attributes.
    const span = mgr.startNodeSpan(
      "node-typed",
      { nodeType: "llm" },
      { "aiperator.node_type": "llm" },
    );
    expect(span).toBeDefined();

    mgr.endNodeSpan("node-typed", "ok");
    mgr.endFlow("ok");
  });

  // -------------------------------------------------------------------------
  // Span names after the OTel GenAI conventions (ADR 0076, WS22-T02a)
  // -------------------------------------------------------------------------

  test("flow span is named invoke_workflow with operation/agent attributes", () => {
    const { tracer, started } = recordingTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "support-flow",
      executionId: "exec-names",
    });

    expect(started[0]?.name).toBe("invoke_workflow support-flow");
    expect(started[0]?.attributes["gen_ai.operation.name"]).toBe(
      "invoke_workflow",
    );
    expect(started[0]?.attributes["gen_ai.agent.name"]).toBe("support-flow");
    // Rename-stable attributes are unchanged (D-15: no legacy name anywhere).
    expect(started[0]?.attributes["aiperator.flow_id"]).toBe("support-flow");

    mgr.endFlow("ok");
  });

  // -------------------------------------------------------------------------
  // gen_ai.conversation.id on the flow span (WS22-T07, ADR 0076)
  // -------------------------------------------------------------------------

  test("flow span carries gen_ai.conversation.id when a session id exists", () => {
    const { tracer, started } = recordingTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "support-flow",
      executionId: "exec-conv",
      conversationId: "sess-42",
    });

    expect(started[0]?.attributes["gen_ai.conversation.id"]).toBe("sess-42");
    // The execution id stays in its own attribute, never in the conversation id.
    expect(started[0]?.attributes["aiperator.execution_id"]).toBe("exec-conv");

    mgr.endFlow("ok");
  });

  test("flow span omits gen_ai.conversation.id without a session", () => {
    const { tracer, started } = recordingTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "support-flow",
      executionId: "exec-no-session",
    });

    // No session on the request: the attribute must be absent — not the
    // execution id, not an empty string (ADR 0076).
    expect(
      "gen_ai.conversation.id" in (started[0]?.attributes ?? {}),
    ).toBe(false);

    mgr.endFlow("ok");
  });

  // -------------------------------------------------------------------------
  // Child-span budget (WS22-T08, ADR 0076)
  // -------------------------------------------------------------------------

  test("child-span budget: 2000 children pass, further ones drop and count", () => {
    const { tracer, started } = recordingTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "flow-budget",
      executionId: "exec-budget",
    });

    for (let i = 0; i < 2000; i += 1) {
      expect(mgr.tryAcquireChildSpan()).toBe(true);
    }
    // Bound reached: further children are refused and counted on the flow span.
    expect(mgr.tryAcquireChildSpan()).toBe(false);
    expect(mgr.tryAcquireChildSpan()).toBe(false);
    expect(started[0]?.attributes["atf.spans_dropped"]).toBe(2);

    mgr.endFlow("ok");
  });

  test("startNodeSpan returns a no-op span past the budget", () => {
    const { tracer, started } = recordingTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "flow-budget",
      executionId: "exec-budget",
    });

    // Exhaust the budget with node spans (each startNodeSpan takes a slot).
    for (let i = 0; i < 2000; i += 1) {
      const span = mgr.startNodeSpan(`n${i}`);
      expect(span).toBeDefined();
    }
    const before = started.length;
    const dropped = mgr.startNodeSpan("over-budget");
    // No real span is started for the over-budget node …
    expect(started.length).toBe(before);
    // … but the API stays total (a no-op span is returned) and closing it is a
    // no-op.
    expect(dropped).toBeDefined();
    expect(() => mgr.endNodeSpan("over-budget", "ok")).not.toThrow();

    mgr.endFlow("ok");
  });

  test("node span names follow the ADR 0076 type table", () => {
    const { tracer, started } = recordingTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "f",
      executionId: "e",
    });

    mgr.startNodeSpan("agent", { nodeType: "agent-harness" });
    mgr.startNodeSpan("loop", { nodeType: "llm", tools: ["crm/lookup"] });
    mgr.startNodeSpan("plain", { nodeType: "llm" });
    mgr.startNodeSpan("classify", { nodeType: "classifier" });
    mgr.startNodeSpan("call", { nodeType: "tool", tools: ["crm/lookup"] });
    mgr.startNodeSpan("search", { nodeType: "retrieval" });
    mgr.startNodeSpan("planner", { nodeType: "plan" });
    mgr.startNodeSpan("branch", { nodeType: "router" });
    mgr.startNodeSpan("custom", { nodeType: "acme-handler" });
    mgr.startNodeSpan("unknown-type");

    // started[0] is the flow span; the node spans follow in call order.
    expect(started.slice(1).map((s) => s.name)).toEqual([
      "invoke_agent f/agent",
      "invoke_agent f/loop",
      "llm plain",
      "classifier classify",
      "execute_tool crm/lookup",
      "retrieval",
      "plan planner",
      "router branch",
      "acme-handler custom",
      "node unknown-type",
    ]);

    // Structural containers (plain llm, classifier, router) carry no
    // gen_ai.operation.name — GenAI backends must not count them as calls.
    const byName = new Map(started.map((s) => [s.name, s.attributes]));
    expect(byName.get("llm plain")?.["gen_ai.operation.name"]).toBeUndefined();
    expect(
      byName.get("classifier classify")?.["gen_ai.operation.name"],
    ).toBeUndefined();
    expect(byName.get("invoke_agent f/loop")?.["gen_ai.agent.name"]).toBe(
      "f/loop",
    );
    expect(byName.get("execute_tool crm/lookup")?.["gen_ai.tool.name"]).toBe(
      "crm/lookup",
    );
    expect(byName.get("retrieval")?.["gen_ai.operation.name"]).toBe(
      "retrieval",
    );
    // aiperator.node_id stays the rename-stable grouping filter.
    expect(byName.get("retrieval")?.["aiperator.node_id"]).toBe("search");

    mgr.endFlow("ok");
  });

  test("tool node without declared tools falls back to the node id", () => {
    const { tracer, started } = recordingTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "f",
      executionId: "e",
    });

    mgr.startNodeSpan("lookup", { nodeType: "tool" });
    expect(started[1]?.name).toBe("execute_tool lookup");

    mgr.endNodeSpan("lookup", "ok");
    mgr.endFlow("ok");
  });

  test("endNodeSpan on unknown nodeId is a no-op", () => {
    const tracer = enabledTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: "flow-safe",
      executionId: "exec-safe",
    });

    // Should not throw for an untracked nodeId.
    mgr.endNodeSpan("nonexistent", "ok");
    mgr.endFlow("ok");
  });
});
