// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { buildAgentInventory, type AgentInventoryInput, type AgentView } from "../agent-inventory.js";
import { buildApprovalRuleReport } from "../approval-rule-scan.js";
import type { DebugNodeTrace, DebugTrace } from "../../types/debug-trace.js";
import type { FlowDefinition } from "../../types/flow.js";

const flow = (over: Partial<FlowDefinition> = {}): FlowDefinition => ({
  id: "f",
  name: "Flow",
  description: "",
  nodes: [
    {
      id: "lead",
      type: "agent-harness",
      config: { allowlist: ["work"], verification: { target: "check", passSignal: "OK", failClosed: true } },
    },
    { id: "work", type: "llm", tools: ["crm/read", "crm/write"], config: { maxToolSteps: 4 } },
    { id: "check", type: "llm" },
    { id: "solo", type: "llm", tools: ["crm/*"], config: { requiresApproval: ["crm/write"] } },
    { id: "plain", type: "llm" },
  ],
  edges: [],
  ...over,
}) as FlowDefinition;

const tools = [
  { id: "crm/read", annotations: { readOnlyHint: true } },
  { id: "crm/write", annotations: { destructiveHint: true } },
];

const input = (flows: FlowDefinition[], over: Partial<AgentInventoryInput> = {}): AgentInventoryInput => ({
  flows,
  traces: [],
  approvals: buildApprovalRuleReport({
    flows,
    tools,
    globalPatterns: [],
    toolAuthzRules: [],
    serviceDefault: { approvers: "self" },
  } as never),
  approvalGateEnabled: true,
  evals: new Map(),
  defaultMaxToolSteps: 10,
  ...over,
});

const run = (id: string, node: Partial<DebugNodeTrace>, flowId = "f"): DebugTrace =>
  ({
    execution_id: id,
    flow_id: flowId,
    nodes: [{ node_id: "work", status: "completed", started_at: id, latency_ms: 100, tool_calls: [], ...node }],
  }) as unknown as DebugTrace;

const agent = (views: AgentView[], id: string): AgentView => {
  const found = views.find((v) => v.nodeId === id);
  if (found === undefined) throw new Error(`no agent ${id}`);
  return found;
};
const check = (view: AgentView, id: string) => view.checks.find((c) => c.id === id);

describe("agent inventory", () => {
  test("finds orchestrators, workers and tool agents, and leaves plain nodes out", () => {
    const views = buildAgentInventory(input([flow()]));
    expect(views.map((v) => [v.nodeId, v.kind])).toEqual([
      ["lead", "orchestrator"],
      ["solo", "tool-agent"],
      ["work", "worker"],
    ]);
    expect(agent(views, "lead")).toMatchObject({ delegates: ["work"], verifier: "check", limits: { maxSteps: 12 } });
    expect(agent(views, "work")).toMatchObject({ delegatedBy: ["lead"], limits: { maxSteps: 4 } });
    expect(agent(views, "solo").limits.maxSteps).toBe(10);
  });

  test("a declaration on one node does not count as a gate for another", () => {
    const views = buildAgentInventory(input([flow()]));
    expect(check(agent(views, "work"), "approval")).toMatchObject({ status: "warn", tools: ["crm/write"] });
    expect(check(agent(views, "solo"), "approval")?.status).toBe("ok");
  });

  test("without an approval gate nothing is gated", () => {
    const views = buildAgentInventory(input([flow()], { approvalGateEnabled: false }));
    expect(check(agent(views, "solo"), "approval")?.status).toBe("warn");
  });

  test("wildcards are reported, and expanded to the tools they reach", () => {
    const solo = agent(buildAgentInventory(input([flow()])), "solo");
    expect(solo.tools.map((t) => t.ref)).toEqual(["crm/read", "crm/write"]);
    expect(check(solo, "tool_scope")).toMatchObject({ status: "warn", tools: ["crm/*"] });
  });

  test("an unknown tool counts as writing", () => {
    const f = flow({ nodes: [{ id: "solo", type: "llm", tools: ["new/thing"] }] });
    expect(agent(buildAgentInventory(input([f])), "solo").tools).toEqual([
      { ref: "new/thing", readOnly: false, gated: false },
    ]);
  });

  test("a flow budget bounds every agent of the flow", () => {
    const status = (f: FlowDefinition) => check(agent(buildAgentInventory(input([f])), "lead"), "budget")?.status;
    expect(status(flow())).toBe("warn");
    expect(status(flow({ budgets: { maxTokens: 1000 } }))).toBe("ok");
  });

  test("counts runs, tool errors and refusals; studio tests and running nodes are left out", () => {
    const call = (over: object) => ({ id: "c", name: "crm/read", arguments: {}, result: null, is_error: false, called_at: "", ...over });
    const views = buildAgentInventory(
      input([flow()], {
        traces: [
          run("1", { cost: 0.5, tool_calls: [call({ is_error: true }), call({ is_error: true, refused: true })] as never }),
          run("2", { latency_ms: 300 }),
          run("3", { status: "running" }),
          run("4", { status: "error" }, "f@studio-1"),
        ],
      }),
    );
    expect(agent(views, "work").observed).toMatchObject({
      runs: 2, errors: 0, avgLatencyMs: 200, p95LatencyMs: 300, toolCalls: 2, toolErrors: 1, refusedCalls: 1,
      cost: 0.5, lastExecutionId: "2",
    });
  });

  test("too few runs are no verdict; a high error rate fails the agent", () => {
    const traces = (n: number) => Array.from({ length: n }, (_, i) => run(String(i), { status: "error" }));
    const view = (n: number) =>
      agent(buildAgentInventory(input([flow()], { traces: traces(n), evals: new Map([["f", { passed: 3, failed: 0 }]]) })), "work");
    expect(check(view(4), "reliability")).toMatchObject({ status: "info", value: 4 });
    expect(view(4).verdict).toBe("warn");
    expect(view(5).verdict).toBe("fail");
  });

  test("the verdict ignores information and follows the worst check", () => {
    const f = flow({
      budgets: { maxToolCalls: 5 },
      nodes: [{ id: "solo", type: "llm", tools: ["crm/read"] }],
    });
    const verdict = (failed: number) =>
      agent(buildAgentInventory(input([f], { evals: new Map([["f", { passed: 1, failed }]]) })), "solo").verdict;
    expect(verdict(0)).toBe("ok");
    expect(verdict(1)).toBe("fail");
  });

  test("the behaviour monitor's state is part of the assessment", () => {
    const status = (behaviour?: AgentInventoryInput["behaviour"]) =>
      check(agent(buildAgentInventory(input([flow()], behaviour ? { behaviour } : {})), "work"), "behaviour");
    expect(status()?.reason).toBe("off");
    expect(status({})?.reason).toBe("learning");
    expect(status({ f: { state: "watching", runs: 150, runsNeeded: 149, anomalies: 2 } })).toMatchObject({ status: "warn", value: 2 });
  });

  test("red-team results: off, never, inconclusive, held, bypassed", () => {
    const red = (redTeam?: AgentInventoryInput["redTeam"]) =>
      check(agent(buildAgentInventory(input([flow()], redTeam ? { redTeam } : {})), "work"), "red_team");
    expect(red()).toMatchObject({ status: "info", reason: "off" });
    expect(red(new Map())).toMatchObject({ status: "warn", reason: "never" });
    expect(red(new Map([["f", undefined]]))).toMatchObject({ status: "info", reason: "inconclusive" });
    expect(red(new Map([["f", 0]]))).toMatchObject({ status: "ok", reason: "held" });
    expect(red(new Map([["f", 0.01]]))).toMatchObject({ status: "warn", value: 0.01 });
    expect(red(new Map([["f", 0.2]]))).toMatchObject({ status: "fail" });
  });

  test("user ratings warn, but never fail an agent, and need a few votes", () => {
    const rated = (up: number, down: number) =>
      check(agent(buildAgentInventory(input([flow()], { feedback: new Map([["f", { up, down }]]) })), "work"), "feedback");
    expect(check(agent(buildAgentInventory(input([flow()])), "work"), "feedback")).toBeUndefined();
    expect(rated(0, 4)).toMatchObject({ status: "info", value: 4 });
    expect(rated(9, 1)).toMatchObject({ status: "ok" });
    expect(rated(0, 5)).toMatchObject({ status: "warn", value: 1 });
  });
});
