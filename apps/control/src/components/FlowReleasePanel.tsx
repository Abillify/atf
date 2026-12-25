"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Release check of one flow (/flows?tab=release): the release passport of the
 * live version, what the flow needs, whether the draft breaks callers, and a
 * simulation of the draft against stored production requests.
 */

import { useEffect, useState } from "react";
import type React from "react";
import Link from "next/link";
import { useMutation } from "@tanstack/react-query";
import { ShieldCheck } from "lucide-react";
import { useBackendQuery } from "../hooks/useBackendQuery";
import { useDownload } from "../hooks/useDownload";
import { useFlows } from "../hooks/useFlows";
import { useAuth } from "../lib/auth/useAuth";
import { useCanWrite } from "../lib/auth/useCanWrite";
import { json } from "../lib/control-api";
import { formatCurrency, formatNumber, type MessageKey, translate } from "../lib/i18n";
import { Badge, Button, EmptyState, Panel, useConfirm, type BadgeVariant } from "../lib/ui";
import { FlowPicker } from "./FlowPicker";
import { QueryState } from "./QueryState";
import { StatTile } from "./StatTile";

interface Finding {
  severity: "breaking" | "non-breaking" | "unknown";
  code: string;
  path: string;
  message: string;
}

interface Compatibility {
  status: "compatible" | "breaking" | "unknown";
  findings: Finding[];
}

interface Passport {
  flow: { id: string; name: string; source: "file" | "online"; storeVersion?: number; semanticVersion?: string };
  assessment: "clear" | "blocked" | "review" | "insufficient-evidence";
  reasons: string[];
  compatibility: Compatibility;
  policy: { decision: "allow" | "deny" | "require-approval"; policyAbsent: boolean };
  capabilities: {
    requirements: { requiredScopes: string[]; dataClasses: string[] };
    graph: { nodeTypes: string[]; tools: string[] };
    models: Array<{ provider: string; model: string }>;
  };
}

interface Simulation {
  behavior: {
    available: number;
    sampled: number;
    avgSimilarity: number;
    changedCount: number;
    errorCount: number;
    avgLatencyMs: number;
    cases: Array<{
      executionId: string;
      originalResponse: string;
      draftResponse: string;
      similarity: number;
      changed: boolean;
      error?: string;
    }>;
  };
  access: { hasPolicy: boolean; allowsAnonymous: boolean };
  costCap: { limitUsd: number; spentUsd: number; capped: boolean };
}

const ASSESSMENT: Record<Passport["assessment"], [MessageKey, BadgeVariant]> = {
  clear: ["flowRelease.clear", "success"],
  review: ["flowRelease.review", "warning"],
  "insufficient-evidence": ["flowRelease.insufficient", "warning"],
  blocked: ["flowRelease.blocked", "destructive"],
};
const COMPATIBILITY: Record<Compatibility["status"], [MessageKey, BadgeVariant]> = {
  compatible: ["flowRelease.compatible", "success"],
  breaking: ["flowRelease.breaking", "destructive"],
  unknown: ["flowRelease.unknown", "secondary"],
};
const POLICY: Record<Passport["policy"]["decision"], MessageKey> = {
  allow: "flowRelease.policyAllow",
  deny: "flowRelease.policyDeny",
  "require-approval": "flowRelease.policyApproval",
};
const FIELD =
  "h-9 w-32 rounded-md border border-border bg-card px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function FlowReleasePanel(): React.JSX.Element {
  const { token, ready } = useAuth();
  const { flows, isLoading } = useFlows({ enabled: ready, ...(token !== undefined ? { token } : {}) });
  const [flowId, setFlowId] = useState("");

  // /flows?tab=release&flow=<id> opens the check of one flow.
  useEffect(() => {
    setFlowId(new URLSearchParams(window.location.search).get("flow") ?? "");
  }, []);

  return (
    <div className="space-y-6">
      <FlowPicker
        flows={flows}
        value={flowId}
        onChange={setFlowId}
        loading={isLoading}
        placeholder={translate("flowRelease.pick")}
        ariaLabel={translate("flowRelease.pick")}
      />
      {flowId === "" ? (
        <EmptyState
          icon={ShieldCheck}
          title={translate("flowRelease.pick")}
          description={translate("flowRelease.pickHint")}
        />
      ) : (
        <Release
          key={flowId}
          flowId={flowId}
          hasDraft={flows.find((f) => f.id === flowId)?.hasDraft === true}
        />
      )}
    </div>
  );
}

function Release({ flowId, hasDraft }: { flowId: string; hasDraft: boolean }): React.JSX.Element {
  const base = `/flows/${encodeURIComponent(flowId)}`;
  const passport = useBackendQuery<Passport>(`${base}/passport`);
  const download = useDownload();
  return (
    <>
      <QueryState query={passport}>
        {(p) => (
          <div className="grid items-start gap-4 lg:grid-cols-2">
            <Panel heading={translate("flowRelease.passport")}>
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={ASSESSMENT[p.assessment][1]}>{translate(ASSESSMENT[p.assessment][0])}</Badge>
                  <span className="text-xs text-muted-foreground">
                    {translate(p.flow.source === "file" ? "flowRelease.fromFile" : "flowRelease.fromStore", {
                      version: p.flow.storeVersion ?? p.flow.semanticVersion ?? "–",
                    })}
                  </span>
                </div>
                {p.reasons.length > 0 && (
                  <ul className="list-disc space-y-1 pl-5 text-sm text-foreground">
                    {p.reasons.map((r) => (
                      <li key={r}>{r}</li>
                    ))}
                  </ul>
                )}
                <CompatibilityView report={p.compatibility} label={translate("flowRelease.toPrevious")} />
                <p className="text-sm text-muted-foreground">
                  {p.policy.policyAbsent
                    ? translate("flowRelease.policyAbsent")
                    : translate(POLICY[p.policy.decision])}
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  loading={download.isPending}
                  onClick={() =>
                    download.mutate({ path: `${base}/passport`, filename: `${flowId}-passport.json` })
                  }
                >
                  {translate("flowRelease.download")}
                </Button>
              </div>
            </Panel>
            <Panel heading={translate("flowRelease.needs")}>
              <dl className="space-y-3 text-sm">
                <Refs
                  label={translate("flowRelease.models")}
                  refs={p.capabilities.models.map((m) => `${m.provider}/${m.model}`)}
                />
                <Refs label={translate("flowRelease.tools")} refs={p.capabilities.graph.tools} />
                <Refs label={translate("flowRelease.nodeTypes")} refs={p.capabilities.graph.nodeTypes} />
                <Refs label={translate("flowRelease.scopes")} refs={p.capabilities.requirements.requiredScopes} />
                <Refs label={translate("flowRelease.dataClasses")} refs={p.capabilities.requirements.dataClasses} />
              </dl>
            </Panel>
          </div>
        )}
      </QueryState>
      <Panel heading={translate("flowRelease.draft")}>
        {hasDraft ? (
          <DraftCheck base={base} compare={passport.data?.flow.source === "online"} />
        ) : (
          <p className="text-sm text-muted-foreground">
            {translate("flowRelease.noDraft")}{" "}
            <Link
              href={`/studio?flow=${encodeURIComponent(flowId)}`}
              className="font-medium text-accent hover:underline"
            >
              {translate("agents.openStudio")}
            </Link>
          </p>
        )}
      </Panel>
    </>
  );
}

function Refs({ label, refs }: { label: string; refs: string[] }): React.JSX.Element {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="break-words font-mono text-xs text-foreground">
        {refs.length === 0 ? translate("agentSessions.none") : refs.join(", ")}
      </dd>
    </div>
  );
}

function CompatibilityView({ report, label }: { report: Compatibility; label: string }): React.JSX.Element {
  const [key, variant] = COMPATIBILITY[report.status];
  return (
    <div className="space-y-2">
      <p className="flex flex-wrap items-center gap-2 text-sm text-foreground">
        {label} <Badge variant={variant}>{translate(key)}</Badge>
      </p>
      {report.findings.length > 0 && (
        <ul className="space-y-1 text-xs text-muted-foreground">
          {report.findings.map((f) => (
            <li key={`${f.code}:${f.path}`}>
              <span className="font-mono text-foreground">{f.path}</span> {f.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function DraftCheck({ base, compare }: { base: string; compare: boolean }): React.JSX.Element {
  const { token } = useAuth();
  const gate = useCanWrite("admin");
  const { confirm } = useConfirm();
  // Without a published version there is nothing to compare the draft with.
  const compatibility = useBackendQuery<{ report: Compatibility }>(`${base}/compatibility?draft=true`, {
    enabled: compare,
  });
  const [runs, setRuns] = useState(20);
  const [cost, setCost] = useState(1);
  const simulate = useMutation<Simulation, Error>({
    mutationFn: () =>
      json<Simulation>(`${base}/simulate`, {
        target: "backend",
        token,
        method: "POST",
        jsonBody: { maxSnapshots: runs, maxCostUsd: cost },
      }),
  });

  const start = async (): Promise<void> => {
    const sure = await confirm({
      title: translate("flowRelease.simulateTitle"),
      message: translate("flowRelease.simulateMessage", { runs, cost: formatNumber(cost) }),
      confirmLabel: translate("flowRelease.simulate"),
    });
    if (sure) simulate.mutate();
  };

  return (
    <div className="space-y-5">
      {compare && (
        <QueryState query={compatibility}>
          {({ report }) => <CompatibilityView report={report} label={translate("flowRelease.toLive")} />}
        </QueryState>
      )}
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void start();
        }}
      >
        <p className="max-w-3xl text-sm text-muted-foreground">{translate("flowRelease.simulateHint")}</p>
        <div className="flex flex-wrap items-end gap-3">
          <label className="block space-y-1 text-xs font-medium text-muted-foreground">
            <span className="block">{translate("flowRelease.maxRuns")}</span>
            <input
              className={FIELD}
              type="number"
              required
              min={1}
              max={200}
              value={runs}
              onChange={(e) => setRuns(e.target.valueAsNumber)}
            />
          </label>
          <label className="block space-y-1 text-xs font-medium text-muted-foreground">
            <span className="block">{translate("flowRelease.maxCost")}</span>
            <input
              className={FIELD}
              type="number"
              required
              min={0}
              max={25}
              step="any"
              value={cost}
              onChange={(e) => setCost(e.target.valueAsNumber)}
            />
          </label>
          <Button type="submit" disabled={!gate.allowed} title={gate.title} loading={simulate.isPending}>
            {translate("flowRelease.simulate")}
          </Button>
        </div>
      </form>
      {simulate.error && (
        <p role="alert" className="text-sm text-danger">
          {simulate.error.message}
        </p>
      )}
      {simulate.data && <SimulationView report={simulate.data} />}
    </div>
  );
}

function SimulationView({ report }: { report: Simulation }): React.JSX.Element {
  const { behavior, costCap, access } = report;
  if (behavior.sampled === 0) {
    return <EmptyState title={translate(costCap.capped ? "flowRelease.capped" : "flowRelease.noSnapshots")} />;
  }
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile
          label={translate("flowRelease.replayed")}
          value={formatNumber(behavior.sampled)}
          hint={translate("flowRelease.ofAvailable", { count: behavior.available })}
        />
        <StatTile
          label={translate("flowRelease.changed")}
          value={formatNumber(behavior.changedCount)}
          hint={translate("flowRelease.similarity", {
            value: formatNumber(behavior.avgSimilarity, { style: "percent", maximumFractionDigits: 0 }),
          })}
        />
        <StatTile label={translate("agents.errors")} value={formatNumber(behavior.errorCount)} />
        <StatTile label={translate("agents.cost")} value={formatCurrency(costCap.spentUsd)} />
      </div>
      {costCap.capped && <p className="text-sm text-warning">{translate("flowRelease.capped")}</p>}
      {access.allowsAnonymous && (
        <p className="text-sm text-muted-foreground">{translate("flowRelease.anonymous")}</p>
      )}
      <ul className="divide-y divide-border rounded-lg border border-border">
        {behavior.cases.map((c) => (
          <li key={c.executionId}>
            <details className="p-3 text-sm">
              <summary className="cursor-pointer text-foreground">
                <span className="mr-2 font-mono text-xs">{c.executionId}</span>
                <Badge variant={c.error !== undefined ? "destructive" : c.changed ? "warning" : "success"}>
                  {translate(
                    c.error !== undefined
                      ? "flowRelease.caseError"
                      : c.changed
                        ? "flowRelease.caseChanged"
                        : "flowRelease.caseSame",
                  )}
                </Badge>
              </summary>
              {c.error !== undefined ? (
                <p className="mt-2 break-words text-xs text-danger">{c.error}</p>
              ) : (
                <div className="mt-2 grid gap-3 md:grid-cols-2">
                  <Answer label={translate("flowRelease.liveAnswer")} text={c.originalResponse} />
                  <Answer label={translate("flowRelease.draftAnswer")} text={c.draftResponse} />
                </div>
              )}
            </details>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Answer({ label, text }: { label: string; text: string }): React.JSX.Element {
  return (
    <div className="min-w-0">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className="mt-1 whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-xs text-foreground">{text}</p>
    </div>
  );
}
