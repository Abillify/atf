"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** /agents/behaviour: what the behaviour monitor learned per flow. */

import { useState } from "react";
import Link from "next/link";
import { Activity } from "lucide-react";
import { PageShell } from "../../../../components/PageShell";
import { QueryState } from "../../../../components/QueryState";
import { useBackendQuery } from "../../../../hooks/useBackendQuery";
import { useAuth } from "../../../../lib/auth/useAuth";
import { downloadAuthenticated } from "../../../../lib/authenticated-download";
import { backendUrl } from "../../../../lib/backend-url";
import { type MessageKey, translate } from "../../../../lib/i18n";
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
} from "../../../../lib/ui";
import type { BehaviourReport } from "../../../../types/agents";

const MODE_KEY: Record<Exclude<BehaviourReport["mode"], "off">, MessageKey> = {
  observe: "behaviour.modeObserve",
  approve: "behaviour.modeApprove",
};

export default function BehaviourPage() {
  const { token } = useAuth();
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const query = useBackendQuery<BehaviourReport>("/monitoring/behaviour", { refetchMs: 15_000 });

  const download = async (): Promise<void> => {
    setDownloadError(null);
    try {
      await downloadAuthenticated({
        url: backendUrl("/monitoring/behaviour?baseline=true"),
        token,
        fallbackFilename: "behaviour-baseline.json",
        accept: "application/json",
      });
    } catch (e) {
      setDownloadError(e instanceof Error ? e.message : String(e));
    }
  };

  const on = query.data !== undefined && query.data.mode !== "off";
  return (
    <PageShell
      page="/agents/behaviour"
      actions={
        on ? (
          <Button size="sm" variant="outline" onClick={() => void download()}>
            {translate("behaviour.download")}
          </Button>
        ) : undefined
      }
    >
      {downloadError !== null && (
        <p role="alert" className="text-sm text-danger">
          {translate("behaviour.downloadFailed", { message: downloadError })}
        </p>
      )}
      <QueryState query={query}>
        {({ mode, flows }) => {
          if (mode === "off") {
            return (
              <EmptyState
                icon={Activity}
                title={translate("behaviour.off")}
                description={translate("behaviour.offHint")}
              />
            );
          }
          const rows = Object.entries(flows).sort(
            ([a, x], [b, y]) => y.anomalies - x.anomalies || a.localeCompare(b),
          );
          return (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">{translate(MODE_KEY[mode])}</p>
              {rows.length === 0 ? (
                <EmptyState title={translate("behaviour.empty")} description={translate("behaviour.emptyHint")} />
              ) : (
                <div className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
                  <Table>
                    <TableHead>
                      <TableRow>
                        <TableHeaderCell>{translate("behaviour.flow")}</TableHeaderCell>
                        <TableHeaderCell>{translate("behaviour.state")}</TableHeaderCell>
                        <TableHeaderCell>{translate("behaviour.progress")}</TableHeaderCell>
                        <TableHeaderCell>{translate("behaviour.anomalies")}</TableHeaderCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {rows.map(([id, flow]) => (
                        <TableRow key={id}>
                          <TableCell>
                            <Link
                              href={`/studio?flow=${encodeURIComponent(id)}`}
                              className="font-medium text-accent hover:underline"
                            >
                              {id}
                            </Link>
                          </TableCell>
                          <TableCell>
                            <Badge variant={flow.state === "watching" ? "success" : "secondary"}>
                              {translate(flow.state === "watching" ? "behaviour.watching" : "behaviour.learning")}
                            </Badge>
                          </TableCell>
                          <TableCell className="tabular-nums">
                            {translate("behaviour.runsOf", { runs: flow.runs, needed: flow.runsNeeded })}
                          </TableCell>
                          <TableCell>
                            <Badge variant={flow.anomalies > 0 ? "warning" : "secondary"}>{flow.anomalies}</Badge>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          );
        }}
      </QueryState>
    </PageShell>
  );
}
