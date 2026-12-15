// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * MCP elicitation as an additional approval surface on the stateful
 * transports (ADR 0044, WS05-T26).
 *
 * When `policies.approval.elicitation` is on and the connected client
 * declared the `elicitation.form` capability, an APPROVAL_REQUIRED tool
 * result is answered with an `elicitation/create` form instead of being
 * handed back unanswered. The answer is resolved through the SAME store and
 * the SAME checks as `approvals/resolve` on the stateless endpoint — the
 * pending entry is created by the shared preparation (rule fold, lookup
 * enrichment, audit) and the vote goes through `admitGateVote` +
 * `recordDecision` (or the legacy take/claim flow when no rule was
 * declared). Only a settling approval mints the one-shot token, which then
 * executes the action inside the same call via the dispatcher.
 *
 * Fail-closed invariants (ADR 0044 decisions 2, 3 and WS05-T26):
 * - `requireDifferentApprover: true` → no elicitation is offered at all;
 *   separation of duties must not be collapsed into the requester's session.
 * - Under a rule other than `self` the elicited principal is always the
 *   session's authenticated identity — the requester. An approve is then
 *   rejected by `admitGateVote` (`self_not_allowed`); the quorum is NOT
 *   fulfilled in this session, only shown. A deny stays allowed (deny-wins).
 * - Decline, cancel, timeout, disconnect or any elicitation error leave the
 *   pending approval open on the durable store; the caller gets the plain
 *   APPROVAL_REQUIRED result (enriched with the request state and quorum)
 *   and may resolve through `approvals/resolve` as before.
 */

import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { ElicitRequestFormParams } from "@modelcontextprotocol/sdk/types.js";
import type { AuthContext } from "../auth/context.ts";
import type { GovernanceConfig } from "../config/schema.ts";
import { logger } from "../logger.ts";
import type { ToolResult } from "../tools/types.ts";
import { buildApprovalElicitationForm } from "./approval-presentation.ts";
import { prepareGateApproval, type ApprovalPrepareDeps } from "./approval-prepare.ts";
import {
  admitGateVote,
  evaluateGateQuorum,
  gateQuorumNeeded,
  type GateApprovalVote,
} from "./approver-rule.ts";
import {
  APPROVAL_TOKEN_META_KEY,
  approvalOwner,
  mintApprovalToken,
} from "./governance.ts";
import { evidenceActionContractHash } from "./evidence-contract.ts";
import type { PendingApproval } from "./pending-approval-store.ts";
import type { ToolCallInput } from "./server.ts";

/** Upper bound for one elicitation exchange; the pending entry may outlive it. */
const ELICITATION_TIMEOUT_MS = 120_000;

export interface ElicitationDeps extends ApprovalPrepareDeps {
  policies: GovernanceConfig;
}

/** The dispatcher surface the elicitation path needs. */
export interface ElicitationDispatcher {
  callTool(
    input: ToolCallInput,
    requestSignal?: AbortSignal,
    preflighted?: boolean,
    nested?: boolean,
    logicalActionId?: string,
    approvalLookup?: boolean,
  ): Promise<ToolResult>;
}

/**
 * Whether this call is eligible for an elicitation round-trip: switch on,
 * separation-of-duties service default off (ADR 0044 decision 2), the result
 * is APPROVAL_REQUIRED and the connected client declared the form capability.
 */
export function elicitationEligible(
  policies: GovernanceConfig | undefined,
  clientFormCapable: boolean,
  result: ToolResult,
): boolean {
  return (
    policies?.approval.elicitation === true &&
    policies.approval.requireDifferentApprover !== true &&
    result.isError === true &&
    result.structuredContent?.code === "APPROVAL_REQUIRED" &&
    clientFormCapable
  );
}

/** The original APPROVAL_REQUIRED result, enriched with the elicitation state. */
const fallback = (
  original: ToolResult,
  requestState: string,
  elicitation: Record<string, unknown>,
): ToolResult => {
  const state = typeof elicitation.state === "string" ? elicitation.state : "failed";
  const quorum = elicitation.quorum as { needed?: number; received?: number } | undefined;
  const reason =
    state === "decline" || state === "cancel"
      ? `The elicitation was ${state === "decline" ? "declined" : "cancelled"}.`
      : state === "self_not_allowed"
        ? "You requested this action; under its approver rule you can deny it but not approve it."
        : state === "missing_scope"
          ? `Approving requires the scope ${String(elicitation.missingScope ?? "")}.`
          : state === "quorum_pending"
            ? `Your vote was recorded (${String(quorum?.received ?? 0)}/${String(quorum?.needed ?? 1)} distinct approvals).`
            : state === "already_settled"
              ? "The approval request was already resolved elsewhere."
              : "The elicitation could not be completed.";
  return {
    ...original,
    content: [
      {
        type: "text",
        text:
          `${original.content[0]?.text ?? "Approval required."} ` +
          `${reason} The request stays open (id ${requestState}) — ` +
          "resolve it via approvals/resolve or an approval surface.",
      },
    ],
    structuredContent: {
      ...(original.structuredContent ?? {}),
      approvalRequest: {
        ...((original.structuredContent?.approvalRequest as Record<string, unknown> | undefined) ?? {}),
        requestState,
      },
      elicitation,
    },
  };
};

const deniedResult = (tool: string, requestState: string): ToolResult => ({
  content: [{ type: "text", text: `Approval denied for tool '${tool}'.` }],
  isError: true,
  structuredContent: { code: "APPROVAL_DENIED", requestState },
});

/** Current quorum view of a rule-carrying entry (for the "shown, not fulfilled" answer). */
function quorumOf(pending: PendingApproval): { needed: number; received: number } {
  if (pending.rule === undefined) return { needed: 1, received: 0 };
  const outcome = evaluateGateQuorum(pending.rule, pending.decisions ?? []);
  return { needed: gateQuorumNeeded(pending.rule.approvers), received: outcome.received };
}

/**
 * Run the elicitation round-trip for one APPROVAL_REQUIRED result. Returns
 * the replacement tool result, or `undefined` when the original result
 * should be returned unchanged (ineligible, or preparation failed — the
 * fallback is always the plain APPROVAL_REQUIRED protocol, ADR 0044
 * decision 3).
 */
export async function tryElicitApproval(
  deps: ElicitationDeps,
  dispatcher: ElicitationDispatcher,
  server: Server,
  ctx: AuthContext,
  input: { name: string; arguments: Record<string, unknown>; _meta?: Record<string, unknown> },
  original: ToolResult,
  signal?: AbortSignal,
): Promise<ToolResult | undefined> {
  let evidenceContractHash: string | undefined;
  try {
    evidenceContractHash = evidenceActionContractHash(input._meta, input.name, input.arguments);
  } catch {
    return undefined;
  }
  let prepared: Awaited<ReturnType<typeof prepareGateApproval>>;
  try {
    prepared = await prepareGateApproval(
      deps,
      dispatcher,
      ctx,
      input.name,
      input.arguments,
      evidenceContractHash,
      input._meta ?? {},
    );
  } catch (err) {
    // Preparation (policy, lookup, store capacity) failed: never widen —
    // hand back the plain APPROVAL_REQUIRED and let the operator surfaces act.
    logger.warn("approval elicitation preparation failed", {
      tool: input.name,
      message: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
  const { pending, presentation } = prepared;
  const rule = prepared.rule;
  const form = buildApprovalElicitationForm({
    presentation,
    ...(rule !== undefined ? { rule } : {}),
  });
  let elicited: Awaited<ReturnType<Server["elicitInput"]>>;
  try {
    elicited = await server.elicitInput(
      {
        mode: "form",
        message: form.message,
        requestedSchema: form.requestedSchema as ElicitRequestFormParams["requestedSchema"],
      },
      {
        timeout: Math.min(ELICITATION_TIMEOUT_MS, Math.max(1_000, pending.expiresAt - Date.now())),
        ...(signal !== undefined ? { signal } : {}),
      },
    );
  } catch (err) {
    // Timeout, disconnect or protocol error: the request stays pending.
    logger.warn("approval elicitation failed, leaving the request pending", {
      tool: input.name,
      requestState: pending.requestState,
      message: err instanceof Error ? err.message : String(err),
    });
    return fallback(original, pending.requestState, {
      state: "failed",
      ...(rule !== undefined ? { quorum: quorumOf(pending) } : {}),
    });
  }
  if (elicited.action !== "accept") {
    // decline / cancel: the request stays open on the durable store.
    return fallback(original, pending.requestState, {
      state: elicited.action,
      ...(rule !== undefined ? { quorum: quorumOf(pending) } : {}),
    });
  }
  const decision = elicited.content?.decision === "deny" ? "denied" : "approved";
  const resolverKey = approvalOwner(ctx);
  const { bus } = deps;
  const auditBase = {
    requestState: pending.requestState,
    decision,
    approver: ctx.subject,
    selfResolved: pending.owner === resolverKey,
    surface: "elicitation",
  };
  if (rule !== undefined) {
    // ADR 0060 fold path — identical admission and recording as approvals/resolve.
    const rejection = admitGateVote(rule, { owner: pending.owner }, { key: resolverKey, scopes: ctx.scopes }, decision);
    if (rejection === "self_not_allowed") {
      // WS05-T26: under a rule other than `self` the elicited answer is only
      // the elicited principal's own voice; the requester may not approve its
      // own action. The quorum is shown, fulfilled elsewhere.
      return fallback(original, pending.requestState, {
        state: "self_not_allowed",
        quorum: quorumOf(pending),
      });
    }
    if (rejection === "missing_scope") {
      const missingScope = rule.scopes.find((scope) => !ctx.scopes.includes(scope));
      return fallback(original, pending.requestState, {
        state: "missing_scope",
        missingScope,
        quorum: quorumOf(pending),
      });
    }
    const vote: GateApprovalVote = {
      key: resolverKey,
      subject: ctx.subject,
      tenant: ctx.tenantId,
      scopes: [...ctx.scopes],
      decision,
      at: new Date().toISOString(),
    };
    const recorded = await deps.pendingStore.recordDecision(
      pending.requestState,
      vote,
      gateQuorumNeeded(rule.approvers),
    );
    if (recorded.status !== "recorded") {
      return fallback(original, pending.requestState, {
        state: "already_settled",
        quorum: quorumOf(pending),
      });
    }
    const { outcome } = recorded;
    if (outcome.state === "pending") {
      // Partial quorum: the vote is recorded, the request stays open for the
      // remaining approvers — same audit as the stateless resolver.
      bus.publish({
        tenantId: ctx.tenantId,
        type: "approval_resolved",
        username: ctx.username,
        subject: ctx.subject,
        authMethod: ctx.method,
        tool: input.name,
        status: "pending",
        meta: { ...auditBase, quorum: { state: "pending", needed: outcome.needed, received: outcome.received } },
      });
      return fallback(original, pending.requestState, {
        state: "quorum_pending",
        quorum: { needed: outcome.needed, received: outcome.received },
      });
    }
    if (outcome.state === "denied") {
      bus.publish({
        tenantId: ctx.tenantId,
        type: "approval_resolved",
        username: ctx.username,
        subject: ctx.subject,
        authMethod: ctx.method,
        tool: input.name,
        status: "denied",
        meta: auditBase,
      });
      await deps.pendingStore.markResolved(pending.requestState, "denied");
      return deniedResult(input.name, pending.requestState);
    }
    return settleAndExecute(deps, dispatcher, ctx, pending, resolverKey, input, auditBase, signal);
  }
  // Legacy single-resolver flow (no rule declared): the elicited principal is
  // the session identity, which owns the entry it just requested — take/claim
  // exactly as approvals/resolve does without a rule.
  const taken = await deps.pendingStore.take(pending.requestState, resolverKey);
  if (!taken || !(await deps.pendingStore.claim(pending.requestState, pending.expiresAt))) {
    return fallback(original, pending.requestState, { state: "already_settled" });
  }
  if (decision === "denied") {
    bus.publish({
      tenantId: ctx.tenantId,
      type: "approval_resolved",
      username: ctx.username,
      subject: ctx.subject,
      authMethod: ctx.method,
      tool: input.name,
      status: "denied",
      meta: auditBase,
    });
    await deps.pendingStore.markResolved(pending.requestState, "denied");
    return deniedResult(input.name, pending.requestState);
  }
  return settleAndExecute(deps, dispatcher, ctx, taken, resolverKey, input, auditBase, signal);
}

/** Mint the one-shot token for a settling approval and execute the action. */
async function settleAndExecute(
  deps: ElicitationDeps,
  dispatcher: ElicitationDispatcher,
  ctx: AuthContext,
  pending: PendingApproval,
  resolverKey: string,
  input: { name: string; arguments: Record<string, unknown>; _meta?: Record<string, unknown> },
  auditBase: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const approval = deps.policies.approval;
  const secret = approval.secret || process.env.MCPGATE_APPROVAL_SECRET;
  const signingKey =
    approval.signingKey || process.env.MCPGATE_APPROVAL_SIGNING_KEY || undefined;
  if (!secret && !signingKey) {
    // The vote was recorded and the quorum reached; without a signing secret
    // no token can mint. The entry stays settled-approved for other surfaces
    // to observe, this call reports the configuration gap.
    logger.error("approval elicitation settled but no approval secret is configured", {
      tool: pending.tool,
      requestState: pending.requestState,
    });
    return {
      content: [{ type: "text", text: "Approval service is not configured." }],
      isError: true,
      structuredContent: { code: "APPROVAL_NOT_CONFIGURED", requestState: pending.requestState },
    };
  }
  const approvalToken = await mintApprovalToken({
    subject: pending.owner,
    tool: pending.tool,
    argsFingerprint: pending.fingerprint,
    requestState: pending.requestState,
    ...(pending.evidenceContractHash !== undefined
      ? { evidenceContractHash: pending.evidenceContractHash }
      : {}),
    approver: ctx.subject,
    approverOwner: resolverKey,
    secret: secret ?? "",
    ...(signingKey !== undefined ? { signingKey } : {}),
    ttlMs: approval.ttlMs,
  });
  await deps.pendingStore.markResolved(pending.requestState, "approved", approvalToken);
  // Execute with the minted one-shot token through the same dispatcher, so
  // governance, transaction fabric and audit see a regular approved call.
  // The original request metadata (transaction and evidence contract keys)
  // travels along — the token is bound to the same action-contract hash.
  const executed = await dispatcher.callTool(
    {
      name: pending.tool,
      arguments: pending.args,
      _meta: { ...(input._meta ?? {}), [APPROVAL_TOKEN_META_KEY]: approvalToken },
    },
    signal,
  );
  deps.bus.publish({
    tenantId: ctx.tenantId,
    type: "approval_resolved",
    username: ctx.username,
    subject: ctx.subject,
    authMethod: ctx.method,
    tool: pending.tool,
    status: "approved",
    meta: { ...auditBase, executed: executed.isError !== true },
  });
  return executed;
}
