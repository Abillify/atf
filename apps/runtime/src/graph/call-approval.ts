// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * One approval per tool call. Several rules may want a human to confirm the
 * same call (argument policy, injection taint, the approval list). Asking once
 * per rule trains reviewers to click through, so the first request carries the
 * reasons of all of them and its approval answers the others.
 *
 * An approval is reused only for exactly the same tool and arguments, and only
 * for a reason the reviewer has read: if a reason appears after the card was
 * shown (the run became tainted meanwhile), the reviewer is asked again.
 */

import { isDeepStrictEqual } from "node:util";
import type { ApprovalDecision, ApprovalRegistry } from "./approval-gate.js";
import { forwardQuorum } from "./approval-gate.js";

export interface ApprovalNotice {
  title: string;
  message: string;
}

export interface CallApproval {
  /** The gate as this call sees it. */
  gate(gate: ApprovalRegistry): ApprovalRegistry;
  /** A guard whose gate, if it has one, is the one of this call. */
  guard<G extends { gate?: ApprovalRegistry }>(guard: G): G;
  /** Id of the approval that let this call run, once there is one. */
  approvalId(): string | undefined;
  /** The approval that let this call run, once there is one. */
  decision(): ApprovalDecision | undefined;
}

export function approvalForCall(
  notices: () => Array<ApprovalNotice | undefined>,
  timeoutMs?: number,
): CallApproval {
  let granted:
    | {
        tool: string;
        args: unknown;
        decision: ApprovalDecision;
        shown: Set<string>;
        id: string | undefined;
      }
    | undefined;

  const wrap = (gate: ApprovalRegistry): ApprovalRegistry => ({
    get enabled() {
      return gate.enabled;
    },
    get globalPatterns() {
      return gate.globalPatterns;
    },
    get timeoutMs() {
      return gate.timeoutMs;
    },
    ...(gate.verifier !== undefined ? { verifier: gate.verifier } : {}),
    ...forwardQuorum(gate),
    requires: (toolRef, nodeConfig) => gate.requires(toolRef, nodeConfig),
    async request(req, notify) {
      if (
        granted !== undefined &&
        granted.tool === req.tool &&
        isDeepStrictEqual(granted.args, req.args) &&
        (req.message === undefined || granted.shown.has(req.message))
      ) {
        return granted.decision;
      }
      const all = new Map<string, string>();
      if (req.message !== undefined) all.set(req.message, req.title ?? "");
      for (const n of notices()) {
        if (n !== undefined && !all.has(n.message)) all.set(n.message, n.title);
      }
      // The reviewer sees a copy that nothing can change under them.
      const args = structuredClone(req.args);
      const title = req.title ?? [...all.values()][0];
      const deadline = req.timeoutMs ?? timeoutMs;
      let id: string | undefined;
      const decision = await gate.request(
        {
          ...req,
          ...(title !== undefined && title !== "" ? { title } : {}),
          ...(all.size > 0 ? { message: [...all.keys()].join("\n\n") } : {}),
          ...(deadline !== undefined ? { timeoutMs: deadline } : {}),
        },
        (pending) => {
          id = pending.id;
          notify?.(pending);
        },
      );
      if (decision.approved) {
        granted = {
          tool: req.tool,
          args,
          decision,
          shown: new Set(all.keys()),
          id,
        };
      }
      return decision;
    },
    resolve: (id, decision) => gate.resolve(id, decision),
    listPending: () => gate.listPending(),
    listResolved: () => gate.listResolved(),
    getResolved: (id) => gate.getResolved(id),
  });

  return {
    gate: wrap,
    guard: (guard) =>
      guard.gate === undefined ? guard : { ...guard, gate: wrap(guard.gate) },
    approvalId: () => granted?.id,
    decision: () => granted?.decision,
  };
}
