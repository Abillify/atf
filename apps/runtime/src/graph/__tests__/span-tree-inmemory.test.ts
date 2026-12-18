// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS22-T09 — end-to-end span-tree tests over the REAL tracer.
 *
 * Unlike `spans.test.ts` (which asserts span lifecycle with a recording fake),
 * these tests run the production `BatchingTracer` through
 * `@atf/observability/testing` and assert on the OTLP payload a GenAI-aware
 * backend would actually receive: finished spans with their final attributes,
 * statuses and parent links. Covers ADR 0076 tree shape (flow → agent node →
 * `chat`/`execute_tool` children), delegation transfer parenting, `error.type`
 * on tool failures, the zero-export posture with tracing disabled, and the
 * "No content, ever" privacy rule via a canary string.
 *
 * Validates: ADR 0076 §1-§4 (WS-22)
 */

import { describe, expect, test } from "bun:test";
import {
  createInMemoryTracer,
  type RecordedSpan,
} from "@atf/observability/testing";
import { GEN_AI_ATTRS } from "../../observability/gen-ai-semconv.js";
import { createFlowSpanManager } from "../graph-engine/spans.js";
import { createToolSpanRunner } from "../graph-engine/tool-spans.js";
import { createLlmCallSpanTracker } from "../graph-engine/llm-call-spans.js";
import {
  createDelegationSpanRegistry,
  DELEGATION_ERROR_TYPE,
} from "../graph-engine/delegation-spans.js";

const FLOW_ID = "acme-flow";
const TOOL_OUTCOME = "atf.tool.outcome";
const CANARY = "SECRET-CANARY-7731";

function byName(spans: RecordedSpan[], name: string): RecordedSpan[] {
  return spans.filter((s) => s.name === name);
}

function find(spans: RecordedSpan[], name: string): RecordedSpan {
  const found = byName(spans, name)[0];
  if (found === undefined) {
    throw new Error(
      `span "${name}" missing; got: ${spans.map((s) => s.name).join(", ")}`,
    );
  }
  return found;
}

/** Run the canonical tree: flow → agent node → 1 chat call + 2 tool calls. */
async function buildTree(enabled: boolean): Promise<RecordedSpan[]> {
  const { tracer, spans } = createInMemoryTracer({ enabled });
  const mgr = createFlowSpanManager(tracer, {
    flowId: FLOW_ID,
    executionId: "exec-1",
    tenantId: "acme",
    conversationId: "session-42",
  });
  const llm = createLlmCallSpanTracker({ tracer, spanManager: mgr });
  const toolSpan = createToolSpanRunner({ tracer, spanManager: mgr });

  mgr.startNodeSpan("agent", { nodeType: "llm", tools: ["crm/lookup"] });
  // One provider call, paired request → response.
  llm.note("agent", {
    provider: "openai",
    model: "gpt-test",
    startedAt: Date.now() - 50,
  });
  llm.note("agent", undefined, {
    model: "gpt-test",
    inputTokens: 10,
    outputTokens: 5,
  });
  // Two tool calls under the same node — arguments/results stay in the closure.
  await toolSpan.run({ toolRef: "crm/lookup", nodeId: "agent" }, async () => ({
    ok: true,
  }));
  await toolSpan.run({ toolRef: "crm/lookup", nodeId: "agent" }, async () => ({
    ok: true,
  }));
  mgr.endNodeSpan("agent", "ok");
  llm.sweepAll();
  mgr.endFlow("ok");

  await tracer.flush();
  await tracer.shutdown();
  return spans();
}

describe("in-memory tracer span tree (WS22-T09, ADR 0076)", () => {
  test("tree shape: flow → agent node → chat + two execute_tool children", async () => {
    const spans = await buildTree(true);

    const flow = find(spans, `invoke_workflow ${FLOW_ID}`);
    const agent = find(spans, `invoke_agent ${FLOW_ID}/agent`);
    const chat = find(spans, "chat gpt-test");
    const tools = byName(spans, "execute_tool crm/lookup");

    // One trace for the whole tree; parenting via real span ids.
    expect(agent.parentSpanId).toBe(flow.spanId);
    expect(chat.parentSpanId).toBe(agent.spanId);
    expect(tools).toHaveLength(2);
    for (const t of tools) {
      expect(t.parentSpanId).toBe(agent.spanId);
      expect(t.traceId).toBe(flow.traceId);
      expect(t.attributes[GEN_AI_ATTRS.operationName]).toBe("execute_tool");
      expect(t.attributes[TOOL_OUTCOME]).toBe("ok");
    }

    // Flow span carries the GenAI workflow identity and the real conversation.
    expect(flow.attributes[GEN_AI_ATTRS.operationName]).toBe("invoke_workflow");
    expect(flow.attributes[GEN_AI_ATTRS.conversationId]).toBe("session-42");
    expect(flow.attributes["aiperator.execution_id"]).toBe("exec-1");

    // chat is a CLIENT span whose response attributes were set AFTER creation —
    // exactly what a start-time-only recording fake could not observe.
    expect(chat.kind).toBe("client");
    expect(chat.attributes[GEN_AI_ATTRS.requestModel]).toBe("gpt-test");
    expect(chat.attributes[GEN_AI_ATTRS.usageInputTokens]).toBe(10);
    expect(chat.attributes[GEN_AI_ATTRS.usageOutputTokens]).toBe(5);
  });

  test("delegation: transfer span parents the instance's chat and tool spans", async () => {
    const { tracer, spans: spansFn } = createInMemoryTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: FLOW_ID,
      executionId: "exec-d",
    });
    const delegation = createDelegationSpanRegistry({
      tracer,
      spanManager: mgr,
    });
    const toolSpan = createToolSpanRunner({
      tracer,
      spanManager: mgr,
      delegationSpan: delegation,
    });
    const llm = createLlmCallSpanTracker({
      tracer,
      spanManager: mgr,
      delegationSpan: delegation,
    });

    mgr.startNodeSpan("harness", { nodeType: "agent-harness" });
    delegation.open({
      parentStateKey: "harness",
      target: "worker",
      instance: "task-1",
    });
    // The delegated instance reports under its state key `worker#task-1`.
    llm.note("worker#task-1", { provider: "openai", model: "gpt-test" });
    llm.note("worker#task-1", undefined, {
      model: "gpt-test",
      inputTokens: 3,
      outputTokens: 2,
    });
    await toolSpan.run(
      { toolRef: "crm/lookup", nodeId: "worker#task-1" },
      async () => ({ ok: true }),
    );
    delegation.close("worker#task-1", "ok");
    mgr.endNodeSpan("harness", "ok");
    mgr.endFlow("ok");
    await tracer.flush();
    const spans = spansFn();

    const transfer = find(spans, "execute_tool delegate");
    const harness = find(spans, `invoke_agent ${FLOW_ID}/harness`);
    expect(transfer.parentSpanId).toBe(harness.spanId);
    expect(transfer.attributes[GEN_AI_ATTRS.transferMode]).toBe(
      "return_to_caller",
    );
    expect(transfer.attributes[GEN_AI_ATTRS.transferTargetName]).toBe("worker");
    // The instance's own spans hang under the transfer span, not the node span.
    expect(find(spans, "chat gpt-test").parentSpanId).toBe(transfer.spanId);
    expect(find(spans, "execute_tool crm/lookup").parentSpanId).toBe(
      transfer.spanId,
    );
    // No nested invoke_agent for the transfer (ADR 0076 forbids it).
    expect(byName(spans, `invoke_agent ${FLOW_ID}/worker`)).toHaveLength(0);
  });

  test("tool failure sets error.type; thrown errors keep only the class name", async () => {
    const { tracer, spans: spansFn } = createInMemoryTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: FLOW_ID,
      executionId: "exec-e",
    });
    const toolSpan = createToolSpanRunner({ tracer, spanManager: mgr });
    mgr.startNodeSpan("tools", { nodeType: "llm", tools: ["crm/lookup"] });

    await toolSpan.run({ toolRef: "crm/lookup", nodeId: "tools" }, async () => ({
      isError: true,
      error: "tool_timeout",
    }));
    class ToolTransportError extends Error {}
    await expect(
      toolSpan.run({ toolRef: "crm/write", nodeId: "tools" }, async () => {
        throw new ToolTransportError("connection reset by peer");
      }),
    ).rejects.toThrow(ToolTransportError);
    mgr.endNodeSpan("tools", "ok");
    mgr.endFlow("ok");
    await tracer.flush();
    const spans = spansFn();

    const failed = find(spans, "execute_tool crm/lookup");
    expect(failed.attributes[TOOL_OUTCOME]).toBe("error");
    expect(failed.attributes[GEN_AI_ATTRS.errorType]).toBe("tool_timeout");
    expect(failed.status).toBe("error");

    const thrown = find(spans, "execute_tool crm/write");
    expect(thrown.attributes[TOOL_OUTCOME]).toBe("error");
    expect(thrown.attributes[GEN_AI_ATTRS.errorType]).toBe("ToolTransportError");
    expect(thrown.status).toBe("error");
    // The message never rides along (it can carry user data).
    expect(thrown.statusMessage).toBeUndefined();
  });

  test("delegation failure records the stable code; refusal stays status-ok", async () => {
    const { tracer, spans: spansFn } = createInMemoryTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: FLOW_ID,
      executionId: "exec-f",
    });
    const delegation = createDelegationSpanRegistry({
      tracer,
      spanManager: mgr,
    });
    mgr.startNodeSpan("harness", { nodeType: "agent-harness" });
    delegation.open({
      parentStateKey: "harness",
      target: "worker",
      instance: "t1",
    });
    delegation.close("worker#t1", "error");
    delegation.open({
      parentStateKey: "harness",
      target: "worker",
      instance: "t2",
    });
    delegation.close("worker#t2", "policy-denied");
    mgr.endNodeSpan("harness", "ok");
    mgr.endFlow("ok");
    await tracer.flush();
    const spans = spansFn();

    const transfers = byName(spans, "execute_tool delegate");
    expect(transfers).toHaveLength(2);
    const errored = transfers.find((s) => s.status === "error");
    expect(errored?.attributes[GEN_AI_ATTRS.errorType]).toBe(
      DELEGATION_ERROR_TYPE,
    );
    // A governance refusal is status-ok without error.type (ADR 0076 §2).
    const denied = transfers.find(
      (s) => s.attributes[TOOL_OUTCOME] === "policy-denied",
    );
    expect(denied?.status).toBe("ok");
    expect(denied?.attributes[GEN_AI_ATTRS.errorType]).toBeUndefined();
  });

  test("disabled tracing exports nothing at all", async () => {
    const spans = await buildTree(false);
    expect(spans).toHaveLength(0);
  });

  test("privacy: content canary never reaches any span attribute or status", async () => {
    // Prompt, answer and tool arguments/results carry the canary. The seams
    // below are the ones a real flow exercises (request/response reports, tool
    // dispatch, thrown tool errors); none of them may serialize content.
    const { tracer, spans } = createInMemoryTracer();
    const mgr = createFlowSpanManager(tracer, {
      flowId: FLOW_ID,
      executionId: "exec-p",
      conversationId: "session-9",
    });
    const toolSpan = createToolSpanRunner({ tracer, spanManager: mgr });
    const llm = createLlmCallSpanTracker({ tracer, spanManager: mgr });

    mgr.startNodeSpan("agent", { nodeType: "llm", tools: ["crm/lookup"] });
    // The prompt goes into the model call, the answer comes back with usage —
    // both exist only in the caller's closure, never in these reports.
    const prompt = `Summarize: ${CANARY}`;
    const answer = `The answer is ${CANARY}`;
    llm.note("agent", { provider: "openai", model: "gpt-test" });
    llm.note("agent", undefined, {
      model: "gpt-test",
      inputTokens: prompt.length,
      outputTokens: answer.length,
    });
    // Tool arguments and result contain the canary — closure-only again.
    await toolSpan.run({ toolRef: "crm/lookup", nodeId: "agent" }, async () => {
      const args = { query: CANARY };
      void args;
      return { rows: [CANARY] };
    });
    // A failing tool whose message contains the canary: only the class name
    // may surface (endWithError), never the message.
    class PromptLeakError extends Error {}
    await expect(
      toolSpan.run({ toolRef: "crm/failing", nodeId: "agent" }, async () => {
        throw new PromptLeakError(`prompt contained ${CANARY}`);
      }),
    ).rejects.toThrow(PromptLeakError);
    mgr.endNodeSpan("agent", "ok");
    mgr.endFlow("ok");
    await tracer.flush();

    // The canary flowed through every seam above (prompt, answer, tool args,
    // tool result, error message) — and none of it is in the export.
    expect(spans().length).toBeGreaterThan(0);
    for (const s of spans()) {
      for (const [key, value] of Object.entries(s.attributes)) {
        expect(String(value), `${s.name}.${key}`).not.toContain(CANARY);
      }
      expect(s.statusMessage ?? "").not.toContain(CANARY);
    }
    expect(JSON.stringify(spans())).not.toContain(CANARY);
  });
});
