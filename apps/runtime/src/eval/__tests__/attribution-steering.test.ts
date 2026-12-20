// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Unit tests for attribution-driven field steering (WS-26, T05) —
 * `src/eval/attribution-steering.ts`.
 *
 * The steering reads the dominant failure class of a flow's executions from
 * the debug trace window (plus the feedback join) and maps it onto the
 * field-search whitelist via `CLASS_OPTIMIZABLE_FIELDS`. Fail-open cases —
 * empty window, no failure candidates, class without a field mapping — must
 * all yield `undefined` so the caller keeps its unrestricted behavior.
 */
import { describe, test, expect } from "bun:test";
import {
  attributionSteering,
  mergeAttributionFeedback,
} from "../attribution-steering.js";
import { InMemoryDebugTraceStore } from "../../monitoring/debug-trace-store.js";
import {
  InMemoryExecutionFeedbackStore,
  type FeedbackUpsert,
} from "../../feedback/execution-feedback.js";
import type {
  DebugNodeDiagnostic,
  DebugNodeTrace,
  DebugToolCall,
  DebugTrace,
} from "../../types/debug-trace.js";

function diagnostic(code: string): DebugNodeDiagnostic {
  return { at: "2026-12-20T10:00:01.000Z", level: "warn", code, message: code };
}

function toolCall(overrides: Partial<DebugToolCall> = {}): DebugToolCall {
  return {
    id: "tc1",
    name: "retrieval/search",
    arguments: {},
    result: { chunks: [] },
    is_error: false,
    called_at: "2026-12-20T10:00:01.000Z",
    ...overrides,
  };
}

function node(overrides: Partial<DebugNodeTrace> = {}): DebugNodeTrace {
  return {
    node_id: "answer",
    node_type: "llm",
    status: "completed",
    started_at: "2026-12-20T10:00:00.000Z",
    finished_at: "2026-12-20T10:00:02.000Z",
    latency_ms: 2000,
    tool_calls: [],
    ...overrides,
  };
}

let seq = 0;
function trace(overrides: Partial<DebugTrace> = {}): DebugTrace {
  seq += 1;
  return {
    execution_id: `steer-${seq}`,
    flow_id: "my-flow",
    status: "error",
    started_at: "2026-12-20T10:00:00.000Z",
    finished_at: "2026-12-20T10:00:04.000Z",
    context: {},
    input_messages: [{ role: "user", content: "question" }],
    nodes: [node()],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    errors: [],
    ...overrides,
  };
}

function storeWith(traces: DebugTrace[]): InMemoryDebugTraceStore {
  const store = new InMemoryDebugTraceStore();
  for (const t of traces) store.startTrace(t);
  return store;
}

function downFeedback(executionIds: readonly string[]): InMemoryExecutionFeedbackStore {
  const feedback = new InMemoryExecutionFeedbackStore();
  for (const executionId of executionIds) {
    const row: FeedbackUpsert = {
      tenantId: "t1",
      executionId,
      flowId: "my-flow",
      userId: "u1",
      rating: "down",
      reasons: ["wrong_data"],
    };
    void feedback.upsert(row);
  }
  return feedback;
}

const loopTraces = (n: number) =>
  Array.from({ length: n }, () =>
    trace({ nodes: [node({ diagnostics: [diagnostic("tool_loop_blocked")] })] }),
  );

describe("attributionSteering — dominant class drives the field keys", () => {
  test("tool_loop is dominant → the tool-loop knobs are suggested", async () => {
    const steering = await attributionSteering("my-flow", storeWith(loopTraces(3)));
    expect(steering?.class).toBe("tool_loop");
    expect(steering?.fieldKeys).toEqual([
      "toolLoopGuard.churnWarnAt",
      "toolLoopGuard.churnBlockAt",
      "maxToolSteps",
    ]);
    expect(steering?.executions).toBe(3);
  });

  test("the most frequent class wins over a minority class", async () => {
    const store = storeWith([
      ...loopTraces(1),
      trace({ nodes: [node({ diagnostics: [diagnostic("tool_denied_by_policy")] })] }),
      trace({ nodes: [node({ diagnostics: [diagnostic("tool_denied_by_policy")] })] }),
    ]);
    const steering = await attributionSteering("my-flow", store);
    expect(steering?.class).toBe("policy_block");
  });

  test("retrieval_miss (feedback + empty retrieval) → topK only", async () => {
    const t = trace({ nodes: [node({ tool_calls: [toolCall()] })] });
    const steering = await attributionSteering(
      "my-flow",
      storeWith([t]),
      downFeedback([t.execution_id]),
    );
    expect(steering?.class).toBe("retrieval_miss");
    expect(steering?.fieldKeys).toEqual(["topK"]);
  });

  test("studio canvas traces (<flowId>@studio-…) count for the flow", async () => {
    const steering = await attributionSteering(
      "my-flow",
      storeWith([
        trace({ flow_id: "my-flow@studio-abc123" }),
        ...loopTraces(2),
      ]),
    );
    // The plain error trace is `unknown`, the two loop traces dominate.
    expect(steering?.class).toBe("tool_loop");
    expect(steering?.executions).toBe(3);
  });

  test("maxAttributed caps how many candidates are attributed", async () => {
    const steering = await attributionSteering("my-flow", storeWith(loopTraces(6)), undefined, {
      maxAttributed: 2,
    });
    expect(steering?.executions).toBe(2);
  });
});

describe("attributionSteering — fail open (caller keeps unrestricted behavior)", () => {
  test("class without a field mapping → empty fieldKeys", async () => {
    const store = storeWith([
      trace({ nodes: [node({ diagnostics: [diagnostic("tool_denied_by_policy")] })] }),
    ]);
    const steering = await attributionSteering("my-flow", store);
    expect(steering?.class).toBe("policy_block");
    expect(steering?.fieldKeys).toEqual([]);
  });

  test("empty window → undefined", async () => {
    expect(await attributionSteering("my-flow", storeWith([]))).toBeUndefined();
  });

  test("other flows' traces are not counted", async () => {
    const steering = await attributionSteering(
      "my-flow",
      storeWith([trace({ flow_id: "other-flow" }), trace({ flow_id: null })]),
    );
    expect(steering).toBeUndefined();
  });

  test("no failure candidates (all completed, no feedback) → undefined", async () => {
    const store = storeWith([
      trace({ status: "completed" }),
      trace({ status: "completed" }),
    ]);
    expect(await attributionSteering("my-flow", store)).toBeUndefined();
  });

  test("a failing feedback lookup propagates — the caller degrades to no steering", async () => {
    const broken = {
      upsert: async () => {
        throw new Error("nope");
      },
      get: async () => undefined,
      remove: async () => false,
      forExecutions: async () => {
        throw new Error("feedback store down");
      },
      list: async () => [],
      summary: async () => [],
    };
    await expect(
      attributionSteering("my-flow", storeWith(loopTraces(1)), broken),
    ).rejects.toThrow("feedback store down");
  });
});

describe("mergeAttributionFeedback", () => {
  test("down wins over up, reasons are unioned in first-seen order", () => {
    const merged = mergeAttributionFeedback([
      { rating: "up", reasons: ["other"] },
      { rating: "down", reasons: ["wrong_data", "other"] },
    ]);
    expect(merged).toEqual({ rating: "down", reasons: ["other", "wrong_data"] });
  });

  test("no rows → undefined (no feedback view)", () => {
    expect(mergeAttributionFeedback([])).toBeUndefined();
  });
});
