"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Terminal } from "lucide-react";
import { useBackendQuery } from "../../hooks/useBackendQuery";
import { useAuth } from "../../lib/auth/useAuth";
import { useCanWrite } from "../../lib/auth/useCanWrite";
import { json } from "../../lib/control-api";
import { formatDateTime, type MessageKey, translate } from "../../lib/i18n";
import {
  Badge,
  Button,
  EmptyState,
  Panel,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  useConfirm,
  useToast,
  type BadgeVariant,
} from "../../lib/ui";
import type { AgentProfile, AgentSession, AgentSessionDetail, AgentSessionList } from "../../types/agents";
import { QueryState } from "../QueryState";

export const SESSIONS_PATH = "/admin/agent-sessions";
const POLL_MS = 5_000;

const STATE: Record<AgentSession["state"], [MessageKey, BadgeVariant]> = {
  active: ["agentSessions.active", "success"],
  closed: ["agentSessions.closed", "secondary"],
  failed: ["agentSessions.failed", "destructive"],
};
const OUTCOME: Record<AgentSessionDetail["action_log"][number]["outcome"], [MessageKey, BadgeVariant]> = {
  pending: ["agentSessions.pending", "default"],
  stopped: ["agentSessions.stopped", "secondary"],
  success: ["agentSessions.success", "success"],
  error: ["agentSessions.error", "destructive"],
  refused: ["agentSessions.refused", "warning"],
};

export function AgentSessionsPanel({ data }: { data: AgentSessionList }): React.JSX.Element {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const { profiles, sessions } = data;
  return (
    <div className="space-y-6">
      {sessions.length === 0 ? (
        <EmptyState
          icon={Terminal}
          title={translate("agentSessions.empty")}
          description={translate("agentSessions.emptyHint")}
        />
      ) : (
        <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <Panel heading={translate("agentSessions.sessions")}>
            <Table>
              <TableHead>
                <TableRow>
                  <TableHeaderCell>{translate("agentSessions.agent")}</TableHeaderCell>
                  <TableHeaderCell>{translate("agentSessions.owner")}</TableHeaderCell>
                  <TableHeaderCell>{translate("agentSessions.state")}</TableHeaderCell>
                  <TableHeaderCell>{translate("agentSessions.actions")}</TableHeaderCell>
                  <TableHeaderCell>{translate("agentSessions.started")}</TableHeaderCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {sessions.map((s) => (
                  <TableRow key={s.id} className={s.id === selectedId ? "bg-accent/10" : ""}>
                    <TableCell>
                      <button
                        type="button"
                        aria-pressed={s.id === selectedId}
                        onClick={() => setSelectedId(s.id)}
                        className="rounded text-left font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {s.agent}
                        <span className="block font-mono text-[11px] font-normal text-muted-foreground">{s.id}</span>
                      </button>
                    </TableCell>
                    <TableCell>
                      {s.owner}
                      {s.tenant !== undefined && (
                        <span className="block text-[11px] text-muted-foreground">{s.tenant}</span>
                      )}
                    </TableCell>
                    <TableCell>
                      <Badge variant={STATE[s.state][1]}>{translate(STATE[s.state][0])}</Badge>
                    </TableCell>
                    <TableCell className="tabular-nums">
                      {s.actions.used} / {s.actions.limit}
                    </TableCell>
                    <TableCell>{formatDateTime(s.created_at)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Panel>
          {selectedId === null ? (
            <EmptyState title={translate("agentSessions.pick")} />
          ) : (
            <SessionDetail key={selectedId} id={selectedId} />
          )}
        </div>
      )}
      <Profiles profiles={profiles} />
    </div>
  );
}

function SessionDetail({ id }: { id: string }): React.JSX.Element {
  const { token } = useAuth();
  const gate = useCanWrite("operator");
  const { confirm } = useConfirm();
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const path = `${SESSIONS_PATH}/${encodeURIComponent(id)}`;
  const query = useBackendQuery<AgentSessionDetail>(path, { refetchMs: POLL_MS });
  const end = useMutation({
    mutationFn: () => json<unknown>(path, { target: "backend", token, method: "DELETE" }),
    onSuccess: () => addToast({ title: translate("agentSessions.ended"), variant: "success" }),
    onError: (e: Error) =>
      addToast({ title: translate("agentSessions.endFailed", { message: e.message }), variant: "destructive" }),
    onSettled: () =>
      Promise.all(
        [path, SESSIONS_PATH].map((p) => queryClient.invalidateQueries({ queryKey: ["backend", p] })),
      ),
  });

  const onEnd = async (): Promise<void> => {
    const sure = await confirm({
      title: translate("agentSessions.endTitle"),
      message: translate("agentSessions.endMessage"),
      confirmLabel: translate("agentSessions.end"),
      destructive: true,
    });
    if (sure) end.mutate();
  };

  return (
    <Panel heading={translate("agentSessions.detail")}>
      <div className="space-y-4">
        <QueryState query={query}>
          {(s) => (
            <>
              <dl className="grid grid-cols-2 gap-3 text-xs">
                <Fact label={translate("agentSessions.agent")}>{s.agent}</Fact>
                <Fact label={translate("agentSessions.owner")}>{s.owner}</Fact>
                <Fact label={translate("agentSessions.state")}>
                  {translate(STATE[s.state][0])}
                  {s.reason !== undefined && ` (${s.reason})`}
                </Fact>
                <Fact label={translate("agentSessions.expires")}>{formatDateTime(s.expires_at)}</Fact>
                <Fact label={translate("agentSessions.changes")}>{s.applied_changes.length}</Fact>
                <Fact label={translate("agentSessions.taint")}>
                  {translate(s.tainted ? "agentSessions.tainted" : "agentSessions.clean")}
                </Fact>
              </dl>
              {s.receipt_id !== undefined && (
                <p className="break-all text-xs text-muted-foreground">
                  {translate("agentSessions.receipt")}{" "}
                  <span className="font-mono">{s.receipt_id}</span>
                </p>
              )}
              <div className="space-y-2">
                <h3 className="text-xs font-semibold text-muted-foreground">
                  {translate("agentSessions.actionLog")}
                </h3>
                {s.action_log.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{translate("agentSessions.noActions")}</p>
                ) : (
                  <ol className="max-h-80 space-y-1.5 overflow-y-auto">
                    {s.action_log.map((a) => (
                      <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="break-all font-mono text-foreground">{a.tool}</span>
                        <span className="flex items-center gap-2 text-muted-foreground">
                          {formatDateTime(a.started_at)}
                          <Badge variant={OUTCOME[a.outcome][1]}>{translate(OUTCOME[a.outcome][0])}</Badge>
                        </span>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
              {s.state === "active" && (
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={!gate.allowed}
                  title={gate.title}
                  loading={end.isPending}
                  onClick={() => void onEnd()}
                >
                  {translate("agentSessions.end")}
                </Button>
              )}
            </>
          )}
        </QueryState>
      </div>
    </Panel>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="break-words font-medium text-foreground">{children}</dd>
    </div>
  );
}

/** What each configured agent may do; edited in the agents file, not here. */
function Profiles({ profiles }: { profiles: AgentProfile[] }): React.JSX.Element {
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold text-foreground">{translate("agentSessions.profiles")}</h2>
      {profiles.length === 0 ? (
        <EmptyState title={translate("agentSessions.noProfiles")} />
      ) : (
        <ul className="grid gap-3 lg:grid-cols-2">
          {profiles.map((p) => (
            <li key={p.id} className="space-y-3 rounded-lg border border-border bg-card p-4 shadow-sm">
              <div>
                <h3 className="font-mono text-sm font-semibold text-foreground">{p.id}</h3>
                {p.description !== undefined && (
                  <p className="text-xs text-muted-foreground">{p.description}</p>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                {translate("agentSessions.caps", { actions: p.caps.actions, minutes: p.caps.wallTimeMinutes })}
                {p.workspace && ` ${translate("agentSessions.workspace")}`}
              </p>
              <dl className="space-y-1.5 text-xs">
                <Fact label={translate("agentSessions.tools")}>
                  <Refs refs={p.tools} />
                </Fact>
                <Fact label={translate("agentSessions.needsApproval")}>
                  <Refs refs={p.requires_approval} />
                </Fact>
                <Fact label={translate("agentSessions.scopes")}>
                  <Refs refs={p.required_scopes} />
                </Fact>
              </dl>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Refs({ refs }: { refs: string[] }): React.JSX.Element {
  return refs.length === 0 ? (
    <span className="font-normal text-muted-foreground">{translate("agentSessions.none")}</span>
  ) : (
    <span className="break-all font-mono font-normal">{refs.join(", ")}</span>
  );
}
