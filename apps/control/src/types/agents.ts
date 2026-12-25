// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** Response shapes of the Runtime's agent endpoints. */

/** `GET /monitoring/agents` (runtime `graph/agent-inventory.ts`). */
export interface AgentInventory {
  generatedAt: string;
  window: { executions: number; tenantScoped: boolean };
  agents: AgentView[];
}

export type AgentKind = "orchestrator" | "worker" | "tool-agent";
export type AgentCheckStatus = "ok" | "info" | "warn" | "fail";
export type AgentVerdict = Exclude<AgentCheckStatus, "info">;

export interface AgentCheck {
  id: string;
  status: AgentCheckStatus;
  reason: string;
  tools?: string[];
  value?: number;
}

export interface AgentView {
  flowId: string;
  flowName: string;
  nodeId: string;
  label: string;
  kind: AgentKind;
  model?: string;
  tools: Array<{ ref: string; readOnly: boolean; gated: boolean }>;
  delegates: string[];
  verifier?: string;
  delegatedBy: string[];
  limits: {
    maxSteps?: number | string;
    maxCost?: number | string;
    maxTimeMs?: number | string;
    maxTokens?: number;
    maxToolCalls?: number;
  };
  observed: {
    runs: number;
    errors: number;
    avgLatencyMs?: number;
    p95LatencyMs?: number;
    toolCalls: number;
    toolErrors: number;
    refusedCalls: number;
    tokens: number;
    cost: number;
    lastRunAt?: string;
    lastExecutionId?: string;
  };
  /** Last recorded evaluation of the flow. */
  evaluation?: { passed: number; failed: number };
  checks: AgentCheck[];
  verdict: AgentVerdict;
}

/** `GET /admin/agent-sessions` (runtime `external-agents/session.ts`). */
export interface AgentSession {
  id: string;
  agent: string;
  state: "active" | "closed" | "failed";
  reason?: string;
  created_at: string;
  expires_at: string;
  actions: { used: number; pending: number; limit: number };
  tainted: boolean;
  applied_changes: unknown[];
  receipt_id?: string;
  owner: string;
  tenant?: string;
}

export interface AgentSessionDetail extends AgentSession {
  action_log: Array<{
    id: string;
    tool: string;
    started_at: string;
    finished_at?: string;
    outcome: "pending" | "stopped" | "success" | "error" | "refused";
  }>;
}

export interface AgentProfile {
  id: string;
  description?: string;
  tools: string[];
  requires_approval: string[];
  required_scopes: string[];
  workspace: boolean;
  caps: { actions: number; wallTimeMinutes: number };
}

export interface AgentSessionList {
  profiles: AgentProfile[];
  sessions: AgentSession[];
}

/** `GET /monitoring/behaviour` (runtime `observability/behaviour-monitor.ts`). */
export interface BehaviourReport {
  mode: "off" | "observe" | "approve";
  flows: Record<
    string,
    { state: "learning" | "watching"; runs: number; runsNeeded: number; anomalies: number }
  >;
}
