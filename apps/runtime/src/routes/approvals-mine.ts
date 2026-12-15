// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Caller-scoped approvals API (`src/routes/approvals-mine.ts`)
 *
 * The operator plane (`/monitoring/approvals*`) requires operator RBAC or a
 * per-approval capability token (approvalLinkSecret). An embedded chat client
 * — e.g. an embedded ERP assistant, whose approval gate blocks the
 * in-flight `/v1/chat/completions` request while a tool call awaits human
 * review — has neither. It DOES hold the same user bearer that opened the
 * chat request, and every pending approval now carries `ownerKey` =
 * SHA-256 of that bearer (see approval-gate.ts). A verified token also
 * matches by subject, so a refresh does not orphan a pending approval.
 *
 * These routes live under `/v1/*`, so the standard auth middleware has
 * already validated the caller; we hash the caller's bearer (TOKEN_KEY) and
 * match it against `ownerKey`. A caller can therefore only ever list and
 * decide its OWN approvals — no operator rights, no capability secret, no
 * cross-user visibility.
 *
 *   GET  /v1/approvals/mine            — pending approvals owned by the caller
 *   POST /v1/approvals/mine/:id/decide — body { decision: "approved"|"denied" }
 */
import { Hono, type Context } from "hono";
import crypto from "node:crypto";
import {
  approvalRequesterOf,
  approvalSubjectFields,
  auditDecisionEvidence,
  effectiveRuleOf,
} from "../graph/approval-gate.js";
import type { ApprovalRegistry, PendingApproval } from "../graph/approval-gate.js";
import { quorumSummary } from "../graph/approver-quorum.js";
import { AUTH_PRINCIPAL_KEY, TOKEN_KEY } from "../middleware/auth.js";
import type { AuthContext } from "../middleware/auth.js";
import type { AuditLog } from "../observability/audit-log.js";
import {
  AUDIT_UNAVAILABLE_BODY,
  AUDIT_UNAVAILABLE_STATUS,
} from "../compliance/regulated-actions.js";

export interface ApprovalsMineRouterDeps {
  approvalGate: ApprovalRegistry;
  /**
   * Durable audit trail for in-chat decisions (N-28). Same regulated action
   * (`approvals.resolve`) as the operator/link plane, `via: "chat"`.
   */
  auditLog?: AuditLog;
  /**
   * Four-eyes separation (`APPROVAL_REQUIRE_DIFFERENT_APPROVER`). Every route
   * here decides an approval whose `ownerKey` matches the caller's bearer —
   * the same principal that triggered the execution — so with the flag on an
   * `approved` decision is by definition a self-approval and answers 403.
   * A `denied` decision stays allowed: refusing is fail-closed. Approving
   * then requires a different principal, e.g. an operator on the control
   * plane. Off (default) keeps today's behaviour.
   */
  requireDifferentApprover?: boolean;
}

export function ownerKeyOf(token: string | undefined): string | undefined {
  if (token === undefined || token === "") return undefined;
  return crypto.createHash("sha256").update(token).digest("hex");
}

/**
 * The same verified person under a refreshed token. Exported so the AG-UI
 * resume route (ADR 0072 decision 4) applies the SAME caller-scoping rules as
 * this API — an interrupt may only ever be observed by the caller whose
 * approval it is.
 */
export function ownsBySubject(
  ctx: Context<AuthContext>,
  pending: PendingApproval,
): boolean {
  const principal = ctx.get(AUTH_PRINCIPAL_KEY);
  if (pending.ownerSubject === undefined || principal?.verified !== true)
    return false;
  return (
    approvalSubjectFields(principal.claims, principal.tenantId)
      .approvalSubject === pending.ownerSubject
  );
}

/**
 * The decider identity a vote carries (ADR 0060 point 4): built ONLY from
 * claims the auth middleware verified — never from the request body. An
 * unverified caller contributes nothing, which the quorum logic treats as
 * "proves nothing": self-checks fall back to the bearer match the route
 * already made, and `other`/scope rules refuse the vote.
 */
function verifiedDecider(ctx: Context<AuthContext>): {
  subject?: string;
  ids?: string[];
  tenant?: string;
  scopes?: string[];
  service?: boolean;
} {
  const principal = ctx.get(AUTH_PRINCIPAL_KEY);
  if (principal?.verified !== true) return {};
  const claims = principal.claims;
  const subject = approvalSubjectFields(claims, principal.tenantId)
    .approvalSubject;
  const ids = [claims?.sub, claims?.email]
    .map((id) =>
      typeof id === "string" ? id.trim().toLowerCase() : undefined,
    )
    .filter((id): id is string => id !== undefined && id !== "");
  const groups = claims?.groups;
  const scopes =
    typeof groups === "string"
      ? [groups]
      : Array.isArray(groups)
        ? groups.filter((g): g is string => typeof g === "string")
        : [];
  return {
    ...(subject !== undefined ? { subject } : {}),
    ...(ids.length > 0 ? { ids: [...new Set(ids)] } : {}),
    ...(principal.tenantId !== undefined ? { tenant: principal.tenantId } : {}),
    ...(scopes.length > 0 ? { scopes } : {}),
    // A managed API key (`aip-…`) is a service identity: it may deny (relayed
    // refusals are fail-closed) but never counts as a human approver.
    ...(principal.method === "api_key" ? { service: true } : {}),
  };
}

export function createApprovalsMineRouter(
  deps: ApprovalsMineRouterDeps,
): Hono<AuthContext> {
  const router = new Hono<AuthContext>();
  const { approvalGate, auditLog, requireDifferentApprover } = deps;

  // GET /v1/approvals/mine
  // Pending approvals opened by THIS caller (bearer-hash match). The chat UI
  // polls this while its completions request is in flight and renders each
  // entry as a native confirm dialog.
  router.get("/v1/approvals/mine", async (ctx) => {
    const key = ownerKeyOf(ctx.get(TOKEN_KEY));
    if (key === undefined) {
      return ctx.json({ error: "unauthenticated" }, 401);
    }
    const pending = (await approvalGate.listPending()).filter(
      (p) => p.ownerKey === key || ownsBySubject(ctx, p),
    );
    return ctx.json({
      pending: pending.map((p) => {
        // Effective rule + quorum progress, so a `min:2` approval renders as
        // "1 of 2" in the chat widget instead of looking already settled
        // (ADR 0060, WS05-T15).
        const rule = effectiveRuleOf(
          p.rule,
          approvalGate.serviceDefaultRule ?? { approvers: "self" },
        );
        const { needed, received } = quorumSummary(
          rule,
          approvalRequesterOf(p),
          p.decisions ?? [],
        );
        return {
          id: p.id,
          tool: p.tool,
          args: p.args,
          ...(p.title !== undefined ? { title: p.title } : {}),
          ...(p.message !== undefined ? { message: p.message } : {}),
          ...(p.fields !== undefined ? { fields: p.fields } : {}),
          ...(p.expiresAt !== undefined ? { expiresAt: p.expiresAt } : {}),
          requestedAt: p.requestedAt,
          required: { approvers: rule.approvers, scopes: rule.scopes },
          needed,
          received,
        };
      }),
      timeoutMs: approvalGate.timeoutMs,
      // Server clock, so clients can correct their countdown for clock skew.
      now: new Date().toISOString(),
    });
  });

  // POST /v1/approvals/mine/:id/decide  { decision: "approved" | "denied" }
  // Decides one of the caller's own pending approvals. Unknown id, or an id
  // owned by a different caller, answers 404 — deliberately indistinguishable
  // so the route cannot be used to probe for other users' approval ids.
  router.post("/v1/approvals/mine/:id/decide", async (ctx) => {
    const key = ownerKeyOf(ctx.get(TOKEN_KEY));
    if (key === undefined) {
      return ctx.json({ error: "unauthenticated" }, 401);
    }
    let body: { decision?: unknown };
    try {
      body = await ctx.req.json<{ decision?: unknown }>();
    } catch {
      return ctx.json({ error: "invalid JSON body" }, 400);
    }
    const decision = body.decision;
    if (decision !== "approved" && decision !== "denied") {
      return ctx.json(
        { error: `decision must be "approved" or "denied"` },
        400,
      );
    }
    const id = ctx.req.param("id");
    const pending = (await approvalGate.listPending()).find(
      (p) => p.id === id && (p.ownerKey === key || ownsBySubject(ctx, p)),
    );
    if (pending === undefined) {
      return ctx.json({ error: "not found" }, 404);
    }
    // The ownerKey match above proves the decider is the bearer that triggered
    // this execution. With four-eyes separation on, approving here is a
    // self-approval by definition — deny stays allowed (fail-closed).
    if (requireDifferentApprover === true && decision === "approved") {
      return ctx.json(
        {
          error:
            "self-approval is disabled (APPROVAL_REQUIRE_DIFFERENT_APPROVER): " +
            "a different principal must decide this approval",
        },
        403,
      );
    }
    if (approvalGate.verifier !== undefined && decision === "approved") {
      return ctx.json(
        { error: "approving needs a security key; use the approvals inbox in Control" },
        403,
      );
    }
    // Admit the vote under the pending approval's effective rule (ADR 0060):
    // the quorum logic refuses ineligible identities (403), duplicate votes
    // (409), and reports a partial quorum as `recorded` — the first denial
    // settles, an approval needs every required approver.
    const outcome = await approvalGate.submitDecision(id, {
      approved: decision === "approved",
      by: pending.requestedBy ?? "chat-user",
      ...verifiedDecider(ctx),
    });
    if (outcome.status === "rejected") {
      return ctx.json({ error: outcome.message, code: outcome.code }, outcome.httpStatus);
    }
    if (outcome.status === "unknown") {
      // Settled between the list and the decision (timeout / operator decided).
      return ctx.json({ error: "already resolved" }, 409);
    }
    // Regulierte Aktion (Req 1.4): only report success once the decision is
    // durably audited. The approval is already consumed at this point (as on
    // the link plane); a 503 tells the client the trail is missing.
    if (auditLog !== undefined) {
      // Every decider with their time (ADR 0060 point 7): a settling vote
      // consumes the pending record, so the complete list comes from the
      // retained one; a partial quorum reads it back from the pending.
      const deciderEvidence =
        outcome.status === "settled"
          ? (await approvalGate.getResolved(id))?.decisions
          : (await approvalGate.listPending()).find((p) => p.id === id)
              ?.decisions;
      try {
        await auditLog.recordRequired({
          actor: pending.requestedBy ?? "chat-user",
          action: "approvals.resolve",
          target: id,
          outcome: "success",
          details: {
            approved: decision === "approved",
            via: "chat",
            tool: pending.tool,
            executionId: pending.executionId,
            ...(pending.tenantId !== undefined ? { tenantId: pending.tenantId } : {}),
            // Evidence (ADR 0060 point 7): the rule this vote counted under
            // and the quorum state after it.
            ...(pending.rule !== undefined ? { rule: pending.rule } : {}),
            ...(pending.ruleSources !== undefined
              ? { ruleSources: pending.ruleSources }
              : {}),
            ...(deciderEvidence !== undefined
              ? { decisions: auditDecisionEvidence(deciderEvidence) }
              : {}),
            status: outcome.status,
            received: outcome.received,
            needed: outcome.needed,
          },
        });
      } catch {
        return ctx.json(AUDIT_UNAVAILABLE_BODY, AUDIT_UNAVAILABLE_STATUS);
      }
    }
    return ctx.json({
      ok: true,
      id,
      decision,
      status: outcome.status,
      received: outcome.received,
      needed: outcome.needed,
    });
  });

  return router;
}
