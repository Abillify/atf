"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { ArrowDown, ArrowUp } from "lucide-react";
import type React from "react";
import { useState } from "react";
import { CHECK_STATUS_KEY, CHECK_VARIANT } from "../../lib/agent-text";
import { formatCurrency, formatNumber, type MessageKey, translate } from "../../lib/i18n";
import {
  Badge,
  EmptyState,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
} from "../../lib/ui";
import type { AgentInventory, AgentView } from "../../types/agents";
import { formatDuration } from "./agentFormat";

/** Per run or per call, so that a busy agent compares fairly with a quiet one. */
const ratio = (part: number, whole: number): number | undefined =>
  whole === 0 ? undefined : part / whole;
const percent = (n: number): string =>
  formatNumber(n, { style: "percent", maximumFractionDigits: 1 });

interface Column {
  id: string;
  labelKey: MessageKey;
  value: (a: AgentView) => number | undefined;
  format: (n: number) => string;
}

const COLUMNS: Column[] = [
  { id: "runs", labelKey: "agents.runs", value: (a) => a.observed.runs, format: formatNumber },
  {
    id: "errors",
    labelKey: "agents.compare.errorRate",
    value: (a) => ratio(a.observed.errors, a.observed.runs),
    format: percent,
  },
  {
    id: "eval",
    labelKey: "agents.compare.evalPassRate",
    value: (a) =>
      a.evaluation && ratio(a.evaluation.passed, a.evaluation.passed + a.evaluation.failed),
    format: percent,
  },
  { id: "p95", labelKey: "agents.p95", value: (a) => a.observed.p95LatencyMs, format: formatDuration },
  {
    id: "toolErrors",
    labelKey: "agents.compare.toolErrorRate",
    value: (a) => ratio(a.observed.toolErrors, a.observed.toolCalls),
    format: percent,
  },
  {
    id: "tokens",
    labelKey: "agents.compare.tokensPerRun",
    value: (a) => ratio(a.observed.tokens, a.observed.runs),
    format: (n) => formatNumber(Math.round(n)),
  },
  {
    id: "cost",
    labelKey: "agents.compare.costPerRun",
    value: (a) => ratio(a.observed.cost, a.observed.runs),
    format: (n) => formatCurrency(n),
  },
];

/** All agents side by side, to find the slow, expensive or unreliable one. */
export function AgentComparison({ data }: { data: AgentInventory }): React.JSX.Element {
  const [sort, setSort] = useState<{ id: string; descending: boolean }>({
    id: "errors",
    descending: true,
  });
  if (data.agents.length === 0) {
    return <EmptyState title={translate("agents.empty")} description={translate("agents.emptyHint")} />;
  }
  const by = COLUMNS.find((c) => c.id === sort.id);
  const rows = [...data.agents].sort((a, b) => {
    const x = by?.value(a);
    const y = by?.value(b);
    // Agents without a number stay at the end in both directions.
    if (x === undefined || y === undefined) return Number(x === undefined) - Number(y === undefined);
    return sort.descending ? y - x : x - y;
  });
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        {translate("agents.compare.hint", { count: data.window.executions })}
      </p>
      <div className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
        <Table>
          <TableHead>
            <TableRow>
              <TableHeaderCell>{translate("agents.compare.agent")}</TableHeaderCell>
              <TableHeaderCell>{translate("agents.compare.verdict")}</TableHeaderCell>
              {COLUMNS.map((c) => {
                const active = c.id === sort.id;
                const Arrow = sort.descending ? ArrowDown : ArrowUp;
                return (
                  <TableHeaderCell
                    key={c.id}
                    className="text-right"
                    aria-sort={active ? (sort.descending ? "descending" : "ascending") : "none"}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setSort({ id: c.id, descending: active ? !sort.descending : true })
                      }
                      className="inline-flex items-center gap-1 rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {translate(c.labelKey)}
                      {active && <Arrow className="h-3 w-3" aria-hidden="true" />}
                    </button>
                  </TableHeaderCell>
                );
              })}
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.map((a) => (
              <TableRow key={`${a.flowId}/${a.nodeId}`}>
                <TableCell>
                  <p className="font-medium text-foreground">{a.label}</p>
                  <p className="text-xs text-muted-foreground">
                    {a.flowName}
                    {a.model !== undefined && ` · ${a.model}`}
                  </p>
                </TableCell>
                <TableCell className="whitespace-nowrap">
                  <Badge variant={CHECK_VARIANT[a.verdict]}>{translate(CHECK_STATUS_KEY[a.verdict])}</Badge>
                </TableCell>
                {COLUMNS.map((c) => {
                  const value = c.value(a);
                  return (
                    <TableCell key={c.id} className="whitespace-nowrap text-right tabular-nums">
                      {value === undefined ? "–" : c.format(value)}
                    </TableCell>
                  );
                })}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
