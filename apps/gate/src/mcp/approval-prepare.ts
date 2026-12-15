// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Shared preparation of a gated tool call (ADR 0044, WS05-T26).
 *
 * The stateless 2026 router and the stateful elicitation path create the
 * pending approval through THIS function, so both surfaces compute the same
 * effective approver rule (ADR 0060), run the same optional lookup
 * enrichment, store the entry in the same store and render the same
 * presentation. The rule fold, vote admission and token minting stay in
 * `approver-rule.ts` / `governance.ts` — preparation only decides WHO has to
 * approve and WHAT the approver is shown, never whether an answer is valid.
 */

import type { AuthContext } from "../auth/context.ts";
import type { GovernanceConfig } from "../config/schema.ts";
import type { MonitorBus } from "../monitor/events.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import { validateArgs } from "../tools/validate.ts";
import type { ToolResult } from "../tools/types.ts";
import type { ApprovalConsumptionStore } from "./approval-store.ts";
import {
  renderApprovalPresentation,
  renderValue,
  type RenderedApprovalPresentation,
} from "./approval-presentation.ts";
import {
  REQUIRED_APPROVER_RULE_META_KEY,
  combineGateApproverRules,
  parseTransmittedApproverRule,
  type GateEffectiveRule,
} from "./approver-rule.ts";
import {
  GovernancePolicy,
  approvalOwner,
  type GovernancePolicyRef,
} from "./governance.ts";
import type { PendingApproval, PendingApprovalStoreLike } from "./pending-approval-store.ts";

/** The dispatcher surface the lookup enrichment needs (see `callTool`). */
export interface ApprovalLookupCaller {
  callTool(
    input: { name: string; arguments?: Record<string, unknown> },
    requestSignal?: AbortSignal,
    preflighted?: boolean,
    nested?: boolean,
    logicalActionId?: string,
    approvalLookup?: boolean,
  ): Promise<ToolResult>;
}

export interface ApprovalPrepareDeps {
  registry: ToolRegistry;
  bus: MonitorBus;
  policies?: GovernanceConfig;
  /** Shared compiled policy holder, hot-reloaded by `buildApp` (Req 6.3). */
  policyRef?: GovernancePolicyRef;
  /** Shared redeemed-JTI store for approval tokens (Req 6.1). */
  approvalStore?: ApprovalConsumptionStore;
  /** Shared pending-approval store of the approval machinery. */
  pendingStore: PendingApprovalStoreLike;
}

export interface PreparedGateApproval {
  /** The stored pending entry (owner, fingerprint, rule, expiry). */
  pending: PendingApproval;
  /** The effective approver rule, absent for the legacy single-resolver flow. */
  rule?: GateEffectiveRule;
  /** The rendered presentation (title, message, fields) for every surface. */
  presentation: RenderedApprovalPresentation;
}

/**
 * Create the pending approval for a gated call: resolve the effective rule
 * (strictest of the matched rule's declaration, the caller-transmitted rule
 * and the service default — ADR 0060), run the optional lookup enrichment
 * through the dispatcher, store the entry and render the presentation.
 * Publishes `approval_requested` exactly once.
 */
export async function prepareGateApproval(
  deps: ApprovalPrepareDeps,
  dispatcher: ApprovalLookupCaller,
  ctx: AuthContext,
  tool: string,
  args: Record<string, unknown>,
  evidenceContractHash?: string,
  metadata: Record<string, unknown> = {},
): Promise<PreparedGateApproval> {
  const policy = deps.policyRef
    ? deps.policyRef.current
    : deps.policies
      ? new GovernancePolicy(deps.policies, deps.approvalStore)
      : undefined;
  if (!policy) throw new Error("Approval policy is not configured");
  const rule = policy.matchingRule(ctx, tool, deps.registry.accessOf(tool) ?? "read", args);
  const presentation = rule?.approval;
  let lookup: Record<string, unknown> = {};
  if (presentation?.lookup) {
    const executor = deps.registry.getReal(presentation.lookup.tool);
    if (!executor) throw new Error(`Approval lookup tool '${presentation.lookup.tool}' not found`);
    const missing = deps.registry.requiredScopesOf(presentation.lookup.tool).filter((scope) => !ctx.scopes.includes(scope));
    if (missing.length) throw new Error("Approval lookup is not authorized");
    const lookupArgs = renderValue(presentation.lookup.arguments, { args }) as Record<string, unknown>;
    const validation = validateArgs(executor.definition.inputSchema, lookupArgs);
    if (!validation.ok) throw new Error("Approval lookup arguments are invalid");
    // Through the dispatcher so the lookup is subject to policy, rate limit and audit.
    // The caller's transaction token belongs to the gated action (and must stay
    // unconsumed for its later execution), so the lookup runs as read-only
    // approval enrichment outside the TransactionFabric.
    const lookupResult = await dispatcher.callTool(
      { name: presentation.lookup.tool, arguments: lookupArgs },
      undefined,
      false,
      true,
      undefined,
      true,
    );
    if (lookupResult.isError) throw new Error("Approval lookup failed");
    const rows = (lookupResult.structuredContent as { rows?: unknown[] } | undefined)?.rows;
    if (rows && rows.length === 0)
      throw new Error("Approval lookup returned no matching result");
    lookup = (rows?.[0] as Record<string, unknown> | undefined) ?? lookupResult.structuredContent ?? {};
  }
  // ADR 0060 (WS05-T20/T21): the effective approver rule is the strictest
  // of the matched policy rule's declaration, the rule the caller
  // transmitted in request metadata, and the service default (the
  // `requireDifferentApprover` switch). The rule is stored on the pending
  // entry ONLY when a declaration exists — without one the resolver keeps
  // the exact pre-ADR-0060 single-resolver flow.
  const own =
    rule?.approval?.approvers !== undefined
      ? {
          approvers: rule.approval.approvers,
          ...(rule.approval.scope !== undefined ? { scope: rule.approval.scope } : {}),
        }
      : undefined;
  const transmitted = parseTransmittedApproverRule(metadata[REQUIRED_APPROVER_RULE_META_KEY]);
  let effectiveRule: GateEffectiveRule | undefined;
  if (own !== undefined || transmitted !== undefined) {
    effectiveRule = combineGateApproverRules({
      own,
      ...(transmitted !== undefined ? { transmitted } : {}),
      requireDifferentApprover: deps.policies?.approval.requireDifferentApprover === true,
      approverScope: deps.policies?.approval.approverScope ?? "approvals:resolve",
    });
  }
  const pending = await deps.pendingStore.create(
    approvalOwner(ctx),
    ctx.tenantId,
    tool,
    args,
    evidenceContractHash,
    effectiveRule,
  );
  deps.bus.publish({
    tenantId: ctx.tenantId,
    type: "approval_requested",
    username: ctx.username,
    subject: ctx.subject,
    authMethod: ctx.method,
    tool,
    status: "pending",
    meta: { requestState: pending.requestState, expiresAt: new Date(pending.expiresAt).toISOString() },
  });
  const rendered = renderApprovalPresentation({
    tool,
    args,
    ...(presentation !== undefined ? { presentation } : {}),
    lookup,
    ctx,
  });
  return { pending, ...(effectiveRule !== undefined ? { rule: effectiveRule } : {}), presentation: rendered };
}
