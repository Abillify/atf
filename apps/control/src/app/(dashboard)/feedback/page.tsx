"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** /feedback: how end users rated answers, per flow and in their own words. */

import { useState } from "react";
import Link from "next/link";
import { MessageSquare } from "lucide-react";
import { PageShell } from "../../../components/PageShell";
import { QueryState } from "../../../components/QueryState";
import { isNotServed, useBackendQuery } from "../../../hooks/useBackendQuery";
import { RequireRole } from "../../../lib/auth/RequireRole";
import { formatDateTime, formatNumber, type MessageKey, translate } from "../../../lib/i18n";
import {
  Badge,
  Button,
  EmptyState,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
} from "../../../lib/ui";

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
          </div>
        )
      }
    </QueryState>
  );
}
