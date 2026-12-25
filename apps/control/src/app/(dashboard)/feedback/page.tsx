"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** /feedback: how end users rated answers, per flow and in their own words. */

import { useState } from "react";
import Link from "next/link";
import { MessageSquare } from "lucide-react";
import { PageShell } from "../../../components/PageShell";
import { EvalCaseForm } from "../../../components/eval/EvalCaseForm";
import { QueryState } from "../../../components/QueryState";
import { isNotServed, useBackendQuery } from "../../../hooks/useBackendQuery";
import { RequireRole } from "../../../lib/auth/RequireRole";
import { describeRun } from "../../../lib/run-attach";
import { formatDateTime, formatNumber, type MessageKey, translate } from "../../../lib/i18n";
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
} from "../../../lib/ui";
import type { NodeExecutionEvent } from "../../../types/monitoring";

interface Summary {
  flowId: string;
  up: number;
  down: number;
  reasons: Record<string, number>;
  lastAt?: string;
}

interface Rating {
  tenantId: string;
  executionId: string;
  flowId: string;
  userId: string;
  rating: "up" | "down";
  reasons: string[];
  comment?: string;
  updatedAt: string;
}

const REASON_KEY: Record<string, MessageKey> = {
  wrong_data: "feedback.reason.wrongData",
  incomplete: "feedback.reason.incomplete",
  wrong_action: "feedback.reason.wrongAction",
  not_understood: "feedback.reason.notUnderstood",
  too_long: "feedback.reason.tooLong",
  wrong_language: "feedback.reason.wrongLanguage",
  slow: "feedback.reason.slow",
  other: "feedback.reason.other",
};

function reasonText(reason: string): string {
  const key = REASON_KEY[reason];
  return key === undefined ? reason : translate(key);
}

export default function FeedbackPage() {
  return (
    <PageShell page="/feedback">
      <RequireRole minRole="admin" fallback={<EmptyState title={translate("feedback.needsAdmin")} />}>
        <Feedback />
      </RequireRole>
    </PageShell>
  );
}

function Feedback(): React.JSX.Element {
  const [flow, setFlow] = useState<string | null>(null);
  const [toCase, setToCase] = useState<Rating | null>(null);
  const [onlyDown, setOnlyDown] = useState(true);
  const summary = useBackendQuery<{ flows: Summary[] }>("/optimizer/feedback/summary", {
    refetchMs: 30_000,
  });
  const params = new URLSearchParams({ limit: "100" });
  if (flow !== null) params.set("flowId", flow);
  if (onlyDown) params.set("rating", "down");
  const list = useBackendQuery<{ feedback: Rating[] }>(`/optimizer/feedback?${params}`, {
    enabled: summary.data !== undefined,
  });

  if (isNotServed(summary.error)) {
    return (
      <EmptyState
        icon={MessageSquare}
        title={translate("feedback.off")}
        description={translate("feedback.offHint")}
      />
    );
  }
  return (
    <QueryState query={summary}>
      {({ flows }) =>
        flows.length === 0 ? (
          <EmptyState
            icon={MessageSquare}
            title={translate("feedback.empty")}
            description={translate("feedback.emptyHint")}
          />
        ) : (
          <div className="space-y-6">
            <div className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
              <Table>
                <TableHead>
                  <TableRow>
                    <TableHeaderCell>{translate("feedback.flow")}</TableHeaderCell>
                    <TableHeaderCell>{translate("feedback.positive")}</TableHeaderCell>
                    <TableHeaderCell>{translate("feedback.negative")}</TableHeaderCell>
                    <TableHeaderCell>{translate("feedback.reasons")}</TableHeaderCell>
                    <TableHeaderCell>{translate("feedback.last")}</TableHeaderCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {[...flows]
                    .sort((a, b) => b.down - a.down)
                    .map((s) => (
                      <TableRow key={s.flowId} className={flow === s.flowId ? "bg-accent/10" : ""}>
                        <TableCell>
                          <button
                            type="button"
                            aria-pressed={flow === s.flowId}
                            onClick={() => setFlow(flow === s.flowId ? null : s.flowId)}
                            className="rounded text-left font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {s.flowId}
                          </button>
                        </TableCell>
                        <TableCell className="tabular-nums">{formatNumber(s.up)}</TableCell>
                        <TableCell className="tabular-nums">{formatNumber(s.down)}</TableCell>
                        <TableCell>
                          <span className="flex flex-wrap gap-1.5">
                            {Object.entries(s.reasons)
                              .sort(([, a], [, b]) => b - a)
                              .map(([reason, count]) => (
                                <Badge key={reason} variant="secondary">
                                  {reasonText(reason)}: {count}
                                </Badge>
                              ))}
                          </span>
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          {s.lastAt === undefined ? "–" : formatDateTime(s.lastAt)}
                        </TableCell>
                      </TableRow>
                    ))}
                </TableBody>
              </Table>
            </div>

            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="text-sm font-semibold text-foreground">
                  {flow === null ? translate("feedback.ratings") : translate("feedback.ratingsOf", { flow })}
                </h2>
                <Button
                  size="sm"
                  variant={onlyDown ? "primary" : "outline"}
                  aria-pressed={onlyDown}
                  onClick={() => setOnlyDown((o) => !o)}
                >
                  {translate("feedback.onlyNegative")}
                </Button>
              </div>
              <QueryState query={list}>
                {({ feedback }) =>
                  feedback.length === 0 ? (
                    <EmptyState title={translate("feedback.noMatch")} />
                  ) : (
                    <ul className="divide-y divide-border rounded-lg border border-border bg-card shadow-sm">
                      {feedback.map((r) => (
                        <li key={`${r.tenantId}/${r.executionId}/${r.userId}`} className="space-y-2 p-4 text-sm">
                          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                            <Badge variant={r.rating === "down" ? "destructive" : "success"}>
                              {translate(r.rating === "down" ? "feedback.negative" : "feedback.positive")}
                            </Badge>
                            <span className="font-medium text-foreground">{r.flowId}</span>
                            <span>{formatDateTime(r.updatedAt)}</span>
                            {r.reasons.map((reason) => (
                              <Badge key={reason} variant="secondary">
                                {reasonText(reason)}
                              </Badge>
                            ))}
                            <Link
                              href={`/traces?execution=${encodeURIComponent(r.executionId)}`}
                              className="ml-auto font-medium text-accent hover:underline"
                            >
                              {translate("failures.openTrace")}
                            </Link>
                            <Button size="sm" variant="outline" onClick={() => setToCase(r)}>
                              {translate("feedback.toCase")}
                            </Button>
                          </div>
                          {r.comment !== undefined && (
                            <p className="whitespace-pre-wrap break-words text-foreground">{r.comment}</p>
                          )}
                        </li>
                      ))}
                    </ul>
                  )
                }
              </QueryState>
            </section>
            {toCase !== null && <CaseFromRating rating={toCase} onClose={() => setToCase(null)} />}
          </div>
        )
      }
    </QueryState>
  );
}

/** A rated answer becomes a test case, so that the same mistake is noticed next time. */
function CaseFromRating({ rating, onClose }: { rating: Rating; onClose: () => void }): React.JSX.Element {
  const run = useBackendQuery<{ events: NodeExecutionEvent[] }>(
    `/monitoring/history/${encodeURIComponent(rating.executionId)}`,
  );
  const recorded = run.data === undefined ? undefined : describeRun(run.data.events);
  return (
    <Dialog
      open
      onClose={onClose}
      title={translate("feedback.toCase")}
      description={translate("feedback.toCaseHint")}
      className="max-w-2xl"
    >
      <div className="space-y-4">
        {rating.comment !== undefined && (
          <blockquote className="border-l-2 border-border pl-3 text-sm text-foreground">{rating.comment}</blockquote>
        )}
        {recorded?.answer !== undefined && (
          <details className="rounded-md border border-border p-3 text-sm">
            <summary className="cursor-pointer font-medium text-foreground">
              {translate("feedback.recordedAnswer")}
            </summary>
            <p className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-muted-foreground">
              {recorded.answer}
            </p>
          </details>
        )}
        {run.isPending ? (
          <p role="status" className="text-sm text-muted-foreground">
            {translate("queryState.loading")}
          </p>
        ) : (
          <>
            {recorded?.prompt === undefined && (
              <p className="text-sm text-warning">{translate("feedback.noRecordedPrompt")}</p>
            )}
            <EvalCaseForm
              flowId={rating.flowId}
              tenantId={rating.tenantId}
              initialPrompt={recorded?.prompt ?? ""}
              onSaved={onClose}
            />
          </>
        )}
      </div>
    </Dialog>
  );
}
