// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Effective approver rule on the debug trace (ADR 0060 point 7, WS05-T18).
 *
 * A gated tool step must record WHO had to decide — the effective rule, its
 * scopes and the declarations it was derived from — so an operator reading a
 * post-mortem sees the rule that applied, not only that someone approved. The
 * rule is written before the gate is consulted, so a denial or timeout still
 * carries it. An ungated step carries none, which keeps "ran under the default
 * `self`" distinguishable from "never gated".
 */
import { describe, test, expect } from "bun:test";
import { createGraphEngine } from "../graph-engine.js";
import { createApprovalGate } from "../approval-gate.js";
import type { Embedder } from "../semantic-cache.js";
import type { FlowRegistry } from "../flow-parser.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { AppConfig } from "../../config/index.js";
import type { McpWrapperService } from "../../mcp/mcp-wrapper.js";
import type { ApproverRule } from "../approver-rule.js";
import { InMemoryDebugTraceStore } from "../../monitoring/debug-trace-store.js";
import type { DebugToolCall } from "../../types/debug-trace.js";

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
  defaultLlm: { provider: "openai", model: "mock-model" },
};

const fakeEmbedder: Embedder = {
  async embed(): Promise<number[]> {
    return [1, 0];
  },
};

function registry(flow: FlowDefinition): FlowRegistry {
  const map = new Map<string, FlowDefinition>([[flow.id, flow]]);
  return { get: (id) => map.get(id), list: () => [...map.values()] };
}

function fakeMcp(onCall: () => void): McpWrapperService {
  return {
    connect: async () => {},
    reconnect: async () => {},
    listTools: async () => ["act"],
    getFilteredToolSchema: async (_s: string, t: string) => ({
      name: t,
      inputSchema: { type: "object", properties: {} },
    }),
    refreshSchemaIfChanged: async () => false,
    callTool: async () => {
      onCall();
      return { content: "ok" };
    },
    getInstructions: () => undefined,
  };
}

/** A single tool node, gated (or not) by `requiresApproval`. */
function flow(requiresApproval: unknown): FlowDefinition {
  return {
    id: "rule-trace-flow",
    name: "Approver rule trace",
    nodes: [
      {
        id: "act",
        type: "tool",
        tools: ["fake/act"],
        ...(requiresApproval === undefined
          ? {}
          : { config: { requiresApproval } }),
      },
    ],
    edges: [],
  };
}

interface Setup {
  requiresApproval?: unknown;
  serviceDefault?: ApproverRule;
  timeoutMs?: number;
  reviewer?: "approve";
}

async function run(setup: Setup): Promise<{
  called: boolean;
  actCall: DebugToolCall | undefined;
}> {
  let called = false;
  const gate = createApprovalGate({
    enabled: true,
    timeoutMs: setup.timeoutMs ?? 30,
    ...(setup.serviceDefault !== undefined
      ? { serviceDefaultRule: setup.serviceDefault }
      : {}),
  });
  if (gate === undefined) throw new Error("gate expected");
  const engine = createGraphEngine(baseConfig, {
    flowRegistry: registry(flow(setup.requiresApproval)),
    mcpWrapper: fakeMcp(() => {
      called = true;
    }),
    llmProviderFactory: () => {
      throw new Error("no LLM node in this flow");
    },
    embedder: fakeEmbedder,
    approvalGate: gate,
  });
  const debug = new InMemoryDebugTraceStore();
  engine.setDebugStore?.(debug);
  const executionId = `exec-${Math.random().toString(36).slice(2)}`;
  const reviewer = (async () => {
    if (setup.reviewer !== "approve") return;
    for (let i = 0; i < 200; i++) {
      const pending = await gate.listPending();
      const first = pending[0];
      if (first !== undefined) {
        await gate.resolve(first.id, { approved: true, by: "tester" });
        return;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
  })();
  await engine.executeFlow(
    "rule-trace-flow",
    [{ role: "user", content: "do it" }],
    { ssoToken: "a.b.c", executionId },
    async () => {},
    async () => {},
  );
  await reviewer;
  const actCall = debug
    .getTrace(executionId)
    ?.nodes.find((n) => n.node_id === "act")
    ?.tool_calls?.findLast((c) => c.name === "fake/act");
  return { called, actCall };
}

describe("effective approver rule on the debug trace (ADR 0060 point 7, WS05-T18)", () => {
  test("an `other` node rule is recorded on the gated tool step", async () => {
    const r = await run({
      requiresApproval: [
        { tool: "fake/act", approval: { approvers: "other" } },
      ],
      timeoutMs: 5000,
      reviewer: "approve",
    });
    expect(r.called).toBe(true);
    const rule = r.actCall?.approval_rule;
    if (rule === undefined) throw new Error("missing approval_rule on step");
    expect(rule.approvers).toBe("other");
    expect(rule.scopes).toEqual([]);
    // The node declaration is named as the source the rule came from.
    const nodeSource = rule.sources?.find((s) => s.origin === "node");
    expect(nodeSource?.pattern).toBe("fake/act");
    expect(nodeSource?.rule?.approvers).toBe("other");
  });

  test("a `{min:2}` rule with a scope records both and the node source", async () => {
    const r = await run({
      requiresApproval: [
        {
          tool: "fake/act",
          approval: { approvers: { min: 2 }, scope: "finance:write" },
        },
      ],
      timeoutMs: 5000,
      reviewer: "approve",
    });
    const rule = r.actCall?.approval_rule;
    if (rule === undefined) throw new Error("missing approval_rule on step");
    expect(rule.approvers).toEqual({ min: 2 });
    expect(rule.scopes).toEqual(["finance:write"]);
  });

  test("no explicit rule falls back to the service default and names it", async () => {
    const r = await run({
      // A bare pattern gates the tool but says nothing about who approves.
      requiresApproval: ["fake/act"],
      serviceDefault: { approvers: "other" },
      timeoutMs: 5000,
      reviewer: "approve",
    });
    const rule = r.actCall?.approval_rule;
    if (rule === undefined) throw new Error("missing approval_rule on step");
    expect(rule.approvers).toBe("other");
    const defaultSource = rule.sources?.find(
      (s) => s.origin === "service-default",
    );
    expect(defaultSource?.rule?.approvers).toBe("other");
  });

  test("a denied call still records the rule that was in force", async () => {
    // No reviewer, short timeout: the gate auto-denies, the tool never runs —
    // but the step was gated, so the rule is on it.
    const r = await run({
      requiresApproval: [
        { tool: "fake/act", approval: { approvers: "other" } },
      ],
      timeoutMs: 20,
    });
    expect(r.called).toBe(false);
    const rule = r.actCall?.approval_rule;
    if (rule === undefined) throw new Error("missing approval_rule on step");
    expect(rule.approvers).toBe("other");
  });

  test("an ungated step carries no approval rule", async () => {
    const r = await run({});
    expect(r.called).toBe(true);
    expect(r.actCall?.approval_rule).toBeUndefined();
  });
});
