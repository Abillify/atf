"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import { useFlowEvalRuns } from "../../hooks/useEval";
import { compareRuns } from "../../lib/eval-checks";
import { formatDateTime, formatNumber, translate } from "../../lib/i18n";
import type { EvalCase } from "../../types/eval";
import { QueryState } from "../QueryState";

const percent = (n: number): string => formatNumber(n, { style: "percent", maximumFractionDigits: 0 });

/**
 * How the last evaluations of a flow went and which cases changed since the one
 * before: a rate alone hides that one case was fixed while another one broke.
 */
export function EvalTrend({ flowId, cases }: { flowId: string; cases: EvalCase[] }): React.JSX.Element {
  const query = useFlowEvalRuns(flowId);
  return (
    <QueryState query={query}>
      {(runs) => {
        const [latest, previous] = runs;
        if (latest === undefined) {
          return <p className="text-sm text-muted-foreground">{translate("evalTrend.none")}</p>;
        }
        const change = previous === undefined ? undefined : compareRuns(latest, previous);
        const name = (id: string): string => cases.find((c) => c.id === id)?.prompt ?? id;
        return (
          <div className="space-y-3">
            <ol className="flex h-28 items-end gap-2" aria-label={translate("evalTrend.label")}>
              {[...runs].reverse().map((r) => (
                <li
                  key={r.id}
                  className="flex h-full min-w-0 max-w-14 flex-1 flex-col justify-end gap-1 text-center"
                  title={`${formatDateTime(r.recordedAt)}: ${r.report.passed}/${r.report.total}`}
                >
                  <span className="text-xs tabular-nums text-muted-foreground">{percent(r.report.passRate)}</span>
                  <span
                    aria-hidden="true"
                    className={`rounded-t ${r.report.failed > 0 ? "bg-danger-solid" : "bg-success-solid"}`}
                    style={{ height: `${Math.max(3, r.report.passRate * 75)}%` }}
                  />
                  <span className="sr-only">
                    {translate("agentEval.passed", { passed: r.report.passed, total: r.report.total })},{" "}
                    {formatDateTime(r.recordedAt)}
                  </span>
                </li>
              ))}
            </ol>
            {change !== undefined && (
              <div className="space-y-2 text-sm">
                {change.broken.length > 0 && (
                  <Change title={translate("evalTrend.broken", { count: change.broken.length })} tone="text-danger">
                    {change.broken.map(name)}
                  </Change>
                )}
                {change.fixed.length > 0 && (
                  <Change title={translate("evalTrend.fixed", { count: change.fixed.length })} tone="text-success">
                    {change.fixed.map(name)}
                  </Change>
                )}
                {change.broken.length + change.fixed.length === 0 && (
                  <p className="text-muted-foreground">{translate("evalTrend.unchanged")}</p>
                )}
              </div>
            )}
          </div>
        );
      }}
    </QueryState>
  );
}

function Change({ title, tone, children }: { title: string; tone: string; children: string[] }): React.JSX.Element {
  return (
    <div>
      <p className={`font-medium ${tone}`}>{title}</p>
      <ul className="list-disc pl-5 text-foreground">
        {children.map((text, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: prompts may repeat; the list is rendered from one immutable response
          <li key={i} className="break-words">
            {text}
          </li>
        ))}
      </ul>
    </div>
  );
}
