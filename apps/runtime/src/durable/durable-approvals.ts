// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Approvals that outlive the process. Inside a durable run the approval is a
 * database row: it survives a restart, can be decided on any replica, and may
 * take days. The run waits for the usual time and then suspends itself.
 */

import crypto from "node:crypto";
import type {
  ApprovalRegistry,
  PendingApproval,
  ResolvedApproval,
} from "../graph/approval-gate.js";
import { currentDurableRun } from "./durable-run.js";
import type { DurableRunStore } from "./run-store.js";

const RESOLVED_CAP = 500;

export function durableApprovalGate(
  gate: ApprovalRegistry,
  store: DurableRunStore,
  /** How long a durable approval stays open. */
  ttlMs: number,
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
    get timeoutMs() {
      return gate.timeoutMs;
    },
    requires: (toolRef, nodeConfig) => gate.requires(toolRef, nodeConfig),
    async request(req, notify) {
      const run = currentDurableRun();
      if (run === undefined) return gate.request(req, notify);
      const now = Date.now();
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
        },
      );
      if (asked.decision !== undefined) {
        const { pending, decision } = asked;
        const oldest = resolved.keys().next().value;
        if (resolved.size >= RESOLVED_CAP && oldest !== undefined) resolved.delete(oldest);
        resolved.set(pending.id, {
          id: pending.id,
          approved: decision.approved,
          tool: pending.tool,
          nodeId: pending.nodeId,
          executionId: req.executionId,
          args: pending.args,
          ...(decision.signature !== undefined ? { signature: decision.signature } : {}),
          ...(decision.by !== undefined ? { by: decision.by } : {}),
          ...(decision.timedOut === true ? { timedOut: true } : {}),
          requestedAt: pending.requestedAt,
          decidedAt: new Date(now).toISOString(),
        });
        return decision;
      }
      const { pending } = asked;
      const decision = await gate.request(
        // Announced with the time the reviewer really has.
        { ...req, id: pending.id },
        (p) => notify?.({ ...p, ...(pending.expiresAt !== undefined ? { expiresAt: pending.expiresAt } : {}) }),
      );
      if (decision.timedOut !== true) return decision;
      run.suspend();
      return {
        approved: false,
        reason: "The run waits for a person to decide and continues afterwards.",
      };
    },
    async resolve(id, decision) {
      const durable = await store.decideApproval(id, decision, Date.now());
      // Wakes the run if it is still waiting here or on another replica.
      const live = await gate.resolve(id, decision);
      return durable !== undefined || live;
    },
    async listPending() {
      const open = await store.openApprovals(Date.now());
      const ids = new Set(open.map((p) => p.id));
      const rest = (await gate.listPending()).filter((p) => !ids.has(p.id));
      return [...open, ...rest].sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
    },
    async listResolved() {
      const own = [...(await gate.listResolved()), ...resolved.values()];
      const open = new Set((await store.openApprovals(Date.now())).map((p) => p.id));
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
