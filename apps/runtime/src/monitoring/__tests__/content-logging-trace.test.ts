// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * T14.12 — content-logging enforcement in the debug trace store.
 *
 * For a trace whose `content_logging` is `"metadata-only"`, the store must
 * never keep prompt/response text, tool payloads, classifier output or the
 * final answer — while ids, models, token counts, latencies, statuses and
 * refs stay intact. A trace without the flag behaves byte-identically to
 * before (default unchanged).
 */

import { describe, expect, it } from "bun:test";
import { InMemoryDebugTraceStore } from "../debug-trace-store.js";
import type {
  DebugNodeTrace,
  DebugTrace,
} from "../../types/debug-trace.js";
import type { EdgeFlowRecord } from "../../types/edge-flow.js";

const trace = (overrides: Partial<DebugTrace> = {}): DebugTrace => ({
  execution_id: "exec-1",
  flow_id: "flow-1",
  status: "running",
  started_at: "2026-12-07T10:00:00.000Z",
  finished_at: null,
  context: { user_id: "u-1" },
  input_messages: [],
  nodes: [],
  usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  errors: [],
  ...overrides,
});

const node = (overrides: Partial<DebugNodeTrace> = {}): DebugNodeTrace => ({
  node_id: "llm-1",
  node_type: "llm",
  status: "completed",
  started_at: "2026-12-07T10:00:00.000Z",
  finished_at: "2026-12-07T10:00:01.000Z",
  latency_ms: 1_000,
  tool_calls: [],
  ...overrides,
});

const richNode = (): DebugNodeTrace =>
  node({
    model: "openai/gpt-4o",
    input_tokens: 120,
    output_tokens: 34,
    cost: 0.004,
    full_prompt: "SYSTEM: secret instructions\nUSER: secret question",
    full_response: "secret answer text",
    full_reasoning: "secret chain of thought",
    tool_calls: [
      {
        id: "call-1",
        name: "crm/get_customer",
        arguments: { query: "secret customer name" },
        result: { hit: "secret payload" },
        is_error: false,
        called_at: "2026-12-07T10:00:00.500Z",
      },
    ],
    tool_selection: {
      query: "secret selection query",
      always_included: ["a/t"],
      selected: [{ ref: "b/t", score: 0.9 }],
      pool_size: 2,
    },
    classifier: {
      response_format: "json",
      raw_output: "{\"secret\": true}",
      parsed: { secret: true },
      class_label: "internal",
    },
    groundedness: {
      score: 0.5,
      passed: false,
      checked_sentences: 1,
      unsupported: [{ sentence: "secret sentence", support: 0.1 }],
    },
    diagnostics: [
      {
        at: "2026-12-07T10:00:00.800Z",
        level: "info",
        code: "retry",
        message: "attempt 2 after empty response",
      },
    ],
  });

describe("InMemoryDebugTraceStore — content logging (T14.12)", () => {
  it("strips input message content for metadata-only traces", () => {
    const store = new InMemoryDebugTraceStore();
    store.startTrace(
      trace({
        content_logging: "metadata-only",
        input_messages: [
          { role: "user", content: "secret question" },
          {
            role: "user",
            content: [{ type: "text", text: "secret block" }],
          },
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "c1",
                type: "function",
                function: { name: "f", arguments: "{\"q\":\"secret\"}" },
              },
            ],
          },
        ],
      }),
    );
    const stored = store.getTrace("exec-1");
    expect(stored).toBeDefined();
    expect(stored?.input_messages[0]?.content).toBe("");
    expect(stored?.input_messages[1]?.content).toEqual([]);
    expect(stored?.input_messages[2]?.tool_calls?.[0]?.function.arguments).toBe(
      "",
    );
    // Roles and tool-call ids are metadata and stay.
    expect(stored?.input_messages[0]?.role).toBe("user");
    expect(stored?.input_messages[2]?.tool_calls?.[0]?.id).toBe("c1");
  });

  it("strips node text but keeps metadata for metadata-only traces", () => {
    const store = new InMemoryDebugTraceStore();
    store.startTrace(trace({ content_logging: "metadata-only" }));
    store.upsertNode("exec-1", richNode());
    const stored = store.getTrace("exec-1")?.nodes[0];
    expect(stored).toBeDefined();
    expect(stored?.full_prompt).toBeUndefined();
    expect(stored?.full_response).toBeUndefined();
    expect(stored?.full_reasoning).toBeUndefined();
    const call = stored?.tool_calls[0];
    expect(call?.arguments).toBeNull();
    expect(call?.result).toBeNull();
    expect(call?.id).toBe("call-1");
    expect(call?.name).toBe("crm/get_customer");
    expect(stored?.tool_selection?.query).toBe("");
    expect(stored?.tool_selection?.selected).toEqual([
      { ref: "b/t", score: 0.9 },
    ]);
    expect(stored?.classifier?.raw_output).toBe("");
    expect(stored?.classifier?.parsed).toBeNull();
    expect(stored?.classifier?.class_label).toBe("internal");
    expect(stored?.groundedness?.unsupported).toEqual([
      { sentence: "", support: 0.1 },
    ]);
    // Metadata survives untouched.
    expect(stored?.model).toBe("openai/gpt-4o");
    expect(stored?.input_tokens).toBe(120);
    expect(stored?.output_tokens).toBe(34);
    expect(stored?.cost).toBe(0.004);
    expect(stored?.latency_ms).toBe(1_000);
    expect(stored?.diagnostics?.[0]?.code).toBe("retry");
  });

  it("strips stored attempts recursively", () => {
    const store = new InMemoryDebugTraceStore();
    store.startTrace(trace({ content_logging: "metadata-only" }));
    store.upsertNode(
      "exec-1",
      node({
        attempt: 2,
        full_response: "secret second attempt",
        tool_calls: [
          {
            id: "c9",
            name: "t/u",
            arguments: { a: "secret" },
            result: null,
            is_error: true,
            called_at: "2026-12-07T10:00:00.500Z",
          },
        ],
      }),
    );
    store.upsertNode(
      "exec-1",
      node({
        attempt: 3,
        full_response: "secret third attempt",
        full_prompt: "secret prompt",
      }),
    );
    const stored = store.getTrace("exec-1")?.nodes[0];
    expect(stored?.full_response).toBeUndefined();
    const attempts = stored?.attempts ?? [];
    expect(attempts.length).toBe(2);
    for (const attempt of attempts) {
      expect(attempt.full_response).toBeUndefined();
      expect(attempt.full_prompt).toBeUndefined();
      for (const call of attempt.tool_calls) {
        expect(call.arguments).toBeNull();
        expect(call.result).toBeNull();
      }
    }
    expect(attempts.map((a) => a.attempt)).toEqual([2, 3]);
  });

  it("strips edge-flow item content", () => {
    const store = new InMemoryDebugTraceStore();
    store.startTrace(trace({ content_logging: "metadata-only" }));
    const record: EdgeFlowRecord = {
      source: "n1",
      target: "n2",
      sequence: 1,
      items: [
        { kind: "text", label: "Query", status: "passed", content: "secret" },
        { kind: "image", label: "Bild", status: "passed", ref: "img-1", bytes: 9 },
      ],
    };
    store.upsertEdgeFlow("exec-1", record);
    const items = store.getTrace("exec-1")?.edge_flows?.[0]?.items ?? [];
    expect(items[0]?.content).toBeUndefined();
    expect(items[0]?.label).toBe("Query");
    expect(items[1]?.ref).toBe("img-1");
    expect(items[1]?.bytes).toBe(9);
  });

  it("never stores the final response for metadata-only traces", () => {
    const store = new InMemoryDebugTraceStore();
    store.startTrace(trace({ content_logging: "metadata-only" }));
    store.finishTrace(
      "exec-1",
      "completed",
      { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      [],
      { response: "secret final answer", nodeId: "llm-1" },
    );
    const stored = store.getTrace("exec-1");
    expect(stored?.final_response).toBeUndefined();
    expect(stored?.final_node_id).toBe("llm-1");
    expect(stored?.usage.total_tokens).toBe(3);
  });

  it("keeps everything for a full trace (default unchanged)", () => {
    const store = new InMemoryDebugTraceStore();
    store.startTrace(
      trace({ input_messages: [{ role: "user", content: "plain question" }] }),
    );
    store.upsertNode("exec-1", richNode());
    store.finishTrace(
      "exec-1",
      "completed",
      { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      [],
      { response: "plain final answer", nodeId: "llm-1" },
    );
    const stored = store.getTrace("exec-1");
    expect(stored?.content_logging).toBeUndefined();
    expect(stored?.input_messages[0]?.content).toBe("plain question");
    expect(stored?.nodes[0]?.full_response).toBe("secret answer text");
    expect(stored?.nodes[0]?.tool_calls[0]?.arguments).toEqual({
      query: "secret customer name",
    });
    expect(stored?.final_response).toBe("plain final answer");
  });
});
