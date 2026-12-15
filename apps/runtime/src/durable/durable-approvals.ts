// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Approvals that outlive the process. Inside a durable run the approval is a
 * database row: it survives a restart, can be decided on any replica, and may
 * take days. The run waits for the usual time and then suspends itself.
 */

import crypto from "node:crypto";
import {
  type ApprovalDecision,
  type ApprovalDecisionOutcome,
  type ApprovalProgressListener,
  type ApprovalRegistry,
  approvalRejectionMessage,
  approvalRequesterOf,
  effectiveRuleOf,
  type PendingApproval,
  type ResolvedApproval,
  voteFromDecision,
} from "../graph/approval-gate.js";
import { acceptVote } from "../graph/approver-quorum.js";
import type {
  ApproverRule,
  ApproverRuleSource,
} from "../graph/approver-rule.js";
import { currentDurableRun } from "./durable-run.js";
import type { DurableRunStore } from "./run-store.js";

const RESOLVED_CAP = 500;

export function durableApprovalGate(
  gate: ApprovalRegistry,
  store: DurableRunStore,
  /** How long a durable approval stays open. */
  ttlMs: number,
  /** Service default rule (ADR 0060 point 2) for pendings without one. */
  serviceDefaultRule: ApproverRule = { approvers: "self" },
): ApprovalRegistry {
  // Decisions taken over from an earlier attempt, for this attempt's receipt.
  const resolved = new Map<string, ResolvedApproval>();

  return {
    get enabled() {
      return gate.enabled;
    },
    get globalPatterns() {
      return gate.globalPatterns;
    },
    get serviceDefaultRule() {
      return gate.serviceDefaultRule;
    },
    get timeoutMs() {
      return gate.timeoutMs;
    },
    requires: (toolRef, nodeConfig) => gate.requires(toolRef, nodeConfig),
    async request(req, notify) {
      const run = currentDurableRun();
      if (run === undefined) return gate.request(req, notify);
      const now = Date.now();
      // The rule travels with the stored question (WS05-T08): a reviewer on
      // any replica sees and is checked against the same rule the run asked
      // under, even after a restart.
      const rule = effectiveRuleOf(req.rule, serviceDefaultRule);
      const ruleSources: ApproverRuleSource[] = req.ruleSources ?? [
        { origin: "service-default", rule: serviceDefaultRule },
      ];
      const asked = await store.askApproval(
        run.runId,
        // The message is part of the question: a reason the reviewer has not
        // read is a new one.
        run.key("approval", [req.tool, req.args, req.message ?? ""]),
        {
          ...req,
          id: crypto.randomUUID(),
          requestedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + ttlMs).toISOString(),
          rule,
          ruleSources,
          decisions: [],
        },
      );
      if (asked.decision !== undefined) {
        const { pending, decision } = asked;
        const oldest = resolved.keys().next().value;
        if (resolved.size >= RESOLVED_CAP && oldest !== undefined)
          resolved.delete(oldest);
        resolved.set(pending.id, {
          id: pending.id,
          approved: decision.approved,
          tool: pending.tool,
          nodeId: pending.nodeId,
          executionId: req.executionId,
          args: pending.args,
          ...(decision.signature !== undefined
            ? { signature: decision.signature }
            : {}),
          ...(decision.by !== undefined ? { by: decision.by } : {}),
          ...(decision.timedOut === true ? { timedOut: true } : {}),
          requestedAt: pending.requestedAt,
          decidedAt: new Date(now).toISOString(),
          ...(pending.rule !== undefined ? { rule: pending.rule } : {}),
          ...(pending.ruleSources !== undefined
            ? { ruleSources: pending.ruleSources }
            : {}),
          ...(pending.decisions !== undefined && pending.decisions.length > 0
            ? { decisions: pending.decisions }
            : {}),
          requester: approvalRequesterOf(pending),
        });
        return decision;
      }
      const { pending } = asked;
      const decision = await gate.request(
        // Announced with the time the reviewer really has.
        { ...req, id: pending.id },
        (p) =>
          notify?.({
            ...p,
            ...(pending.expiresAt !== undefined
              ? { expiresAt: pending.expiresAt }
              : {}),
          }),
      );
      if (decision.timedOut !== true) return decision;
      run.suspend();
      return {
        approved: false,
        reason:
          "The run waits for a person to decide and continues afterwards.",
      };
    },
    async resolve(id, decision) {
      const durable = await store.decideApproval(id, decision, Date.now());
      // Wakes the run if it is still waiting here or on another replica.
      const live = await gate.resolve(id, decision);
      return durable !== undefined || live;
    },
    // The vote path for durable approvals (ADR 0060, WS05-T12). The stored
    // question is the source of truth: the vote is admitted against the rule
    // and votes persisted with it, so every replica counts the same set.
    // `appendApprovalVote` is one atomic update, and settling uses the
    // first-decision-wins `decideApproval`, so two replicas can never settle
    // twice. A concurrent duplicate from another replica is deduplicated by
    // the pure quorum logic on the next evaluation (ANNAHME: the read-check
    // window admits a duplicate into storage, never into the count).
    async submitDecision(
      id: string,
      decision: ApprovalDecision,
    ): Promise<ApprovalDecisionOutcome> {
      const stored = await store.getApproval(id);
      if (stored === undefined) return gate.submitDecision(id, decision);
      const rule = effectiveRuleOf(stored.rule, serviceDefaultRule);
      const vote = voteFromDecision(decision, new Date().toISOString());
      const acceptance = acceptVote(
        {
          rule,
          requester: approvalRequesterOf(stored),
          decisions: stored.decisions ?? [],
        },
        vote,
      );
      if (!acceptance.accepted) {
        return {
          status: "rejected",
          httpStatus: acceptance.httpStatus,
          code: acceptance.code,
          message: approvalRejectionMessage(acceptance.code),
        };
      }
      const { outcome } = acceptance;
      if (outcome.state === "pending") {
        const updated = await store.appendApprovalVote(id, vote, Date.now());
        if (updated === undefined) {
          return {
            status: "rejected",
            httpStatus: 409,
            code: "already_resolved",
            message: "The approval was settled elsewhere.",
          };
        }
        return {
          status: "recorded",
          received: outcome.received,
          needed: outcome.needed,
        };
      }
      const approved = outcome.state === "approved";
      const settled: ApprovalDecision = {
        approved,
        ...(decision.by !== undefined ? { by: decision.by } : {}),
        ...(decision.signature !== undefined
          ? { signature: decision.signature }
          : {}),
        ...(approved
          ? {}
          : {
              reason:
                decision.reason ??
                "A reviewer denied this action. It was NOT executed and must not be retried.",
            }),
      };
      // The settling vote is persisted with the decision in one atomic step,
      // so the stored evidence holds EVERY decider even for a receipt built
      // after a restart or on the replica that resumes the run.
      const durable = await store.decideApproval(
        id,
        settled,
        Date.now(),
        vote,
      );
      // Wakes the run if it is still waiting here or on another replica.
      await gate.resolve(id, settled);
      if (durable === undefined) {
        return {
          status: "rejected",
          httpStatus: 409,
          code: "already_resolved",
          message: "The approval was settled elsewhere.",
        };
      }
      // The receipt for THIS attempt is built from the wrapper's record, not
      // from the inner gate's (whose local pending never saw the remote
      // votes): rule, every decider and the requester, straight from the row.
      const oldest = resolved.keys().next().value;
      if (resolved.size >= RESOLVED_CAP && oldest !== undefined)
        resolved.delete(oldest);
      resolved.set(id, {
        id,
        approved,
        tool: durable.tool,
        nodeId: durable.nodeId,
        executionId: durable.executionId,
        args: durable.args,
        ...(settled.signature !== undefined
          ? { signature: settled.signature }
          : {}),
        ...(settled.by !== undefined ? { by: settled.by } : {}),
        requestedAt: durable.requestedAt,
        decidedAt: new Date().toISOString(),
        ...(durable.rule !== undefined ? { rule: durable.rule } : {}),
        ...(durable.ruleSources !== undefined
          ? { ruleSources: durable.ruleSources }
          : {}),
        ...(durable.decisions !== undefined && durable.decisions.length > 0
          ? { decisions: durable.decisions }
          : {}),
        requester: approvalRequesterOf(durable),
      });
      return {
        status: "settled",
        approved,
        received: outcome.received,
        needed: outcome.needed,
      };
    },
    ...(gate.setProgressListener !== undefined
      ? {
          setProgressListener: (listener: ApprovalProgressListener) =>
            gate.setProgressListener?.(listener),
        }
      : {}),
    async listPending() {
      const open = await store.openApprovals(Date.now());
      const ids = new Set(open.map((p) => p.id));
      const rest = (await gate.listPending()).filter((p) => !ids.has(p.id));
      return [...open, ...rest].sort((a, b) =>
        b.requestedAt.localeCompare(a.requestedAt),
      );
    },
    async listResolved() {
      // The wrapper's record wins over the inner gate's for the same id: it
      // carries the full durable evidence (remote votes, requester), while
      // the inner gate only ever saw what settled through it locally.
      const inner = (await gate.listResolved()).filter(
        (r) => !resolved.has(r.id),
      );
      const own = [...inner, ...resolved.values()];
      const open = new Set(
        (await store.openApprovals(Date.now())).map((p) => p.id),
      );
      return own.filter((r) => !open.has(r.id));
    },
    async getResolved(id) {
      const open: PendingApproval[] = await store.openApprovals(Date.now());
      // Timed out here, but the question itself is still open.
      if (open.some((p) => p.id === id)) return undefined;
      return resolved.get(id) ?? gate.getResolved(id);
    },
  };
}
