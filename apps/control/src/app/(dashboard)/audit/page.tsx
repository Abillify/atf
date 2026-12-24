"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** /audit: the operator audit log with filters, chain verification and export. */

import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { FileClock } from "lucide-react";
import { PageShell } from "../../../components/PageShell";
import { QueryState } from "../../../components/QueryState";
import { useBackendQuery } from "../../../hooks/useBackendQuery";
import { RequireRole } from "../../../lib/auth/RequireRole";
import { useAuth } from "../../../lib/auth/useAuth";
import { downloadAuthenticated } from "../../../lib/authenticated-download";
import { backendUrl } from "../../../lib/backend-url";
import { json } from "../../../lib/control-api";
import { formatDateTime, formatNumber, translate } from "../../../lib/i18n";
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
  type BadgeVariant,
} from "../../../lib/ui";

interface AuditRecord {
  id: number;
  at: string;
  actor: string;
  role?: string;
  action: string;
  target?: string;
  outcome?: "success" | "denied" | "error";
  details?: Record<string, unknown>;
}

interface ChainResult {
  valid: boolean;
  checked: number;
  brokenAt?: { id: number; reason: string };
}

const PAGE = 100;
const OUTCOME_VARIANT: Record<string, BadgeVariant> = {
  success: "success",
  denied: "warning",
  error: "destructive",
};
const FIELD =
  "h-9 w-full rounded-md border border-border bg-card px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-56";

export default function AuditPage() {
  return (
    <PageShell page="/audit">
      <RequireRole minRole="admin" fallback={<EmptyState title={translate("audit.needsAdmin")} />}>
        <AuditLog />
      </RequireRole>
    </PageShell>
  );
}

function AuditLog(): React.JSX.Element {
  const { token } = useAuth();
  const [draft, setDraft] = useState({ actor: "", action: "" });
  const [filter, setFilter] = useState(draft);
  const [limit, setLimit] = useState(PAGE);

  const params = new URLSearchParams();
  if (filter.actor !== "") params.set("actor", filter.actor);
  if (filter.action !== "") params.set("action", filter.action);
  const withFilter = (extra: Record<string, string>): string =>
    new URLSearchParams([...params, ...Object.entries(extra)]).toString();

  const query = useBackendQuery<{ entries: AuditRecord[] }>(
    `/monitoring/audit?${withFilter({ limit: String(limit) })}`,
  );
  const verify = useMutation<ChainResult, Error>({
    mutationFn: () => json<ChainResult>("/monitoring/audit/verify", { target: "backend", token }),
  });
  const download = useMutation<void, Error, "jsonl" | "cef">({
    mutationFn: (format) =>
      downloadAuthenticated({
        url: backendUrl(`/monitoring/audit/export?${withFilter({ format })}`),
        token,
        fallbackFilename: format === "cef" ? "audit-export.txt" : "audit-export.jsonl",
      }),
  });
  const failure = verify.error ?? download.error;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <form
          className="flex w-full flex-wrap items-end gap-3 sm:w-auto"
          onSubmit={(e) => {
            e.preventDefault();
            setLimit(PAGE);
            setFilter({ actor: draft.actor.trim(), action: draft.action.trim() });
          }}
        >
          <label className="block w-full space-y-1 text-xs font-medium text-muted-foreground sm:w-auto">
            <span className="block">{translate("audit.actor")}</span>
            <input
              className={FIELD}
              value={draft.actor}
              onChange={(e) => setDraft({ ...draft, actor: e.target.value })}
            />
          </label>
          <label className="block w-full space-y-1 text-xs font-medium text-muted-foreground sm:w-auto">
            <span className="block">{translate("audit.actionPrefix")}</span>
            <input
              className={FIELD}
              placeholder="flows."
              value={draft.action}
              onChange={(e) => setDraft({ ...draft, action: e.target.value })}
            />
          </label>
          <Button type="submit" variant="secondary">
            {translate("audit.apply")}
          </Button>
        </form>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" loading={verify.isPending} onClick={() => verify.mutate()}>
            {translate("audit.verify")}
          </Button>
          {(["jsonl", "cef"] as const).map((format) => (
            <Button
              key={format}
              variant="outline"
              disabled={download.isPending}
              onClick={() => download.mutate(format)}
            >
              {translate("audit.export", { format: format.toUpperCase() })}
            </Button>
          ))}
        </div>
      </div>

      {failure && (
        <p role="alert" className="text-sm text-danger">
          {translate("audit.failed", { message: failure.message })}
        </p>
      )}
      {verify.data && (
        <p
          role={verify.data.valid ? "status" : "alert"}
          className={`rounded-lg border p-3 text-sm ${
            verify.data.valid
              ? "border-success-border bg-success-soft text-success"
              : "border-danger-border bg-danger-soft text-danger"
          }`}
        >
          {verify.data.valid
            ? translate("audit.chainValid", { count: formatNumber(verify.data.checked) })
            : translate("audit.chainBroken", {
                id: verify.data.brokenAt?.id ?? "?",
                reason: verify.data.brokenAt?.reason ?? "?",
              })}
        </p>
      )}

      <QueryState query={query}>
        {({ entries }) =>
          entries.length === 0 ? (
            <EmptyState icon={FileClock} title={translate("audit.empty")} />
          ) : (
            <>
              <div className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
                <Table>
                  <TableHead>
                    <TableRow>
                      <TableHeaderCell>{translate("audit.time")}</TableHeaderCell>
                      <TableHeaderCell>{translate("audit.actor")}</TableHeaderCell>
                      <TableHeaderCell>{translate("audit.action")}</TableHeaderCell>
                      <TableHeaderCell>{translate("audit.target")}</TableHeaderCell>
                      <TableHeaderCell>{translate("audit.outcome")}</TableHeaderCell>
                      <TableHeaderCell>{translate("audit.details")}</TableHeaderCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {entries.map((e) => (
                      <TableRow key={e.id}>
                        <TableCell className="whitespace-nowrap">{formatDateTime(e.at)}</TableCell>
                        <TableCell>
                          {e.actor}
                          {e.role !== undefined && (
                            <span className="block text-[11px] text-muted-foreground">{e.role}</span>
                          )}
                        </TableCell>
                        <TableCell className="font-mono text-xs">{e.action}</TableCell>
                        <TableCell className="break-all font-mono text-xs">{e.target ?? "–"}</TableCell>
                        <TableCell>
                          {e.outcome === undefined ? (
                            "–"
                          ) : (
                            <Badge variant={OUTCOME_VARIANT[e.outcome] ?? "secondary"}>{e.outcome}</Badge>
                          )}
                        </TableCell>
                        <TableCell>
                          {e.details === undefined || Object.keys(e.details).length === 0 ? (
                            "–"
                          ) : (
                            <details>
                              <summary className="cursor-pointer text-xs text-accent">
                                {translate("audit.show")}
                              </summary>
                              <pre className="mt-1 max-w-md whitespace-pre-wrap break-all font-mono text-[11px] text-muted-foreground">
                                {JSON.stringify(e.details, null, 2)}
                              </pre>
                            </details>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              {entries.length >= limit && limit < 1000 && (
                <Button variant="outline" onClick={() => setLimit((l) => l + PAGE)}>
                  {translate("audit.more")}
                </Button>
              )}
            </>
          )
        }
      </QueryState>
    </div>
  );
}
