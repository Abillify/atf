// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Unit tests for `failure-attribution.ts` (ADR 0079, WS25-T04): every class
 * with at least one positive and one negative synthetic trace, the normative
 * priority order (first match wins), evidence/Belegpflicht, and determinism.
 */
import { describe, expect, it } from "bun:test";
import {
  aggregateAttributions,
  attributeExecution,
  ATTRIBUTION_RULES,
  FAILURE_CLASSES,
  MAX_EXAMPLE_EXECUTION_IDS,
  type AttributionRecord,
} from "../failure-attribution.js";
import type {
  DebugNodeDiagnostic,
  DebugNodeTrace,
  DebugToolCall,
  DebugTrace,
} from "../../types/debug-trace.js";

function diagnostic(
  code: string,
  details?: Record<string, unknown>,
): DebugNodeDiagnostic {
  return { at: "2026-12-20T10:00:01.000Z", level: "warn", code, message: code, ...(details !== undefined ? { details } : {}) };
}

function toolCall(overrides: Partial<DebugToolCall> = {}): DebugToolCall {
  return {
    id: "tc1",
    name: "server/tool",
    arguments: {},
    result: null,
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

function trace(overrides: Partial<DebugTrace> = {}): DebugTrace {
  return {
    execution_id: "11111111-1111-4111-8111-111111111111",
    flow_id: "my-flow",
    status: "error",
    started_at: "2026-12-20T10:00:00.000Z",
    finished_at: "2026-12-20T10:00:04.000Z",
    context: {},
    input_messages: [{ role: "user", content: "Frage" }],
    nodes: [node()],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    errors: [],
    ...overrides,
  };
}

const down = (reasons: string[]) => ({ rating: "down" as const, reasons });

describe("attributeExecution — policy_block", () => {
  it("fires on the tool_denied_by_policy diagnostic", () => {
    const result = attributeExecution(
      trace({ nodes: [node({ diagnostics: [diagnostic("tool_denied_by_policy")] })] }),
    );
    expect(result.class).toBe("policy_block");
    expect(result.evidence[0]?.signal).toBe("tool_denied_by_policy");
  });

  it("fires on a taint approval with outcome denied", () => {
    const result = attributeExecution(
      trace({
        nodes: [
          node({
            diagnostics: [diagnostic("tainted_write_tool_approval", { outcome: "denied" })],
          }),
        ],
      }),
    );
    expect(result.class).toBe("policy_block");
  });

  it("fires on an approval_denied tool-result envelope", () => {
    const result = attributeExecution(
      trace({
        nodes: [
          node({
            tool_calls: [
              toolCall({
                name: "orders/cancel",
                is_error: true,
                result: { isError: true, error: { name: "ApprovalDenied", code: "approval_timeout" } },
              }),
            ],
          }),
        ],
      }),
    );
    expect(result.class).toBe("policy_block");
    expect(result.evidence[0]?.signal).toBe("approval_timeout");
    expect(result.evidence[0]?.nodeId).toBe("answer");
  });

  it("does NOT fire when the policy outcome was allowed", () => {
    const result = attributeExecution(
      trace({
        nodes: [
          node({
            diagnostics: [diagnostic("argument_policy_decision", { outcome: "allowed" })],
          }),
        ],
      }),
    );
    expect(result.class).toBe("unknown");
  });

  it("does NOT fire on a generic tool error collapsed by the sanitizer", () => {
    const result = attributeExecution(
      trace({
        nodes: [
          node({
            tool_calls: [
              toolCall({ is_error: true, result: { isError: true, error: { name: "ToolExecutionError" } } }),
            ],
          }),
        ],
      }),
    );
    expect(result.class).toBe("unknown");
  });
});

describe("attributeExecution — budget_exhausted", () => {
  it("fires on the budget_exceeded diagnostic", () => {
    const result = attributeExecution(
      trace({ nodes: [node({ diagnostics: [diagnostic("budget_exceeded", { kind: "tokens" })] })] }),
    );
    expect(result.class).toBe("budget_exhausted");
    expect(result.ruleId).toBe("budget_exhausted/budget-diagnostics");
  });

  it("does NOT fire on an unrelated warning", () => {
    const result = attributeExecution(
      trace({ nodes: [node({ diagnostics: [diagnostic("reasoning_salvage")] })] }),
    );
    expect(result.class).toBe("unknown");
  });
});

describe("attributeExecution — tool_loop", () => {
  it("fires on the tool_loop_blocked diagnostic", () => {
    const result = attributeExecution(
      trace({ nodes: [node({ diagnostics: [diagnostic("tool_loop_blocked")] })] }),
    );
    expect(result.class).toBe("tool_loop");
  });

  it("fires on the same tool + identical arguments 3x", () => {
    const call = toolCall({ name: "search/docs", arguments: { q: "x" } });
    const result = attributeExecution(
      trace({ nodes: [node({ tool_calls: [call, { ...call, id: "tc2" }, { ...call, id: "tc3" }] })] }),
    );
    expect(result.class).toBe("tool_loop");
    expect(result.evidence[0]?.signal).toBe("identical_tool_call_repeated");
    expect(result.evidence[0]?.detail).toContain("3x");
  });

  it("does NOT fire on two identical calls", () => {
    const call = toolCall({ name: "search/docs", arguments: { q: "x" } });
    const result = attributeExecution(
      trace({ nodes: [node({ tool_calls: [call, { ...call, id: "tc2" }] })] }),
    );
    expect(result.class).toBe("unknown");
  });

  it("does NOT fire when arguments were stripped (metadata-only)", () => {
    const stripped = toolCall({ name: "search/docs", arguments: null });
    const result = attributeExecution(
      trace({ nodes: [node({ tool_calls: [stripped, { ...stripped, id: "t2" }, { ...stripped, id: "t3" }] })] }),
    );
    expect(result.class).toBe("unknown");
  });
});

describe("attributeExecution — tool_error", () => {
  it("fires on the tool_execution_failed diagnostic", () => {
    const result = attributeExecution(
      trace({ nodes: [node({ diagnostics: [diagnostic("tool_execution_failed")] })] }),
    );
    expect(result.class).toBe("tool_error");
  });

  it("does NOT fire on a successful tool call", () => {
    const result = attributeExecution(
      trace({ nodes: [node({ tool_calls: [toolCall({ result: { ok: true } })] })] }),
    );
    expect(result.class).toBe("unknown");
  });
});

describe("attributeExecution — context_truncation", () => {
  it("fires on the llm_output_length_limit diagnostic", () => {
    const result = attributeExecution(
      trace({ nodes: [node({ diagnostics: [diagnostic("llm_output_length_limit")] })] }),
    );
    expect(result.class).toBe("context_truncation");
  });

  it("fires on history_summarized combined with incomplete feedback", () => {
    const result = attributeExecution(
      trace({ nodes: [node({ diagnostics: [diagnostic("history_summarized", { summarizedMessages: 12 })] })] }),
      down(["incomplete"]),
    );
    expect(result.class).toBe("context_truncation");
    expect(result.evidence.some((e) => e.signal === "feedback:incomplete")).toBe(true);
  });

  it("does NOT fire on history_summarized alone (compression is normal)", () => {
    const result = attributeExecution(
      trace({ nodes: [node({ diagnostics: [diagnostic("history_summarized", { summarizedMessages: 12 })] })] }),
    );
    expect(result.class).toBe("unknown");
  });
});

describe("attributeExecution — model_failure", () => {
  it("fires on the empty_response diagnostic", () => {
    const result = attributeExecution(
      trace({ nodes: [node({ diagnostics: [diagnostic("empty_response")] })] }),
    );
    expect(result.class).toBe("model_failure");
  });

  it("does NOT fire on a fallback that recovered (info only elsewhere)", () => {
    const result = attributeExecution(
      trace({ nodes: [node({ diagnostics: [diagnostic("retry")] })] }),
    );
    expect(result.class).toBe("unknown");
  });
});

describe("attributeExecution — hallucination", () => {
  it("fires when the groundedness gate failed", () => {
    const result = attributeExecution(
      trace({
        nodes: [
          node({
            groundedness: { score: 0.31, passed: false, checked_sentences: 4, unsupported: [] },
          }),
        ],
      }),
    );
    expect(result.class).toBe("hallucination");
    expect(result.evidence[0]?.detail).toContain("0.31");
  });

  it("fires on citation_marker_out_of_range", () => {
    const result = attributeExecution(
      trace({
        nodes: [node({ diagnostics: [diagnostic("citation_marker_out_of_range", { out_of_range_markers: [9] })] })],
      }),
    );
    expect(result.class).toBe("hallucination");
  });

  it("does NOT fire when groundedness passed", () => {
    const result = attributeExecution(
      trace({
        nodes: [
          node({
            groundedness: { score: 0.95, passed: true, checked_sentences: 4, unsupported: [] },
          }),
        ],
      }),
    );
    expect(result.class).toBe("unknown");
  });
});

describe("attributeExecution — retrieval_miss", () => {
  const unresolved = node({
    diagnostics: [diagnostic("answer_sources_check", { unresolved_markers: ["[3]"], appended_sources: 0 })],
  });
  const emptyRetrieval = node({
    tool_calls: [toolCall({ name: "retrieval/kb", result: { collection: "kb", retrieved: 0, chunks: [] } })],
  });

  it("fires on unresolved markers combined with wrong_data feedback", () => {
    const result = attributeExecution(trace({ nodes: [unresolved] }), down(["wrong_data"]));
    expect(result.class).toBe("retrieval_miss");
  });

  it("fires on a retrieval call without hits combined with incomplete feedback", () => {
    const result = attributeExecution(trace({ nodes: [emptyRetrieval] }), down(["incomplete"]));
    expect(result.class).toBe("retrieval_miss");
  });

  it("does NOT fire without feedback", () => {
    expect(attributeExecution(trace({ nodes: [unresolved] })).class).toBe("unknown");
    expect(attributeExecution(trace({ nodes: [emptyRetrieval] })).class).toBe("unknown");
  });

  it("does NOT fire when retrieval returned chunks", () => {
    const result = attributeExecution(
      trace({
        nodes: [
          node({
            tool_calls: [
              toolCall({ name: "retrieval/kb", result: { collection: "kb", retrieved: 2, chunks: [{ id: "a" }, { id: "b" }] } }),
            ],
          }),
        ],
      }),
      down(["wrong_data"]),
    );
    expect(result.class).toBe("unknown");
  });
});

describe("attributeExecution — intent_mismatch", () => {
  it("fires on not_understood with no other signal", () => {
    const result = attributeExecution(trace(), down(["not_understood"]));
    expect(result.class).toBe("intent_mismatch");
    expect(result.evidence[0]?.signal).toBe("feedback:not_understood");
  });

  it("fires on wrong_language", () => {
    expect(attributeExecution(trace(), down(["wrong_language"])).class).toBe("intent_mismatch");
  });

  it("does NOT fire on context-only reasons", () => {
    const result = attributeExecution(trace(), down(["too_long", "slow", "wrong_action"]));
    expect(result.class).toBe("unknown");
  });
});

describe("attributeExecution — priority (first match wins, ADR 0079 order)", () => {
  it("tool error AND loop → tool_loop", () => {
    const result = attributeExecution(
      trace({
        nodes: [
          node({
            diagnostics: [diagnostic("tool_execution_failed"), diagnostic("tool_loop_blocked")],
          }),
        ],
      }),
    );
    expect(result.class).toBe("tool_loop");
  });

  it("loop AND budget → budget_exhausted", () => {
    const result = attributeExecution(
      trace({
        nodes: [node({ diagnostics: [diagnostic("tool_loop_blocked"), diagnostic("budget_exceeded")] })],
      }),
    );
    expect(result.class).toBe("budget_exhausted");
  });

  it("budget AND policy denial → policy_block", () => {
    const result = attributeExecution(
      trace({
        nodes: [node({ diagnostics: [diagnostic("budget_exceeded"), diagnostic("tool_denied_by_policy")] })],
      }),
    );
    expect(result.class).toBe("policy_block");
  });

  it("hallucination AND retrieval complaint → hallucination", () => {
    const result = attributeExecution(
      trace({
        nodes: [
          node({
            groundedness: { score: 0.2, passed: false, checked_sentences: 2, unsupported: [] },
            tool_calls: [toolCall({ name: "retrieval/kb", result: { retrieved: 0, chunks: [] } })],
          }),
        ],
      }),
      down(["wrong_data"]),
    );
    expect(result.class).toBe("hallucination");
  });

  it("context AND model failure → context_truncation", () => {
    const result = attributeExecution(
      trace({
        nodes: [node({ diagnostics: [diagnostic("empty_response"), diagnostic("context_truncated")] })],
      }),
    );
    expect(result.class).toBe("context_truncation");
  });
});

describe("attributeExecution — evidence and determinism", () => {
  it("every attribution carries at least one evidence entry", () => {
    const traces: Array<[DebugTrace, ReturnType<typeof down> | undefined]> = [
      [trace(), undefined],
      [trace({ nodes: [node({ diagnostics: [diagnostic("empty_response")] })] }), undefined],
      [trace(), down(["not_understood"])],
    ];
    for (const [t, f] of traces) {
      const result = attributeExecution(t, f);
      expect(FAILURE_CLASSES).toContain(result.class);
      expect(result.ruleId.startsWith(`${result.class}/`)).toBe(true);
      // Belegpflicht: an attributed class always carries evidence; `unknown`
      // is honestly empty when no signal and no feedback reason exists.
      if (result.class !== "unknown") expect(result.evidence.length).toBeGreaterThan(0);
    }
  });

  it("context-only feedback reasons appear as context evidence, never as the class", () => {
    const result = attributeExecution(
      trace({ nodes: [node({ diagnostics: [diagnostic("empty_response")] })] }),
      down(["slow"]),
    );
    expect(result.class).toBe("model_failure");
    expect(result.evidence.some((e) => e.signal === "feedback:slow")).toBe(true);
  });

  it("is deterministic: identical input yields identical output", () => {
    const t = trace({
      nodes: [
        node({
          node_id: "a",
          diagnostics: [diagnostic("history_summarized", { summarizedMessages: 3 })],
          tool_calls: [toolCall({ name: "retrieval/kb", result: { retrieved: 0, chunks: [] } })],
        }),
        node({ node_id: "b", diagnostics: [diagnostic("answer_sources_check", { unresolved_markers: ["[1]"] })] }),
      ],
    });
    const first = attributeExecution(t, down(["incomplete", "slow"]));
    const second = attributeExecution(t, down(["incomplete", "slow"]));
    expect(second).toEqual(first);
  });

  it("the rule table covers every class except unknown exactly once", () => {
    const classes = ATTRIBUTION_RULES.map((rule) => rule.ruleId.slice(0, rule.ruleId.indexOf("/")));
    expect(classes).toEqual(FAILURE_CLASSES.filter((c) => c !== "unknown"));
  });
});

function record(executionId: string, flowId: string, t: DebugTrace, f?: ReturnType<typeof down>): AttributionRecord {
  return { executionId, flowId, attribution: attributeExecution(t, f) };
}

describe("aggregateAttributions", () => {
  const loopTrace = trace({ nodes: [node({ node_id: "agent", diagnostics: [diagnostic("tool_loop_blocked")] })] });
  const errTrace = trace({ nodes: [node({ node_id: "agent", diagnostics: [diagnostic("tool_execution_failed")] })] });

  it("counts classes per flow with shares and example ids", () => {
    const records = [
      record("e1", "flow-a", loopTrace),
      record("e2", "flow-a", loopTrace),
      record("e3", "flow-a", errTrace),
    ];
    const [summary] = aggregateAttributions(records);
    expect(summary?.flowId).toBe("flow-a");
    expect(summary?.executions).toBe(3);
    expect(summary?.classes).toEqual([
      {
        class: "tool_loop",
        count: 2,
        share: 0.6667,
        exampleExecutionIds: ["e1", "e2"],
      },
      {
        class: "tool_error",
        count: 1,
        share: 0.3333,
        exampleExecutionIds: ["e3"],
      },
    ]);
  });

  it("breaks the flow view down per node", () => {
    // The node view follows the attribution's evidence: a record is one
    // class, so two classes on two nodes come from two executions.
    const records = [
      record("e1", "flow-a", trace({
        nodes: [node({ node_id: "agent", diagnostics: [diagnostic("tool_loop_blocked")] })],
      })),
      record("e2", "flow-a", trace({
        nodes: [node({ node_id: "answer", diagnostics: [diagnostic("empty_response")] })],
      })),
    ];
    const [summary] = aggregateAttributions(records);
    expect(summary?.nodes.map((n) => n.nodeId)).toEqual(["agent", "answer"]);
    expect(summary?.nodes[0]?.classes[0]?.class).toBe("tool_loop");
    expect(summary?.nodes[1]?.classes[0]?.class).toBe("model_failure");
  });

  it("feedback-only evidence (no nodeId) counts in the flow view only", () => {
    const records = [record("e1", "flow-a", trace(), down(["not_understood"]))];
    const [summary] = aggregateAttributions(records);
    expect(summary?.classes[0]?.class).toBe("intent_mismatch");
    expect(summary?.nodes).toEqual([]);
  });

  it("caps example ids at five but keeps the full count", () => {
    const records = Array.from({ length: 7 }, (_, i) => record(`e${i}`, "flow-a", loopTrace));
    const [summary] = aggregateAttributions(records);
    const klass = summary?.classes[0];
    expect(klass?.count).toBe(7);
    expect(klass?.exampleExecutionIds.length).toBe(MAX_EXAMPLE_EXECUTION_IDS);
  });

  it("separates flows and orders them by id", () => {
    const records = [record("e1", "z", errTrace), record("e2", "a", errTrace)];
    expect(aggregateAttributions(records).map((s) => s.flowId)).toEqual(["a", "z"]);
  });

  it("returns nothing for no records", () => {
    expect(aggregateAttributions([])).toEqual([]);
  });
});
