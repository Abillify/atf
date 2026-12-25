"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * /failures: why recent runs failed (ADR 0079). The class of a run comes from
 * its trace by fixed rules; the optional model hint only comments on runs the
 * rules cannot classify and never changes the counts.
 */

import { useState } from "react";
import Link from "next/link";
import { CircleCheck } from "lucide-react";
import { PageShell } from "../../../components/PageShell";
import { QueryState } from "../../../components/QueryState";
import { StatTile } from "../../../components/StatTile";
import { useBackendQuery } from "../../../hooks/useBackendQuery";
import { formatDateTime, formatNumber, type MessageKey, translate } from "../../../lib/i18n";
import { Badge, Button, EmptyState } from "../../../lib/ui";

interface ClassCount {
  class: string;
  count: number;
  share: number;
  exampleExecutionIds: string[];
}

interface FailureReport {
  window: { traces_scanned: number; candidates: number; returned: number };
  executions: Array<{
    execution_id: string;
    flow_id: string;
    started_at: string;
    attribution: {
      class: string;
      evidence: Array<{ nodeId?: string; signal: string; detail: string }>;
    };
    refined_hint?: { summary: string; root_cause?: string };
  }>;
  summary: Array<{ flowId: string; executions: number; classes: ClassCount[] }>;
}

const CLASS_KEY: Record<string, MessageKey> = {
  policy_block: "failures.class.policyBlock",
  budget_exhausted: "failures.class.budgetExhausted",
  tool_loop: "failures.class.toolLoop",
  tool_error: "failures.class.toolError",
  context_truncation: "failures.class.contextTruncation",
  model_failure: "failures.class.modelFailure",
  hallucination: "failures.class.hallucination",
  retrieval_miss: "failures.class.retrievalMiss",
  intent_mismatch: "failures.class.intentMismatch",
  unknown: "failures.class.unknown",
};

function className(id: string): string {
  const key = CLASS_KEY[id];
  return key === undefined ? id : translate(key);
}

export default function FailuresPage() {
  const [flow, setFlow] = useState<string | null>(null);
  const [refine, setRefine] = useState(false);
  const query = useBackendQuery<FailureReport>(
    `/monitoring/failure-attribution?limit=200${refine ? "&refine=true" : ""}`,
    // Each refined request asks a model; do that once per click, not on a timer.
    refine ? {} : { refetchMs: 30_000 },
  );

  const unknown =
    query.data?.executions.filter((e) => e.attribution.class === "unknown").length ?? 0;

  return (
    <PageShell
      page="/failures"
      actions={
        refine || unknown > 0 ? (
          <Button size="sm" variant="outline" onClick={() => setRefine((r) => !r)}>
            {translate(refine ? "failures.refineOff" : "failures.refine")}
          </Button>
        ) : undefined
      }
    >
      <QueryState query={query}>
        {({ window, executions, summary }) => {
          if (executions.length === 0) {
            return (
              <EmptyState
                icon={CircleCheck}
                title={translate("failures.empty")}
                description={translate("failures.emptyHint", { count: window.traces_scanned })}
              />
            );
          }
          const shown = executions.filter((e) => flow === null || e.flow_id === flow);
          return (
            <div className="space-y-6">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                <StatTile
                  label={translate("failures.affected")}
                  value={formatNumber(window.candidates)}
                  hint={translate("failures.scanned", { count: window.traces_scanned })}
                />
                <StatTile label={translate("failures.flows")} value={formatNumber(summary.length)} />
                <StatTile
                  label={translate("failures.unknown")}
                  value={formatNumber(unknown)}
                  hint={translate("failures.unknownHint")}
                />
              </div>

              <section className="space-y-3">
                <h2 className="text-sm font-semibold text-foreground">{translate("failures.byFlow")}</h2>
                <ul className="grid gap-3 lg:grid-cols-2">
                  {summary.map((s) => (
                    <li key={s.flowId} className="space-y-3 rounded-lg border border-border bg-card p-4 shadow-sm">
                      <div className="flex items-center justify-between gap-3">
                        <h3 className="min-w-0 break-words text-sm font-semibold text-foreground">{s.flowId}</h3>
                        <Button
                          size="sm"
                          variant={flow === s.flowId ? "primary" : "ghost"}
                          aria-pressed={flow === s.flowId}
                          onClick={() => setFlow(flow === s.flowId ? null : s.flowId)}
                        >
                          {translate("failures.runs", { count: s.executions })}
                        </Button>
                      </div>
                      <ul className="space-y-2">
                        {s.classes.map((c) => (
                          <li key={c.class} className="text-xs">
                            <div className="flex justify-between gap-3">
                              <span className="text-foreground">{className(c.class)}</span>
                              <span className="tabular-nums text-muted-foreground">
                                {c.count} · {formatNumber(c.share, { style: "percent", maximumFractionDigits: 0 })}
                              </span>
                            </div>
                            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                              <div className="h-full rounded-full bg-accent" style={{ width: `${c.share * 100}%` }} />
                            </div>
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
              </section>

              <section className="space-y-3">
                <h2 className="text-sm font-semibold text-foreground">{translate("failures.executions")}</h2>
                <ul className="divide-y divide-border rounded-lg border border-border bg-card shadow-sm">
                  {shown.map((e) => (
                    <li key={e.execution_id} className="space-y-1.5 p-4">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <Badge variant={e.attribution.class === "unknown" ? "secondary" : "warning"}>
                          {className(e.attribution.class)}
                        </Badge>
                        <span className="font-medium text-foreground">{e.flow_id}</span>
                        <span>{formatDateTime(e.started_at)}</span>
                        <Link
                          href={`/traces?execution=${encodeURIComponent(e.execution_id)}`}
                          className="ml-auto font-medium text-accent hover:underline"
                        >
                          {translate("failures.openTrace")}
                        </Link>
                      </div>
                      {e.attribution.evidence.map((v, i) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: evidence has no id and never reorders within a report
                        <p key={i} className="break-words text-xs text-muted-foreground">
                          <span className="font-mono text-foreground">
                            {v.nodeId !== undefined ? `${v.nodeId}: ` : ""}
                            {v.signal}
                          </span>{" "}
                          {v.detail}
                        </p>
                      ))}
                      {e.refined_hint !== undefined && (
                        <p className="rounded-md bg-muted p-3 text-xs text-foreground">
                          <span className="font-semibold">{translate("failures.hint")}</span>{" "}
                          {e.refined_hint.summary} {e.refined_hint.root_cause}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            </div>
          );
        }}
      </QueryState>
    </PageShell>
  );
}
