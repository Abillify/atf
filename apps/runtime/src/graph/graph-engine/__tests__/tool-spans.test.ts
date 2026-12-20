// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the shared `execute_tool` span wrapper
 * (`src/graph/graph-engine/tool-spans.ts`) — WS-22-T05 / ADR 0076.
 */

import { describe, expect, it } from "bun:test";
import { GEN_AI_ATTRS } from "../../../observability/gen-ai-semconv.js";
import type { Span, Tracer } from "../../../observability/tracing.js";
import type { FlowSpanManager } from "../spans.js";
import {
  createFlowSpanManager,
  MAX_CHILD_SPANS_PER_EXECUTION,
  SPANS_DROPPED_ATTR,
} from "../spans.js";
import {
  classifyToolOutcome,
  createToolSpanRunner,
  TOOL_OUTCOME_ATTR,
} from "../tool-spans.js";
import { createDelegationSpanRegistry } from "../delegation-spans.js";

interface RecordedSpan {
  name: string;
  kind?: string;
  parent?: unknown;
  attributes: Record<string, unknown>;
  status?: string;
  ended: boolean;
}

function harness(opts?: {
  enabled?: boolean;
  missingNodeSpan?: boolean;
}): {
  tracer: Tracer;
  spanManager: FlowSpanManager;
  started: RecordedSpan[];
  nodeContext: { traceId: string; spanId: string; sampled: boolean };
} {
  const enabled = opts?.enabled ?? true;
  const started: RecordedSpan[] = [];
  let counter = 0;
  const nodeContext = {
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
    sampled: true,
  };
  const tracer: Tracer = {
    enabled,
    startSpan(name, spanOpts) {
      const rec: RecordedSpan = {
        name,
        attributes: { ...(spanOpts?.attributes ?? {}) },
        ended: false,
        ...(spanOpts?.kind !== undefined ? { kind: spanOpts.kind } : {}),
        ...(spanOpts?.parent !== undefined ? { parent: spanOpts.parent } : {}),
      };
      started.push(rec);
      counter += 1;
      const span: Span = {
        spanContext: () => ({
          ...nodeContext,
          spanId: `tool${counter}`.padEnd(16, "0"),
        }),
        setAttribute(key, value) {
          rec.attributes[key] = value;
          return this;
        },
        setAttributes(a) {
          Object.assign(rec.attributes, a);
          return this;
        },
        setStatus(status) {
          rec.status = status;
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
    getNodeSpan: () =>
      opts?.missingNodeSpan === true
        ? undefined
        : ({ spanContext: () => nodeContext } as Span),
    // WS-22-T08: unlimited budget by default; budget tests override.
    tryAcquireChildSpan: () => true,
  } as unknown as FlowSpanManager;
  return { tracer, spanManager, started, nodeContext };
}

describe("classifyToolOutcome", () => {
  it("treats a plain value and a non-error object as ok", () => {
    expect(classifyToolOutcome("hello")).toBe("ok");
    expect(classifyToolOutcome({ content: "data" })).toBe("ok");
    expect(classifyToolOutcome(undefined)).toBe("ok");
  });

  it("maps a generic error result to error", () => {
    expect(classifyToolOutcome({ isError: true, error: "boom" })).toBe("error");
    expect(classifyToolOutcome({ isError: true })).toBe("error");
  });

  it("maps governance refusals to policy-denied", () => {
    for (const code of [
      "policy_denied",
      "egress_blocked",
      "external_guardrail_blocked",
      "approval_denied",
    ]) {
      expect(classifyToolOutcome({ isError: true, error: code })).toBe(
        "policy-denied",
      );
    }
  });

  it("maps approval continuations to approval-pending", () => {
    expect(
      classifyToolOutcome({ resultType: "input_required", content: "x" }),
    ).toBe("approval-pending");
    expect(
      classifyToolOutcome({ isError: true, error: "approval_pending" }),
    ).toBe("approval-pending");
  });
});

describe("createToolSpanRunner", () => {
  it("wraps a successful dispatch in an execute_tool span", async () => {
    const { tracer, spanManager, started, nodeContext } = harness();
    const runner = createToolSpanRunner({ tracer, spanManager });
    const result = await runner.run(
      { toolRef: "search/query", nodeId: "n1", callId: "call_9" },
      async () => ({ content: "found" }),
    );
    expect(result).toEqual({ content: "found" });
    expect(started).toHaveLength(1);
    const span = started[0];
    expect(span.name).toBe("execute_tool search/query");
    expect(span.kind).toBe("internal");
    expect(span.parent).toEqual(nodeContext);
    expect(span.attributes[GEN_AI_ATTRS.operationName]).toBe("execute_tool");
    expect(span.attributes[GEN_AI_ATTRS.toolName]).toBe("search/query");
    expect(span.attributes[GEN_AI_ATTRS.toolCallId]).toBe("call_9");
    expect(span.attributes[GEN_AI_ATTRS.toolType]).toBe("extension");
    expect(span.attributes[TOOL_OUTCOME_ATTR]).toBe("ok");
    expect(span.status).toBe("ok");
    expect(span.ended).toBe(true);
    expect(span.attributes[GEN_AI_ATTRS.errorType]).toBeUndefined();
  });

  it("records error outcome and error.type for a failed result", async () => {
    const { tracer, spanManager, started } = harness();
    const runner = createToolSpanRunner({ tracer, spanManager });
    await runner.run({ toolRef: "s/t", nodeId: "n1" }, async () => ({
      isError: true,
      error: "transport_failure",
    }));
    expect(started[0].attributes[TOOL_OUTCOME_ATTR]).toBe("error");
    expect(started[0].attributes[GEN_AI_ATTRS.errorType]).toBe(
      "transport_failure",
    );
    expect(started[0].status).toBe("error");
  });

  it("does not set error.type for a policy denial", async () => {
    const { tracer, spanManager, started } = harness();
    const runner = createToolSpanRunner({ tracer, spanManager });
    await runner.run({ toolRef: "s/t", nodeId: "n1" }, async () => ({
      isError: true,
      error: "policy_denied",
    }));
    expect(started[0].attributes[TOOL_OUTCOME_ATTR]).toBe("policy-denied");
    expect(started[0].attributes[GEN_AI_ATTRS.errorType]).toBeUndefined();
    expect(started[0].status).toBe("ok");
  });

  it("records approval-pending without an error status", async () => {
    const { tracer, spanManager, started } = harness();
    const runner = createToolSpanRunner({ tracer, spanManager });
    await runner.run({ toolRef: "s/t", nodeId: "n1" }, async () => ({
      resultType: "input_required",
    }));
    expect(started[0].attributes[TOOL_OUTCOME_ATTR]).toBe("approval-pending");
    expect(started[0].status).toBe("ok");
    expect(started[0].attributes[GEN_AI_ATTRS.errorType]).toBeUndefined();
  });

  it("records error.type from the error class when the dispatch throws", async () => {
    const { tracer, spanManager, started } = harness();
    const runner = createToolSpanRunner({ tracer, spanManager });
    await expect(
      runner.run({ toolRef: "s/t", nodeId: "n1" }, async () => {
        throw new TypeError("nope");
      }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(started[0].attributes[TOOL_OUTCOME_ATTR]).toBe("error");
    expect(started[0].attributes[GEN_AI_ATTRS.errorType]).toBe("TypeError");
    expect(started[0].status).toBe("error");
    expect(started[0].ended).toBe(true);
  });

  it("resolves a delegation state key to the node span", async () => {
    const { tracer, spanManager, started } = harness();
    const runner = createToolSpanRunner({ tracer, spanManager });
    await runner.run({ toolRef: "s/t", nodeId: "n1#task-3" }, async () => 1);
    expect(started).toHaveLength(1);
  });

  it("parents tool spans to an open delegation transfer span", async () => {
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
    const runner = createToolSpanRunner({ tracer, spanManager, delegationSpan });
    await runner.run({ toolRef: "s/t", nodeId: "worker#t1" }, async () => 1);
    // started[0] is the transfer span, started[1] the tool span under it.
    expect(started).toHaveLength(2);
    expect(started[1].name).toBe("execute_tool s/t");
    expect(started[1].parent).toEqual(transferContext);
    // Outside the delegation instance the node span is the parent again.
    await runner.run({ toolRef: "s/t", nodeId: "other" }, async () => 1);
    expect(started[2].parent).toEqual(nodeContext);
  });

  it("still ends the span when the node span is gone", async () => {
    const { tracer, spanManager, started } = harness({ missingNodeSpan: true });
    const runner = createToolSpanRunner({ tracer, spanManager });
    await runner.run({ toolRef: "s/t", nodeId: "n1" }, async () => 1);
    expect(started).toHaveLength(1);
    expect(started[0].parent).toBeUndefined();
    expect(started[0].ended).toBe(true);
  });

  it("runs without a span when tracing is disabled", async () => {
    const { tracer, spanManager, started } = harness({ enabled: false });
    const runner = createToolSpanRunner({ tracer, spanManager });
    const result = await runner.run(
      { toolRef: "s/t", nodeId: "n1" },
      async () => "value",
    );
    expect(result).toBe("value");
    expect(started).toHaveLength(0);
  });

  it("never writes tool arguments or results to the span", async () => {
    const { tracer, spanManager, started } = harness();
    const runner = createToolSpanRunner({ tracer, spanManager });
    await runner.run({ toolRef: "s/t", nodeId: "n1" }, async () => ({
      content: "SECRET-CANARY-7731",
    }));
    const span = started[0];
    for (const value of Object.values(span.attributes)) {
      expect(String(value)).not.toContain("SECRET-CANARY-7731");
    }
  });

  it("caps child spans at the bound over 2500 tool calls and counts drops (WS22-T08)", async () => {
    // Real FlowSpanManager over a recording tracer, so the drop counter lands
    // on the flow span exactly as in production.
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
        };
        started.push(rec);
        counter += 1;
        const span: Span = {
          spanContext: () => ({
            ...nodeContext,
            spanId: `s${counter}`.padEnd(16, "0"),
          }),
          setAttribute(k, v) {
            rec.attributes[k] = v;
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
          end: () => {
            rec.ended = true;
          },
        };
        return span;
      },
      flush: async () => {},
      shutdown: async () => {},
    };
    const spanManager = createFlowSpanManager(tracer, {
      flowId: "loop-flow",
      executionId: "loop-exec",
    });
    // One node span consumes the first budget slot.
    spanManager.startNodeSpan("loop", { nodeType: "llm" });
    const runner = createToolSpanRunner({ tracer, spanManager });

    // Fake tool: 2500 dispatches, each returning ok.
    for (let i = 0; i < 2500; i += 1) {
      const result = await runner.run(
        { toolRef: "fake/tool", nodeId: "loop" },
        async () => ({ ok: true }),
      );
      expect(result).toEqual({ ok: true });
    }

    // started[0] is the flow span, started[1] the node span; the tool spans
    // follow. Only the remaining budget (MAX - 1 node span) produced tool spans.
    const toolSpans = started.filter(
      (s) => s.name === "execute_tool fake/tool",
    );
    expect(toolSpans).toHaveLength(MAX_CHILD_SPANS_PER_EXECUTION - 1);
    // The flow span carries the number of dropped child spans.
    expect(started[0]?.attributes[SPANS_DROPPED_ATTR]).toBe(
      2500 - (MAX_CHILD_SPANS_PER_EXECUTION - 1),
    );

    spanManager.endFlow("ok");
  });
});
