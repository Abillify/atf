"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import { useBackendQuery } from "../hooks/useBackendQuery";
import { formatNumber, translate } from "../lib/i18n";
import {
  EmptyState,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
} from "../lib/ui";
import { QueryState } from "./QueryState";

interface Experiments {
  enabled: boolean;
  experiments: Array<{
    flow: string;
    variants: Array<{
      label: string;
      version: number;
      samples: number;
      errorRate: number;
      meanLatencyMs?: number;
      meanScore?: number;
    }>;
  }>;
}

/** Live A/B experiments: how the versions of a flow do against each other. */
export function ExperimentsPanel(): React.JSX.Element {
  const query = useBackendQuery<Experiments>("/flows/experiments", { refetchMs: 15_000 });
  return (
    <section className="space-y-4">
      <h2 className="text-sm font-semibold text-foreground">{translate("experiments.title")}</h2>
      <QueryState query={query}>
        {({ experiments }) =>
          experiments.length === 0 ? (
            <EmptyState title={translate("experiments.empty")} description={translate("experiments.emptyHint")} />
          ) : (
            <div className="space-y-4">
              {experiments.map((e) => (
                <div key={e.flow} className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
                  <h3 className="border-b border-border px-4 py-3 text-sm font-semibold text-foreground">{e.flow}</h3>
                  <Table>
                    <TableHead>
                      <TableRow>
                        <TableHeaderCell>{translate("experiments.variant")}</TableHeaderCell>
                        <TableHeaderCell>{translate("experiments.version")}</TableHeaderCell>
                        <TableHeaderCell>{translate("experiments.samples")}</TableHeaderCell>
                        <TableHeaderCell>{translate("experiments.errorRate")}</TableHeaderCell>
                        <TableHeaderCell>{translate("experiments.latency")}</TableHeaderCell>
                        <TableHeaderCell>{translate("experiments.score")}</TableHeaderCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {e.variants.map((v) => (
                        <TableRow key={v.label} className="tabular-nums">
                          <TableCell>{v.label}</TableCell>
                          <TableCell>{v.version}</TableCell>
                          <TableCell>{formatNumber(v.samples)}</TableCell>
                          <TableCell>
                            {formatNumber(v.errorRate, { style: "percent", maximumFractionDigits: 1 })}
                          </TableCell>
                          <TableCell>
                            {v.meanLatencyMs === undefined ? "–" : `${formatNumber(Math.round(v.meanLatencyMs))} ms`}
                          </TableCell>
                          <TableCell>
                            {v.meanScore === undefined
                              ? "–"
                              : formatNumber(v.meanScore, { maximumFractionDigits: 2 })}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ))}
            </div>
          )
        }
      </QueryState>
    </section>
  );
}
