// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the delegation (transfer) span registry
 * (`src/graph/graph-engine/delegation-spans.ts`) — WS-22-T06 / ADR 0076.
 */

import { describe, expect, it } from "bun:test";
import { GEN_AI_ATTRS } from "../../../observability/gen-ai-semconv.js";
import type { Span, SpanContext, Tracer } from "../../../observability/tracing.js";
import type { FlowSpanManager } from "../spans.js";
import {
  createDelegationSpanRegistry,
  DELEGATION_ERROR_TYPE,
} from "../delegation-spans.js";
import { TOOL_OUTCOME_ATTR } from "../tool-spans.js";

interface RecordedSpan {
  name: string;
  kind?: string;
  parent?: SpanContext;
  attributes: Record<string, unknown>;
  status?: string;
  ended: boolean;
}

function harness(opts?: {
  enabled?: boolean;
  /** Context the fake node span reports for `getNodeSpan`. */
  nodeContext?: SpanContext;
}): {
  tracer: Tracer;
  started: RecordedSpan[];
  nodeContext: SpanContext;
} {
  const enabled = opts?.enabled ?? true;
  const nodeContext =
    opts?.nodeContext ??
    ({
      traceId: "a".repeat(32),
      spanId: "c".repeat(16),
      sampled: true,
    } as SpanContext);
  const started: RecordedSpan[] = [];
  let counter = 0;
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
      const spanId = `s${counter}`;
      const span: Span = {
        spanContext: () =>
          ({ traceId: "a".repeat(32), spanId, sampled: true }) as SpanContext,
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
  return { tracer, started, nodeContext };
}

function managerWith(nodeContext: SpanContext | undefined): FlowSpanManager {
  return {
    flowSpanContext: nodeContext as SpanContext,
    getNodeSpan: () =>
      nodeContext === undefined
        ? undefined
        : ({ spanContext: () => nodeContext } as Span),
    // WS-22-T08: unlimited budget by default; budget tests override.
    tryAcquireChildSpan: () => true,
  } as unknown as FlowSpanManager;
}

describe("createDelegationSpanRegistry", () => {
  it("opens a refined execute_tool delegate span under the node span", () => {
    const { tracer, started, nodeContext } = harness();
    const registry = createDelegationSpanRegistry({
      tracer,
      spanManager: managerWith(nodeContext),
    });
    registry.open({ parentStateKey: "harness", target: "worker", instance: "t1" });

    expect(started).toHaveLength(1);
    const span = started[0];
    expect(span.name).toBe("execute_tool delegate");
    expect(span.kind).toBe("internal");
    expect(span.parent).toEqual(nodeContext);
    expect(span.attributes[GEN_AI_ATTRS.operationName]).toBe("execute_tool");
    expect(span.attributes[GEN_AI_ATTRS.toolName]).toBe("delegate");
    expect(span.attributes[GEN_AI_ATTRS.toolType]).toBe("function");
    expect(span.attributes[GEN_AI_ATTRS.transferMode]).toBe("return_to_caller");
    expect(span.attributes[GEN_AI_ATTRS.transferTargetName]).toBe("worker");
  });

  it("parents parentFor(stateKey) to the open transfer span, not the node span", () => {
    const { tracer, started, nodeContext } = harness();
    const registry = createDelegationSpanRegistry({
      tracer,
      spanManager: managerWith(nodeContext),
    });
    registry.open({ parentStateKey: "harness", target: "worker", instance: "t1" });
    const transfer = registry.parentFor("worker#t1");
    expect(transfer).toBeDefined();
    expect(transfer).not.toEqual(nodeContext);
    // A different instance of the same target is NOT covered.
    expect(registry.parentFor("worker#t2")).toEqual(nodeContext);
    // After close the node span is the parent again.
    registry.close("worker#t1", "ok");
    expect(registry.parentFor("worker#t1")).toEqual(nodeContext);
    expect(started[0].ended).toBe(true);
  });

  it("nests a second-level delegation under the enclosing transfer span", () => {
    const { tracer, started, nodeContext } = harness();
    const registry = createDelegationSpanRegistry({
      tracer,
      spanManager: managerWith(nodeContext),
    });
    registry.open({ parentStateKey: "harness", target: "mid", instance: "t1" });
    const midContext = registry.parentFor("mid#t1");
    registry.open({ parentStateKey: "mid#t1", target: "leaf", instance: "t2" });

    expect(started).toHaveLength(2);
    expect(started[1].parent).toEqual(midContext);
    expect(started[1].attributes[GEN_AI_ATTRS.transferTargetName]).toBe("leaf");
  });

  it("closes with outcome ok without error.type", () => {
    const { tracer, started, nodeContext } = harness();
    const registry = createDelegationSpanRegistry({
      tracer,
      spanManager: managerWith(nodeContext),
    });
    registry.open({ parentStateKey: "harness", target: "w", instance: "t" });
    registry.close("w#t", "ok");
    expect(started[0].attributes[TOOL_OUTCOME_ATTR]).toBe("ok");
    expect(started[0].status).toBe("ok");
    expect(started[0].attributes[GEN_AI_ATTRS.errorType]).toBeUndefined();
  });

  it("closes a failure with the stable error type, never a message", () => {
    const { tracer, started, nodeContext } = harness();
    const registry = createDelegationSpanRegistry({
      tracer,
      spanManager: managerWith(nodeContext),
    });
    registry.open({ parentStateKey: "harness", target: "w", instance: "t" });
    registry.close("w#t", "error");
    expect(started[0].attributes[TOOL_OUTCOME_ATTR]).toBe("error");
    expect(started[0].attributes[GEN_AI_ATTRS.errorType]).toBe(
      DELEGATION_ERROR_TYPE,
    );
    expect(started[0].status).toBe("error");
  });

  it("treats policy-denied as status-ok without error.type", () => {
    const { tracer, started, nodeContext } = harness();
    const registry = createDelegationSpanRegistry({
      tracer,
      spanManager: managerWith(nodeContext),
    });
    registry.open({ parentStateKey: "harness", target: "w", instance: "t" });
    registry.close("w#t", "policy-denied");
    expect(started[0].attributes[TOOL_OUTCOME_ATTR]).toBe("policy-denied");
    expect(started[0].status).toBe("ok");
    expect(started[0].attributes[GEN_AI_ATTRS.errorType]).toBeUndefined();
  });

  it("allocates nothing when tracing is disabled", () => {
    const { tracer, started, nodeContext } = harness({ enabled: false });
    const registry = createDelegationSpanRegistry({
      tracer,
      spanManager: managerWith(nodeContext),
    });
    registry.open({ parentStateKey: "harness", target: "w", instance: "t" });
    expect(started).toHaveLength(0);
    expect(registry.parentFor("w#t")).toEqual(nodeContext);
    // close on an unknown key is a no-op, not a throw.
    registry.close("w#t", "ok");
    expect(started).toHaveLength(0);
  });

  it("close on an unknown key is a no-op", () => {
    const { tracer, started, nodeContext } = harness();
    const registry = createDelegationSpanRegistry({
      tracer,
      spanManager: managerWith(nodeContext),
    });
    registry.close("never#opened", "ok");
    expect(started).toHaveLength(0);
  });

  it("falls back to no parent when the node span is gone", () => {
    const { tracer, started } = harness();
    const registry = createDelegationSpanRegistry({
      tracer,
      spanManager: managerWith(undefined),
    });
    registry.open({ parentStateKey: "harness", target: "w", instance: "t" });
    expect(started).toHaveLength(1);
    expect(started[0].parent).toBeUndefined();
  });
});
