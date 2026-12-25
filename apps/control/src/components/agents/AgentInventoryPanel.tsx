"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import { useState } from "react";
import Link from "next/link";
import { Bot, ChevronDown, FlaskConical } from "lucide-react";
import { formatCurrency, formatDateTime, formatNumber, type MessageKey, translate } from "../../lib/i18n";
import { CHECK_STATUS_KEY, CHECK_VARIANT, checkHref, checkName, checkText } from "../../lib/agent-text";
import { Badge, Button, EmptyState } from "../../lib/ui";
import type { AgentInventory, AgentKind, AgentVerdict, AgentView } from "../../types/agents";
import { StatTile } from "../StatTile";
import { AgentEvaluationDialog } from "./AgentEvaluationDialog";
import { formatDuration } from "./agentFormat";

const KIND_KEY: Record<AgentKind, MessageKey> = {
  orchestrator: "agents.kind.orchestrator",
  worker: "agents.kind.worker",
  "tool-agent": "agents.kind.toolAgent",
};

const VERDICTS = ["fail", "warn", "ok"] as const satisfies readonly AgentVerdict[];
const LINK = "text-sm font-medium text-accent hover:underline";

/** Agents that need attention first, then by flow and name. */
function byUrgency(a: AgentView, b: AgentView): number {
  return (
    VERDICTS.indexOf(a.verdict) - VERDICTS.indexOf(b.verdict) ||
    a.flowName.localeCompare(b.flowName) ||
    a.label.localeCompare(b.label)
  );
}

export function AgentInventoryPanel({ data }: { data: AgentInventory }): React.JSX.Element {
  const [verdict, setVerdict] = useState<AgentVerdict | null>(null);
  const [search, setSearch] = useState("");
  const { agents, window } = data;

  if (agents.length === 0) {
    return (
      <EmptyState
        icon={Bot}
        title={translate("agents.empty")}
        description={translate("agents.emptyHint")}
        action={
          <Link href="/studio" className={LINK}>
            {translate("agents.openStudio")}
          </Link>
        }
      />
    );
  }

  const count = (v: AgentVerdict): number => agents.filter((a) => a.verdict === v).length;
  const needle = search.trim().toLowerCase();
  const shown = agents
    .filter((a) => verdict === null || a.verdict === verdict)
    .filter((a) =>
      [a.label, a.nodeId, a.flowName, a.flowId, a.model ?? "", ...a.tools.map((t) => t.ref)].some((s) =>
        s.toLowerCase().includes(needle),
      ),
    )
    .sort(byUrgency);
  const sum = (pick: (a: AgentView) => number): number => agents.reduce((n, a) => n + pick(a), 0);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile
          label={translate("agents.total")}
          value={formatNumber(agents.length)}
          hint={translate("agents.totalHint", { count: new Set(agents.map((a) => a.flowId)).size })}
        />
        <StatTile
          label={translate("agents.attention")}
          value={formatNumber(count("fail") + count("warn"))}
          hint={translate("agents.attentionHint")}
        />
        <StatTile
          label={translate("agents.runs")}
          value={formatNumber(sum((a) => a.observed.runs))}
          hint={translate("agents.windowHint", { count: window.executions })}
        />
        <StatTile
          label={translate("agents.toolCalls")}
          value={formatNumber(sum((a) => a.observed.toolCalls))}
          hint={translate("agents.refusedHint", { count: sum((a) => a.observed.refusedCalls) })}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {([null, ...VERDICTS] as const).map((v) => (
          <Button
            key={v ?? "all"}
            size="sm"
            variant={verdict === v ? "primary" : "outline"}
            aria-pressed={verdict === v}
            onClick={() => setVerdict(v)}
          >
            {v === null ? translate("agents.all") : translate(CHECK_STATUS_KEY[v])}
            <span className="tabular-nums">{v === null ? agents.length : count(v)}</span>
          </Button>
        ))}
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={translate("agents.search")}
          aria-label={translate("agents.search")}
          className="h-8 w-full rounded-md border border-border bg-card px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:ml-auto sm:w-72"
        />
      </div>

      {shown.length === 0 ? (
        <EmptyState title={translate("agents.noMatch")} />
      ) : (
        <ul className="space-y-3">
          {shown.map((agent) => (
            <AgentCard key={`${agent.flowId}/${agent.nodeId}`} agent={agent} />
          ))}
        </ul>
      )}
    </div>
  );
}

function AgentCard({ agent }: { agent: AgentView }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [evaluating, setEvaluating] = useState(false);
  const { observed } = agent;
  const findings = agent.checks.filter((c) => c.status === "fail" || c.status === "warn");
  const bodyId = `agent-${agent.flowId}-${agent.nodeId}`;
  return (
    <li className="rounded-lg border border-border bg-card shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3 p-4">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">{agent.label}</h2>
            <Badge variant={CHECK_VARIANT[agent.verdict]}>{translate(CHECK_STATUS_KEY[agent.verdict])}</Badge>
            <Badge variant="secondary">{translate(KIND_KEY[agent.kind])}</Badge>
          </div>
          <p className="break-words text-xs text-muted-foreground">
            {agent.flowName}
            {agent.model !== undefined && <span className="font-mono"> · {agent.model}</span>}
          </p>
          {findings.length > 0 && (
            <ul className="space-y-0.5 text-sm text-foreground">
              {findings.map((c) => (
                <li key={c.id}>{checkText(c)}</li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            aria-label={translate("agents.evaluateAgent", { agent: agent.label })}
            onClick={() => setEvaluating(true)}
          >
            <FlaskConical className="h-4 w-4" aria-hidden="true" />
            {translate("agents.evaluate")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={() => setOpen((o) => !o)}
          >
            {translate(open ? "agents.hideDetails" : "agents.showDetails")}
            <ChevronDown
              className={`h-4 w-4 transition-transform motion-reduce:transition-none ${open ? "rotate-180" : ""}`}
              aria-hidden="true"
            />
          </Button>
        </div>
      </div>
      {evaluating && <AgentEvaluationDialog agent={agent} onClose={() => setEvaluating(false)} />}

      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 border-t border-border px-4 py-3 text-xs sm:grid-cols-3 lg:grid-cols-6">
        <Fact label={translate("agents.runs")} value={formatNumber(observed.runs)} />
        <Fact label={translate("agents.errors")} value={formatNumber(observed.errors)} />
        <Fact label={translate("agents.p95")} value={formatDuration(observed.p95LatencyMs)} />
        <Fact label={translate("agents.toolCalls")} value={formatNumber(observed.toolCalls)} />
        <Fact label={translate("agents.cost")} value={formatCurrency(observed.cost)} />
        <Fact
          label={translate("agents.lastRun")}
          value={
            observed.lastRunAt === undefined
              ? translate("agents.never")
              : formatDateTime(observed.lastRunAt)
          }
        />
      </dl>

      {open && (
        <div id={bodyId} className="grid gap-6 border-t border-border p-4 lg:grid-cols-2">
          <section className="space-y-2">
            <h3 className="text-xs font-semibold text-muted-foreground">{translate("agents.checks")}</h3>
            <ul className="space-y-2">
              {agent.checks.map((c) => (
                <li key={c.id} className="flex items-start gap-3 text-sm">
                  <Badge variant={CHECK_VARIANT[c.status]}>{translate(CHECK_STATUS_KEY[c.status])}</Badge>
                  <div className="min-w-0">
                    <Link href={checkHref(c, agent.flowId)} className={LINK}>
                      {checkName(c)}
                    </Link>
                    <p className="text-muted-foreground">{checkText(c)}</p>
                    {c.tools !== undefined && (
                      <p className="break-all font-mono text-xs text-muted-foreground">{c.tools.join(", ")}</p>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </section>
          <div className="space-y-6">
            <section className="space-y-2">
              <h3 className="text-xs font-semibold text-muted-foreground">{translate("agents.limits")}</h3>
              <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-3">
                <Fact label={translate("agents.maxSteps")} value={limit(agent.limits.maxSteps)} />
                <Fact label={translate("agents.maxCost")} value={limit(agent.limits.maxCost, formatCurrency)} />
                <Fact label={translate("agents.maxTime")} value={limit(agent.limits.maxTimeMs, formatDuration)} />
                <Fact label={translate("agents.maxTokens")} value={limit(agent.limits.maxTokens)} />
                <Fact label={translate("agents.maxToolCalls")} value={limit(agent.limits.maxToolCalls)} />
              </dl>
            </section>
            {(agent.delegates.length > 0 || agent.delegatedBy.length > 0) && (
              <section className="space-y-2">
                <h3 className="text-xs font-semibold text-muted-foreground">{translate("agents.team")}</h3>
                <dl className="space-y-1 text-xs">
                  {agent.delegates.length > 0 && (
                    <Fact label={translate("agents.delegates")} value={agent.delegates.join(", ")} />
                  )}
                  {agent.verifier !== undefined && (
                    <Fact label={translate("agents.verifier")} value={agent.verifier} />
                  )}
                  {agent.delegatedBy.length > 0 && (
                    <Fact label={translate("agents.delegatedBy")} value={agent.delegatedBy.join(", ")} />
                  )}
                </dl>
              </section>
            )}
            {agent.tools.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-xs font-semibold text-muted-foreground">{translate("agents.tools")}</h3>
                <ul className="space-y-1">
                  {agent.tools.map((t) => (
                    <li key={t.ref} className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="break-all font-mono text-foreground">{t.ref}</span>
                      <Badge variant="secondary">
                        {translate(t.readOnly ? "agents.toolReads" : "agents.toolWrites")}
                      </Badge>
                      {t.gated && <Badge variant="success">{translate("agents.toolGated")}</Badge>}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-2 lg:col-span-2">
            <Link href={`/studio?flow=${encodeURIComponent(agent.flowId)}`} className={LINK}>
              {translate("agents.openStudio")}
            </Link>
            {observed.lastExecutionId !== undefined && (
              <Link href={`/traces?execution=${encodeURIComponent(observed.lastExecutionId)}`} className={LINK}>
                {translate("agents.openTrace")}
              </Link>
            )}
            <Link href="/security" className={LINK}>
              {translate("agents.redTeam")}
            </Link>
            <Link href={`/optimizer?flow=${encodeURIComponent(agent.flowId)}`} className={LINK}>
              {translate("agents.optimize")}
            </Link>
          </div>
        </div>
      )}
    </li>
  );
}

function Fact({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="break-words font-medium tabular-nums text-foreground">{value}</dd>
    </div>
  );
}

/** A limit may be a `{{vars.*}}` reference, which only a run resolves. */
function limit(value: number | string | undefined, format: (n: number) => string = formatNumber): string {
  if (value === undefined) return translate("agents.noLimit");
  return typeof value === "string" ? value : format(value);
}
