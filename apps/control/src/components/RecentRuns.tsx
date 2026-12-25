"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { History } from "lucide-react";
import Link from "next/link";
import type React from "react";
import { useBackendQuery } from "../hooks/useBackendQuery";
import { formatDateTime, translate } from "../lib/i18n";
import { Badge, EmptyState } from "../lib/ui";
import type { PersistedExecution } from "../types/history";
import { QueryState } from "./QueryState";

/** The latest runs to pick from, so that nobody has to look up an execution id. */
export function RecentRuns({ onPick }: { onPick: (executionId: string) => void }): React.JSX.Element {
  const query = useBackendQuery<{ executions?: PersistedExecution[] }>("/monitoring/history?limit=15");
  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-foreground">{translate("recentRuns.title")}</h2>
        <Link href="/history" className="text-sm font-medium text-accent hover:underline">
          {translate("recentRuns.all")}
        </Link>
      </div>
      <QueryState query={query}>
        {({ executions = [] }) =>
          executions.length === 0 ? (
            <EmptyState
              icon={History}
              title={translate("recentRuns.empty")}
              description={translate("recentRuns.emptyHint")}
            />
          ) : (
            <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card shadow-sm">
              {executions.map((e) => (
                <li key={e.execution_id}>
                  <button
                    type="button"
                    onClick={() => onPick(e.execution_id)}
                    className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-left text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <Badge
                      variant={
                        e.status === "error" ? "destructive" : e.status === "running" ? "secondary" : "success"
                      }
                    >
                      {translate(
                        e.status === "error"
                          ? "recentRuns.failed"
                          : e.status === "running"
                            ? "recentRuns.running"
                            : "recentRuns.done",
                      )}
                    </Badge>
                    <span className="font-medium text-foreground">{e.flow_id ?? "–"}</span>
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">{e.user_prompt}</span>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {formatDateTime(e.started_at)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )
        }
      </QueryState>
    </section>
  );
}
