// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Harness taint enforcement (ADR-0047 §6, T4.4): while the execution is
 * tainted, the agent harness's OWN delegation decision runs through the same
 * `enforceTaintApproval` rule that guards the tool boundary. A worker node
 * whose declared tools all carry `readOnlyHint` (or that declares no tools)
 * stays read-only and runs unaffected; a worker with a write tool needs an
 * approval and never runs when it is denied. The whole rule is gated behind
 * `TAINT_AGENT_HARNESS` (`on` in the production profile since 0.38; these tests
 * build the config directly, where unset stays `off`), so an off/clean run is
 * unchanged.
 */
import { describe, expect, test } from "bun:test";
import { HumanMessage } from "@langchain/core/messages";
import type { LangGraphRunnableConfig } from "@langchain/langgraph";
import { MockLanguageModelV3 } from "ai/test";
import type { AppConfig } from "../../config/index.js";
import type { McpWrapperService } from "../../mcp/mcp-wrapper.js";
import type { FlowNode } from "../../types/flow.js";
import { createApprovalGate } from "../approval-gate.js";
import { createAgentHarnessNodeHandler } from "../agent-harness.js";
import { createExecutionTaint } from "../execution-taint.js";
import type { HarnessProgress } from "../agent-harness.js";
import type { AgentState, ExecRuntime } from "../graph-engine.js";

const baseConfig: AppConfig = {
  port: 3000,
  flowsDir: "./flows",
  monitoringTransport: "sse",
  mcpServers: [],
  corsOrigins: ["*"],
  monitoringAuthRequired: false,
  logLevel: "error",
  maxToolSteps: 5,
  maxConcurrentExecutions: 50,
};

interface Annotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}

function fakeMcp(annotations?: Annotations): McpWrapperService {
  return {
    connect: async () => {},
    reconnect: async () => {},
    listTools: async () => ["fake/write"],
    getFilteredToolSchema: async (_s: string, t: string) => ({
      name: t,
      ...(annotations !== undefined ? { annotations } : {}),
      inputSchema: { type: "object", properties: {} },
    }),
    refreshSchemaIfChanged: async () => false,
    callTool: async () => ({ content: "ok" }),
    getInstructions: () => undefined,
  } as unknown as McpWrapperService;
}

interface Setup {
  /** TAINT_AGENT_HARNESS value; undefined = unset (off on a built config). */
  harness?: "off" | "on";
  /** Pre-mark the execution taint before the run. */
  tainted: boolean;
  /** Annotations the worker's declared tool reports. */
  annotations?: Annotations;
  /** Worker node declares a tool at all. */
  workerTool?: boolean;
  withGate?: boolean;
  reviewer?: "approve";
  timeoutMs?: number;
}

async function run(setup: Setup): Promise<{
  harness: HarnessProgress;
  workerRan: boolean;
  pendingSeen: number;
  diagnostics: Array<{ code: string; details?: Record<string, unknown> }>;
}> {
  let workerRan = false;
  let pendingSeen = 0;
  const diagnostics: Array<{ code: string; details?: Record<string, unknown> }> =
    [];

  const gate = createApprovalGate({
    enabled: true,
    timeoutMs: setup.timeoutMs ?? 40,
  });
  if (gate === undefined) throw new Error("gate expected");

  // Planner returns one task targeting the worker, then an empty re-plan so
  // the loop settles (completed / exhausted) after the single delegation.
  const plan = JSON.stringify({
    tasks: [{ description: "Untersuche das Ziel", target: "worker" }],
  });
  const empty = JSON.stringify({ tasks: [] });
  let callIndex = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      const text = callIndex === 0 ? plan : empty;
      callIndex += 1;
      return {
        content: [{ type: "text" as const, text }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: {
          inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 1, text: undefined, reasoning: undefined },
        },
        warnings: [],
      };
    },
  });

  const taint = createExecutionTaint();
  if (setup.tainted) taint.mark("retrieval/kb");

  const runtime = {
    appConfig: {
      ...baseConfig,
      ...(setup.harness !== undefined ? { taintAgentHarness: setup.harness } : {}),
    } as AppConfig,
    ctx: { ssoToken: "t", executionId: "exec-harness-taint" },
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    llmProviderFactory: () => model,
    onToken: async () => {},
    onReasoning: async () => {},
    onToolCall: async () => {},
    onToolResult: async () => {},
    onNodeStart: () => {},
    onNodeEnd: async () => {},
    onNodeIo: () => {},
    onNodeDiagnostic: (_n: string, d: { code: string; details?: Record<string, unknown> }) =>
      diagnostics.push(d),
    metrics: {
      recordRequest: () => {},
      recordNode: () => {},
      recordLlmCall: () => {},
      recordLlmRetry: () => {},
      recordLlmFallback: () => {},
      recordRejected: () => {},
      recordCache: () => {},
      recordGuardrail: () => {},
      recordCounter: () => {},
      setActiveExecutions: () => {},
      setQueueDepth: () => {},
      render: () => "",
      summary: () => ({}) as never,
    } as unknown as ExecRuntime["metrics"],
    costTracker: { record: () => {} },
    taint,
    ...(setup.withGate === false ? {} : { approvalGate: gate }),
    mcpWrapper: fakeMcp(setup.annotations),
  } as unknown as ExecRuntime;

  const registry = {
    get: (_type: string) => ({
      factory:
        (_node: FlowNode) =>
        async (): Promise<Partial<AgentState>> => {
          workerRan = true;
          return { messages: [new HumanMessage("Bericht")] };
        },
    }),
  };

  const harnessNode = {
    id: "orchestrator",
    type: "agent-harness",
    llm: { provider: "openai", model: "test-model" },
    config: { allowlist: ["worker"], maxIterations: 3 },
  } as unknown as FlowNode;
  const workerNode = {
    id: "worker",
    type: "llm",
    llm: { provider: "openai", model: "m" },
    ...(setup.workerTool === false ? {} : { tools: ["fake/write"] }),
  } as unknown as FlowNode;
  const nodeMap = new Map<string, FlowNode>([
    ["orchestrator", harnessNode],
    ["worker", workerNode],
  ]);

  const handler = createAgentHarnessNodeHandler(harnessNode, nodeMap, { registry });
  const state = {
    messages: [new HumanMessage("Recherchiere X")],
    context: { ssoToken: "t", executionId: "exec-harness-taint" },
    citations: [],
    toolResults: [],
    errors: [],
    turns: [],
  } as unknown as AgentState;

  // Reviewer polls for the pending approval and optionally approves it.
  const reviewer = (async () => {
    for (let i = 0; i < 200; i++) {
      const pending = await gate.listPending();
      const first = pending[0];
      if (first !== undefined) {
        pendingSeen += 1;
        if (setup.reviewer === "approve") {
          await gate.resolve(first.id, { approved: true, by: "tester" });
        }
        return;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
  })();

  const result = (await handler(state, {
    configurable: { runtime },
  } as LangGraphRunnableConfig)) as { harness?: HarnessProgress };
  await reviewer;

  const harness = result.harness;
  if (harness === undefined) throw new Error("expected harness progress");
  return { harness, workerRan, pendingSeen, diagnostics };
}

describe("agent-harness taint enforcement (ADR-0047 §6)", () => {
  test("on + tainted + write-tool worker: approval asked, worker never runs", async () => {
    const r = await run({ harness: "on", tainted: true });
    expect(r.pendingSeen).toBe(1);
    expect(r.workerRan).toBe(false);
    const task = r.harness.tasks[0];
    expect(task?.status).toBe("failed");
    expect(
      r.diagnostics.some((d) => d.code === "tainted_write_tool_approval"),
    ).toBe(true);
  });

  test("on + tainted + readOnlyHint worker: no approval, worker runs", async () => {
    const r = await run({
      harness: "on",
      tainted: true,
      annotations: { readOnlyHint: true },
    });
    expect(r.pendingSeen).toBe(0);
    expect(r.workerRan).toBe(true);
  });

  test("on + tainted + readOnlyHint+destructiveHint worker: counts as write", async () => {
    const r = await run({
      harness: "on",
      tainted: true,
      annotations: { readOnlyHint: true, destructiveHint: true },
    });
    expect(r.pendingSeen).toBe(1);
    expect(r.workerRan).toBe(false);
  });

  test("on + tainted + worker without declared tools: read-only, runs", async () => {
    const r = await run({ harness: "on", tainted: true, workerTool: false });
    expect(r.pendingSeen).toBe(0);
    expect(r.workerRan).toBe(true);
  });

  test("off (default) + tainted + write-tool worker: unchanged, runs", async () => {
    const r = await run({ tainted: true });
    expect(r.pendingSeen).toBe(0);
    expect(r.workerRan).toBe(true);
  });

  test("on + clean run + write-tool worker: no approval, runs", async () => {
    const r = await run({ harness: "on", tainted: false });
    expect(r.pendingSeen).toBe(0);
    expect(r.workerRan).toBe(true);
  });

  test("on + tainted + reviewer approves: worker runs", async () => {
    const r = await run({
      harness: "on",
      tainted: true,
      timeoutMs: 5000,
      reviewer: "approve",
    });
    expect(r.workerRan).toBe(true);
  });

  test("on + tainted + no gate: worker not run, no_gate diagnostic", async () => {
    const r = await run({ harness: "on", tainted: true, withGate: false });
    expect(r.workerRan).toBe(false);
    const diag = r.diagnostics.find(
      (d) => d.code === "tainted_write_tool_approval",
    );
    expect(diag?.details?.outcome).toBe("no_gate");
  });
});
