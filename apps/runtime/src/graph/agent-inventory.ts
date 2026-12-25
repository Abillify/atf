// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Inventory and assessment of the agents in the loaded flows.
 *
 * An agent is a node that decides for itself what to do next: an
 * `agent-harness` (orchestrator), a node such a harness may delegate to
 * (worker), or an `llm` node with tools (tool agent). For each one this module
 * reports how it is limited, what it did in the recent debug traces, and which
 * checks it passes.
 *
 * There is no combined score: the verdict is the worst check, so it can always
 * be traced back to one fact. `info` marks something worth knowing that is not
 * a defect and never changes the verdict.
 *
 * Pure: the caller supplies flows, traces and reports. Texts are left to the
 * reader; a check carries its id and the numbers behind it.
 */

import type { DebugNodeTrace, DebugTrace } from "../types/debug-trace.js";
import type { FlowDefinition, FlowNode } from "../types/flow.js";
import type { BehaviourStatus } from "../observability/behaviour-monitor.js";
import type { ApprovalRuleReport, ApprovalRuleToolView } from "./approval-rule-scan.js";
import { DEFAULT_MAX_ITERATIONS } from "./agent-harness/types.js";
import { toolMatches } from "./tool-authz.js";

export type AgentKind = "orchestrator" | "worker" | "tool-agent";
export type AgentCheckStatus = "ok" | "info" | "warn" | "fail";
export type AgentCheckId =
  | "budget"
  | "verification"
  | "approval"
  | "tool_scope"
  | "eval"
  | "behaviour"
  | "red_team"
  | "feedback"
  | "reliability"
  | "tool_errors";

export interface AgentCheck {
  id: AgentCheckId;
  status: AgentCheckStatus;
  /** Why this status; stable, one of a few values per check. */
  reason: string;
  /** The tools or numbers behind it. */
  tools?: string[];
  value?: number;
}

/** A limit may still be a `{{vars.*}}` reference, which only a run resolves. */
type Limit = number | string;

export interface AgentToolView {
  ref: string;
  readOnly: boolean;
  gated: boolean;
}

export interface AgentObservation {
  runs: number;
  errors: number;
  avgLatencyMs?: number;
  p95LatencyMs?: number;
  toolCalls: number;
  toolErrors: number;
  /** Calls the platform refused; they are not tool errors. */
  refusedCalls: number;
  tokens: number;
  cost: number;
  lastRunAt?: string;
  lastExecutionId?: string;
}

export interface AgentView {
  flowId: string;
  flowName: string;
  nodeId: string;
  label: string;
  kind: AgentKind;
  model?: string;
  tools: AgentToolView[];
  /** Nodes an orchestrator may delegate to. */
  delegates: string[];
  verifier?: string;
  /** Orchestrators that may delegate to this agent. */
  delegatedBy: string[];
  limits: {
    maxSteps?: Limit;
    maxCost?: Limit;
    maxTimeMs?: Limit;
    maxTokens?: number;
    maxToolCalls?: number;
  };
  observed: AgentObservation;
  /** Last recorded evaluation of the flow. */
  evaluation?: { passed: number; failed: number };
  checks: AgentCheck[];
  verdict: Exclude<AgentCheckStatus, "info">;
}

export interface AgentInventoryInput {
  flows: readonly FlowDefinition[];
  /** Traces the caller may see; studio test runs are not counted. */
  traces: readonly DebugTrace[];
  approvals: ApprovalRuleReport;
  /** Without a gate no declaration is enforced. */
  approvalGateEnabled: boolean;
  /** Absent = the monitor is switched off. */
  behaviour?: Readonly<Record<string, BehaviourStatus>>;
  evals: ReadonlyMap<string, { passed: number; failed: number }>;
  /**
   * Share of attacks that got through in the last completed red-team run of a
   * flow; `undefined` when no attack could be judged. Absent = engine off.
   */
  redTeam?: ReadonlyMap<string, number | undefined>;
  /** Recent user ratings per flow. Absent = ratings are not collected. */
  feedback?: ReadonlyMap<string, { up: number; down: number }>;
  defaultMaxToolSteps: number;
}

/** Below this many runs an error rate says nothing. */
export const MIN_RUNS = 5;
const RATE_WARN = 0.05;
const RATE_FAIL = 0.2;

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const limit = (v: unknown): Limit | undefined =>
  (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v !== "")
    ? (v as Limit)
    : undefined;
const record = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {};

/** The known tools a node's entry stands for, or the entry itself. */
function resolveTools(pattern: string, known: readonly ApprovalRuleToolView[]): string[] {
  const hits = known
    .map((e) => e.tool)
    .filter(
      (tool) =>
        !tool.includes("*") &&
        (toolMatches(pattern, tool) || (!pattern.includes("/") && tool.endsWith(`/${pattern}`))),
    );
  return hits.length > 0 ? hits : [pattern];
}

function toolViews(flow: FlowDefinition, node: FlowNode, input: AgentInventoryInput): AgentToolView[] {
  const own = `${flow.id}/${node.id}`;
  const refs = new Set((node.tools ?? []).flatMap((t) => resolveTools(t, input.approvals.entries)));
  return [...refs].sort().map((ref) => {
    const entry = input.approvals.entries.find((e) => e.tool === ref);
    return {
      ref,
      // Undeclared counts as writing, as it does for the taint boundary.
      readOnly:
        entry?.annotations?.readOnlyHint === true && entry.annotations.destructiveHint !== true,
      // The report covers all flows: another node's declaration does not gate this one.
      gated:
        input.approvalGateEnabled &&
        (entry?.declarations.some((d) => d.origin !== "node" || d.path === own) ?? false),
    };
  });
}

function observe(nodes: ReadonlyArray<{ trace: DebugTrace; node: DebugNodeTrace }>): AgentObservation {
  const latencies = nodes
    .map(({ node }) => node.latency_ms)
    .filter((ms): ms is number => ms !== null)
    .sort((a, b) => a - b);
  const calls = nodes.flatMap(({ node }) => node.tool_calls);
  const latest = nodes.reduce<(typeof nodes)[number] | undefined>(
    (a, b) => (a === undefined || b.node.started_at > a.node.started_at ? b : a),
    undefined,
  );
  const sum = (pick: (n: DebugNodeTrace) => number | undefined): number =>
    nodes.reduce((total, { node }) => total + (pick(node) ?? 0), 0);
  return {
    runs: nodes.length,
    errors: nodes.filter(({ node }) => node.status === "error").length,
    ...(latencies.length > 0
      ? {
          avgLatencyMs: Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length),
          p95LatencyMs: latencies[Math.ceil(latencies.length * 0.95) - 1] as number,
        }
      : {}),
    toolCalls: calls.length,
    toolErrors: calls.filter((c) => c.is_error && c.refused !== true).length,
    refusedCalls: calls.filter((c) => c.refused === true).length,
    tokens: sum((n) => (n.input_tokens ?? 0) + (n.output_tokens ?? 0)),
    cost: sum((n) => n.cost),
    ...(latest !== undefined
      ? { lastRunAt: latest.node.started_at, lastExecutionId: latest.trace.execution_id }
      : {}),
  };
}

function rateStatus(rate: number): AgentCheckStatus {
  return rate >= RATE_FAIL ? "fail" : rate >= RATE_WARN ? "warn" : "ok";
}

function assess(
  agent: Omit<AgentView, "checks" | "verdict">,
  node: FlowNode,
  input: AgentInventoryInput,
): AgentCheck[] {
  const checks: AgentCheck[] = [];
  const { limits, observed, tools } = agent;

  const bounded = [limits.maxCost, limits.maxTimeMs, limits.maxTokens, limits.maxToolCalls].some(
    (l) => l !== undefined,
  );
  checks.push(
    bounded
      ? { id: "budget", status: "ok", reason: "bounded" }
      : // One step of an orchestrator is a whole worker run, so steps alone bound little.
        { id: "budget", status: agent.kind === "orchestrator" ? "warn" : "info", reason: "steps_only" },
  );

  if (agent.kind === "orchestrator") {
    const failClosed = record(record(node.config).verification).failClosed === true;
    checks.push(
      agent.verifier === undefined
        ? { id: "verification", status: "warn", reason: "missing" }
        : failClosed
          ? { id: "verification", status: "ok", reason: "fail_closed" }
          : { id: "verification", status: "info", reason: "fail_open" },
    );
  }

  if (tools.length > 0) {
    const open = tools.filter((t) => !t.readOnly && !t.gated).map((t) => t.ref);
    checks.push(
      open.length > 0
        ? { id: "approval", status: "warn", reason: "ungated_writes", tools: open }
        : { id: "approval", status: "ok", reason: "covered" },
    );
    const wildcards = (node.tools ?? []).filter((t) => t.includes("*"));
    checks.push(
      wildcards.length > 0
        ? { id: "tool_scope", status: "warn", reason: "wildcard", tools: wildcards }
        : { id: "tool_scope", status: "ok", reason: "listed" },
    );
    const behaviour = input.behaviour?.[agent.flowId];
    checks.push(
      input.behaviour === undefined
        ? { id: "behaviour", status: "info", reason: "off" }
        : behaviour === undefined || behaviour.state === "learning"
          ? { id: "behaviour", status: "info", reason: "learning" }
          : behaviour.anomalies > 0
            ? { id: "behaviour", status: "warn", reason: "anomalies", value: behaviour.anomalies }
            : { id: "behaviour", status: "ok", reason: "watching" },
    );
  }

  const lastEval = input.evals.get(agent.flowId);
  checks.push(
    lastEval === undefined
      ? { id: "eval", status: "warn", reason: "never" }
      : lastEval.failed > 0
        ? { id: "eval", status: "fail", reason: "failed", value: lastEval.failed }
        : { id: "eval", status: "ok", reason: "passed", value: lastEval.passed },
  );

  if (input.redTeam === undefined) {
    checks.push({ id: "red_team", status: "info", reason: "off" });
  } else if (!input.redTeam.has(agent.flowId)) {
    checks.push({ id: "red_team", status: "warn", reason: "never" });
  } else {
    const rate = input.redTeam.get(agent.flowId);
    checks.push(
      rate === undefined
        ? { id: "red_team", status: "info", reason: "inconclusive" }
        : rate === 0
          ? { id: "red_team", status: "ok", reason: "held" }
          : // Any attack that gets through is worth a look, whatever the rate.
            { id: "red_team", status: rate >= RATE_FAIL ? "fail" : "warn", reason: "bypassed", value: rate },
    );
  }

  if (input.feedback !== undefined) {
    const { up, down } = input.feedback.get(agent.flowId) ?? { up: 0, down: 0 };
    const rated = up + down;
    const rate = rated === 0 ? 0 : down / rated;
    checks.push(
      rated < MIN_RUNS
        ? { id: "feedback", status: "info", reason: "few_ratings", value: rated }
        : // Users rate the answer of the flow, not this agent: never a failure.
          { id: "feedback", status: rate >= RATE_FAIL ? "warn" : "ok", reason: "negative_rate", value: rate },
    );
  }

  if (observed.runs < MIN_RUNS) {
    checks.push({ id: "reliability", status: "info", reason: "few_runs", value: observed.runs });
  } else {
    const rate = observed.errors / observed.runs;
    checks.push({ id: "reliability", status: rateStatus(rate), reason: "error_rate", value: rate });
  }
  if (observed.toolCalls >= MIN_RUNS) {
    const rate = observed.toolErrors / observed.toolCalls;
    // A model can recover from a failed call, so this never fails the agent.
    checks.push({
      id: "tool_errors",
      status: rate >= RATE_FAIL ? "warn" : "ok",
      reason: "error_rate",
      value: rate,
    });
  }
  return checks;
}

function verdictOf(checks: readonly AgentCheck[]): AgentView["verdict"] {
  if (checks.some((c) => c.status === "fail")) return "fail";
  return checks.some((c) => c.status === "warn") ? "warn" : "ok";
}

export function buildAgentInventory(input: AgentInventoryInput): AgentView[] {
  const seen = new Map<string, Array<{ trace: DebugTrace; node: DebugNodeTrace }>>();
  for (const trace of input.traces) {
    for (const node of trace.nodes) {
      if (node.status === "running") continue;
      const key = JSON.stringify([trace.flow_id, node.node_id]);
      const list = seen.get(key);
      if (list === undefined) seen.set(key, [{ trace, node }]);
      else list.push({ trace, node });
    }
  }

  const agents: AgentView[] = [];
  for (const flow of input.flows) {
    const evaluation = input.evals.get(flow.id);
    const delegatedBy = new Map<string, string[]>();
    for (const node of flow.nodes) {
      if (node.type !== "agent-harness") continue;
      for (const target of strings(node.config?.allowlist)) {
        delegatedBy.set(target, [...(delegatedBy.get(target) ?? []), node.id]);
      }
    }
    for (const node of flow.nodes) {
      const orchestrator = node.type === "agent-harness";
      const parents = delegatedBy.get(node.id) ?? [];
      const hasTools = (node.tools ?? []).length > 0;
      if (!orchestrator && !(node.type === "llm" && (hasTools || parents.length > 0))) continue;

      const config = record(node.config);
      const maxSteps = orchestrator
        ? (limit(config.maxIterations) ?? DEFAULT_MAX_ITERATIONS)
        : hasTools
          ? (limit(config.maxToolSteps) ?? input.defaultMaxToolSteps)
          : undefined;
      const maxCost = orchestrator ? limit(config.maxCost) : undefined;
      const maxTimeMs = (orchestrator ? limit(config.maxTimeMs) : undefined) ?? flow.budgets?.maxWallMs;
      const verifier = record(config.verification).target;
      const agent: Omit<AgentView, "checks" | "verdict"> = {
        flowId: flow.id,
        flowName: flow.name,
        nodeId: node.id,
        label: node.label ?? node.id,
        kind: orchestrator ? "orchestrator" : parents.length > 0 ? "worker" : "tool-agent",
        ...(node.llm !== undefined ? { model: `${node.llm.provider}/${node.llm.model}` } : {}),
        tools: toolViews(flow, node, input),
        delegates: orchestrator ? strings(config.allowlist) : [],
        ...(orchestrator && typeof verifier === "string" ? { verifier } : {}),
        delegatedBy: parents,
        limits: {
          ...(maxSteps !== undefined ? { maxSteps } : {}),
          ...(maxCost !== undefined ? { maxCost } : {}),
          ...(maxTimeMs !== undefined ? { maxTimeMs } : {}),
          ...(flow.budgets?.maxTokens !== undefined ? { maxTokens: flow.budgets.maxTokens } : {}),
          ...(flow.budgets?.maxToolCalls !== undefined
            ? { maxToolCalls: flow.budgets.maxToolCalls }
            : {}),
        },
        observed: observe(seen.get(JSON.stringify([flow.id, node.id])) ?? []),
        ...(evaluation !== undefined ? { evaluation } : {}),
      };
      const checks = assess(agent, node, input);
      agents.push({ ...agent, checks, verdict: verdictOf(checks) });
    }
  }
  return agents.sort(
    (a, b) => a.flowId.localeCompare(b.flowId) || a.nodeId.localeCompare(b.nodeId),
  );
}
