"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import { useState } from "react";
import { Inbox } from "lucide-react";
import type { ApprovalDecision, PendingApproval } from "../types/control";
import { Badge, Button, EmptyState } from "../lib/ui";
import { RequireRole, useAuth } from "../lib/auth";
import { decodeJwtSubjectClaims } from "../lib/jwt-claims";
import { translate } from "../lib/i18n";
import { LoadError } from "./LoadError";

/**
 * Whether the viewer is the requester of this call and therefore barred from
 * approving it (ADR 0060 four-eyes). Only `other`/`{min:n}` rules exclude the
 * requester; `self` lets them approve. The viewer's identity is the lowercased
 * `sub`/`email` of their token — the same space the backend matches
 * `requesterIds` against. This is a UI hint only: the backend answers 403 for
 * a self-approval regardless, so an unknown identity never wrongly disables.
 */
function requesterCannotApprove(
  item: PendingApproval,
  token: string | undefined,
): boolean {
  const approvers = item.required?.approvers;
  if (approvers === undefined || approvers === "self") return false;
  const ids = item.requesterIds;
  if (ids === undefined || ids.length === 0 || token === undefined) return false;
  const { sub, email } = decodeJwtSubjectClaims(token);
  return (sub !== null && ids.includes(sub)) || (email !== null && ids.includes(email));
}

/** A short label for one recorded vote, for the "decided by" list. */
function deciderLabel(d: ApprovalDecision): string {
  return d.by ?? translate("approvalsPanel.anApprover");
}

export interface ApprovalsPanelProps {
  pending: PendingApproval[];
  isLoading?: boolean;
  error?: string | null;
  // The panel awaits the call and reads the outcome: `false` or
  // `{ ok: false, status }` (the hook) mean the decision was not applied;
  // plain void callbacks (tests) count as success.
  onResolve: (
    id: string,
    approved: boolean,
    opts?: { reason?: string; by?: string },
  ) => undefined | boolean | DecisionOutcome | Promise<undefined | boolean | DecisionOutcome>;
}

type DecisionOutcome = { ok: boolean; status?: number; unsigned?: boolean };

function age(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(ms)) return "—";
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s ago`;
  return `${Math.floor(s / 60)}m ${s % 60}s ago`;
}

function ApprovalCard({
  item,
  onResolve,
}: {
  item: PendingApproval;
  onResolve: ApprovalsPanelProps["onResolve"];
}): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const { token } = useAuth();
  // The requester may not approve their own call under `other`/`{min:n}`;
  // deny stays available so they can withdraw their own request.
  const lockedOut = requesterCannotApprove(item, token);
  // A multi-approver rule shows its progress; a single-approver rule (or a
  // backend that predates per-tool rules) shows nothing extra.
  const needed = item.needed ?? 1;
  const received = item.received ?? 0;
  const showQuorum = needed > 1;
  const decisions = item.decisions ?? [];

  const act = async (approved: boolean): Promise<void> => {
    setBusy(true);
    setFailure(null);
    try {
      const result = await onResolve(item.id, approved, { by: "dashboard" });
      const outcome = typeof result === "object" && result !== null ? result : undefined;
      if (result === false || (outcome !== undefined && !outcome.ok)) {
        setFailure(
          translate(
            outcome?.unsigned === true
              ? "approvalsPanel.signatureMissing"
              : outcome?.status === 403
                ? "approvalsPanel.decisionForbidden"
                : "approvalsPanel.decisionFailed",
          ),
        );
      }
    } catch {
      setFailure(translate("approvalsPanel.decisionFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-lg border border-warning-border bg-warning-soft p-4 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Badge variant="warning">{translate("approvalsPanel.awaitingApproval")}</Badge>
            <span className="font-mono text-sm font-semibold text-foreground">
              {item.tool}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span>
              node <span className="font-mono">{item.nodeId}</span>
              {item.tenantId ? (
                <>
                  {translate("approvalsPanel.tenant")}
                  {/* The catalog value ends with the word, not a space: without
                      this separator the label and the id collide on screen. */}
                  {" "}
                  <span className="font-mono">{item.tenantId}</span>
                </>
              ) : null}
              {" · "}
              {age(item.requestedAt)}
            </span>
            {showQuorum ? (
              <Badge variant="outline">
                {translate("approvalsPanel.quorumProgress", {
                  received,
                  needed,
                })}
              </Badge>
            ) : null}
          </div>
          {decisions.length > 0 ? (
            <div className="mt-1 text-xs text-muted-foreground">
              {translate("approvalsPanel.decidedBy", {
                names: decisions.map(deciderLabel).join(", "),
              })}
            </div>
          ) : null}
        </div>
        {/* Deciding needs `approvals:write`, which starts at operator. */}
        <RequireRole
          minRole="operator"
          fallback={
            <span className="shrink-0 text-xs text-muted-foreground">
              {translate("approvalsPanel.anOperatorDecidesThisRequest")}
            </span>
          }
        >
          <div className="flex shrink-0 flex-col items-end gap-1">
            <div className="flex gap-2">
              <Button
                variant="primary"
                size="sm"
                disabled={busy || lockedOut}
                onClick={() => void act(true)}
              >
                {translate("approvalsPanel.approve")}
              </Button>
              <Button
                variant="destructive"
                size="sm"
                disabled={busy}
                onClick={() => void act(false)}
              >
                {translate("approvalsPanel.deny")}
              </Button>
            </div>
            {lockedOut ? (
              <span className="max-w-56 text-right text-xs text-muted-foreground">
                {translate("approvalsPanel.requesterCannotApprove")}
              </span>
            ) : null}
          </div>
        </RequireRole>
      </div>
      {failure !== null && (
        <p role="alert" className="mt-3 text-xs text-danger">
          {failure}
        </p>
      )}
      {Object.keys(item.args).length > 0 && (
        <pre className="mt-3 max-h-40 overflow-auto rounded bg-card/70 p-2 text-xs text-foreground">
          {JSON.stringify(item.args, null, 2)}
        </pre>
      )}
    </div>
  );
}

/**
 * Reviewer inbox for human-in-the-loop tool approvals. A consequential tool call
 * pauses until approved here; on timeout the backend auto-denies (fail-closed).
 */
export function ApprovalsPanel({
  pending,
  isLoading,
  error,
  onResolve,
}: ApprovalsPanelProps): React.JSX.Element {
  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-foreground">
          {translate("approvalsPanel.pendingApprovals")}{" "}
          <span className="font-normal text-muted-foreground">
            ({pending.length})
          </span>
        </h2>
      </div>
      {error && <LoadError message={error} />}
      {error && pending.length === 0 ? null : isLoading && pending.length === 0 ? (
        <p className="py-10 text-center text-sm text-muted-foreground">
          {translate("approvalsPanel.loading")}
        </p>
      ) : pending.length === 0 ? (
        <EmptyState
          icon={Inbox}
          title={translate("approvalsPanel.noToolCallsAreAwaiting")}
          description={translate("approvalsPanel.flaggedConsequentialToolsWillAppear")}
        />
      ) : (
        <div className="space-y-3">
          {pending.map((p) => (
            <ApprovalCard key={p.id} item={p} onResolve={onResolve} />
          ))}
        </div>
      )}
    </section>
  );
}
