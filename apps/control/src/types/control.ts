// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Types for the control-plane endpoints surfaced in the dashboard:
 *   GET  /monitoring/approvals       → { pending: PendingApproval[]; resolved: ResolvedApproval[] }
 *   POST /monitoring/approvals/:id
 *   GET  /monitoring/canary          → { deployments: CanaryStatusEntry[] }
 *   POST /monitoring/replay          → ReplayResult
 *
 * Mirror the backend shapes (src/graph/approval-gate.ts, canary.ts, replay.ts).
 */

/**
 * The approver rule a request is decided under (ADR 0060). Mirrors the
 * backend's `EffectiveApproverRule`: `self` (the requester may approve),
 * `other` (a different verified identity) or `{ min: n }` (n distinct
 * approvers). `scopes` are the authority strings every vote must carry.
 */
export interface RequiredApproverRule {
  approvers: "self" | "other" | { min: number };
  scopes: string[];
}

/**
 * One recorded decision of a pending request — a vote that was counted but
 * did not settle it yet (a `{min: n}` rule keeps the request pending until
 * the quorum is complete). Mirrors the backend's `ApprovalVote`.
 */
export interface ApprovalDecision {
  /** Display name of the decider, when known. */
  by?: string;
  /** How the decision arrived (control / chat / link / open / system). */
  via?: string;
  decision: "approved" | "denied";
  /** ISO-8601 time of this decision. */
  at: string;
  /** True for a one-click capability link (satisfies `self` only). */
  capabilityLink?: boolean;
}

export interface PendingApproval {
  id: string;
  executionId: string;
  nodeId: string;
  tool: string;
  args: Record<string, unknown>;
  tenantId?: string;
  requestedAt: string;
  /** Present when approving needs a security key. */
  signing?: ApprovalSigning;
  /**
   * The rule this request is decided under, as the backend resolved it
   * (ADR 0060). Absent on a backend that predates per-tool rules — the UI
   * then behaves as the single-approver flow it did before.
   */
  required?: RequiredApproverRule;
  /** Distinct approvals needed to settle the request. */
  needed?: number;
  /** Distinct approvals received so far. */
  received?: number;
  /** Votes recorded so far, for the "who decided" list. */
  decisions?: ApprovalDecision[];
  /**
   * Lowercased identifiers (subject, email) of the requester. The backend
   * rejects a matching approver for `other`/`{min:n}` (four-eyes); the UI
   * disables Approve for the same viewer instead of letting them hit 403.
   */
  requesterIds?: string[];
}

/** What a security key signs to approve a call (WebAuthn). */
export interface ApprovalSigning {
  challenge: string;
  rpId: string;
  credentialIds: string[];
}

/**
 * A tool approval that has already been decided. Retained briefly on the
 * backend (bounded, recent runs only) so dashboards can show the final
 * outcome — e.g. colouring a graph node green (approved) or red (denied).
 */
export interface ResolvedApproval {
  id: string;
  approved: boolean;
  /** Full tool reference, when known. */
  tool?: string;
  /** Node that requested the approval — maps the decision onto a graph node. */
  nodeId?: string;
  /** Execution the approval belonged to — scopes the decision to one run. */
  executionId?: string;
  /**
   * Arguments the tool was to be called with — lets a dashboard disambiguate
   * multiple same-tool calls in one node by matching on the exact args.
   */
  args?: Record<string, unknown>;
  /** Reviewer identifier, when known. */
  by?: string;
  /** True when the decision was the timeout auto-deny (counts as denied). */
  timedOut?: boolean;
  /** ISO-8601 timestamp when the approval was first requested (mirrors PendingApproval.requestedAt). */
  requestedAt?: string;
  decidedAt: string;
}

/**
 * One declaration contributing to a tool's rule, with its location
 * (ADR 0060 point 7). Mirrors the backend's `ApprovalRuleDeclarationView`.
 */
export interface ApprovalRuleDeclaration {
  /** Which list the declaration came from. */
  origin: "node" | "global" | "tool-authz" | "service-default";
  /** Where it was declared: `flow/node`, `tool-authz:<ruleId>`, `APPROVAL_REQUIRE_TOOLS`. */
  path: string;
  /** The pattern that matched this tool (absent for a tool-authz rule id). */
  pattern?: string;
  /** The tool-authorization rule id, when the source is a policy rule. */
  ruleId?: string;
  /** The rule this source contributes; absent for a bare "requires approval". */
  rule?: RequiredApproverRule;
}

/**
 * One row of the effective-rule report: everything an operator needs about
 * one tool (WS05-T24). Mirrors the backend's `ApprovalRuleToolView`.
 */
export interface ApprovalRuleToolView {
  /** Tool reference, or a declared pattern with no inventory hit. */
  tool: string;
  /** True when any declaration gates this tool. */
  gated: boolean;
  /** The rule a call of this tool is decided under. */
  rule: RequiredApproverRule;
  /** True when no explicit rule matched and the service default applies. */
  fromServiceDefault: boolean;
  /** Every declaration gating this tool, in node → global → tool-authz order. */
  declarations: ApprovalRuleDeclaration[];
  /** MCP annotations when the tool is known in the inventory. */
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

/**
 * `GET /monitoring/approval-rules` — the effective approver rule per tool
 * (ADR 0060 point 7, WS05-T24).
 */
export interface ApprovalRuleReport {
  /** The deployment-wide default every ungated call falls back to. */
  serviceDefault: RequiredApproverRule;
  /** The global gating list (`APPROVAL_REQUIRE_TOOLS`). */
  globalPatterns: string[];
  /** One entry per known tool and per declared pattern, sorted by tool. */
  entries: ApprovalRuleToolView[];
}

export interface CanaryStats {
  samples: number;
  errors: number;
  scoreSum: number;
  scoreCount: number;
}

export interface CanaryStatusEntry {
  flow: string;
  candidate: string;
  trafficPercent: number;
  rolledBack: boolean;
  stable: CanaryStats;
  canary: CanaryStats;
}

export interface ReplayResult {
  executionId: string;
  originalFlowId: string;
  replayedFlowId: string;
  originalResponse: string;
  replayedResponse: string;
  similarity: number;
  changed: boolean;
}
