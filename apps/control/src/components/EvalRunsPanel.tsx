"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import React from "react";
import { useCanWrite } from "../lib/auth/useCanWrite";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../lib/auth/useAuth";
import { backendUrl } from "../lib/backend-url";
import { formatCost } from "../lib/currency";
import { authFetch } from "../lib/auth-fetch";
import { MAX_CASES, useEvalCases, useStartMatrix } from "../hooks/useEval";
import { useFlows } from "../hooks/useFlows";
import { assertionText, toTask } from "../lib/eval-checks";
import type { EvalRunRecord, MatrixCell, MatrixRun, MatrixStatus } from "../types/eval";
import { FailedChecks } from "./eval/FailedChecks";
import { LoadError } from "./LoadError";
import { FlowMultiSelect } from "./FlowMultiSelect";
import {
  Badge,
  Button,
  Table,
  TableHead,
  TableBody,
  TableRow,
  TableHeaderCell,
  TableCell,
} from "../lib/ui";
import { translate, formatDateTime, type MessageKey } from "../lib/i18n";

interface TraceResponse {
  trace: Record<string, unknown>;
}

const DEFAULT_TASKS = JSON.stringify(
  [
    {
      id: "task-1",
      prompt: "Insert the task prompt here",
      expected: "Insert the perfect answer here",
    },
  ],
  null,
  2,
);

function fetchEvalRuns(token: string | undefined, limit: number): Promise<EvalRunRecord[]> {
  return authFetch(backendUrl(`/admin/eval/runs?limit=${limit}`), token)
    .then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json() as Promise<{ runs: EvalRunRecord[] }>;
    })
    .then((data) => data.runs);
}

function fetchMatrixRuns(token: string | undefined, limit: number): Promise<MatrixRun[]> {
  return authFetch(backendUrl(`/admin/eval/matrix-runs?limit=${limit}`), token)
    .then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json() as Promise<{ runs?: unknown[] }>;
    })
    .then((data) => (data.runs ?? []).filter(
      (run): run is MatrixRun =>
        typeof run === "object" && run !== null && Array.isArray((run as MatrixRun).cells),
    ));
}

function fetchMatrixRun(token: string | undefined, id: string): Promise<MatrixRun> {
  return authFetch(
    backendUrl(`/admin/eval/matrix-runs/${encodeURIComponent(id)}`),
    token,
  ).then((response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json() as Promise<{ run: MatrixRun }>;
  }).then((data) => data.run);
}

const STATUS_KEY: Record<MatrixStatus, MessageKey> = {
  queued: "evalRunsPanel.status.queued",
  running: "evalRunsPanel.status.running",
  completed: "evalRunsPanel.status.completed",
  failed: "evalRunsPanel.status.failed",
};

function statusVariant(status: MatrixStatus): "default" | "secondary" | "destructive" {
  if (status === "failed") return "destructive";
  if (status === "completed") return "default";
  return "secondary";
}

function scoreColor(score: number): string {
  if (score >= 0.9) return "text-success";
  if (score >= 0.7) return "text-warning";
  return "text-danger";
}

function TraceDetail({ runId, cell, token }: {
  runId: string;
  cell: MatrixCell;
  token: string | undefined;
}): React.JSX.Element {
  const [enabled, setEnabled] = React.useState(false);
  const { data, isLoading, error } = useQuery<TraceResponse, Error>({
    queryKey: ["eval", "matrix-trace", runId, cell.id],
    queryFn: async () => {
      const response = await authFetch(
        backendUrl(`/admin/eval/matrix-runs/${encodeURIComponent(runId)}/cells/${encodeURIComponent(cell.id)}/trace`),
        token,
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json() as Promise<TraceResponse>;
    },
    enabled,
    staleTime: Infinity,
  });

  if (!cell.traceAvailable) {
    return <span className="text-xs text-muted-foreground">{translate("evalRunsPanel.noTraceArchived")}</span>;
  }
  return (
    <div className="mt-2">
      <Button type="button" size="sm" variant="outline" onClick={() => setEnabled((value) => !value)}>
        {enabled ? translate("evalRunsPanel.closeTrace") : translate("evalRunsPanel.openTrace")}
      </Button>
      {enabled && isLoading && <p className="mt-2 text-xs text-muted-foreground">{translate("evalRunsPanel.loadingTrace")}</p>}
      {enabled && error && <p className="mt-2 text-xs text-danger">{translate("evalRunsPanel.failedToLoadTraceMessage", { message: error.message })}</p>}
      {enabled && data && (
        <pre className="mt-2 max-h-96 overflow-auto rounded bg-muted p-3 text-[11px] text-foreground">
          {JSON.stringify(data.trace, null, 2)}
        </pre>
      )}
    </div>
  );
}

/** The flows of a run side by side, the best first. */
function FlowRanking({ run }: { run: MatrixRun }): React.JSX.Element {
  const mean = (values: number[]): number | undefined =>
    values.length === 0 ? undefined : values.reduce((a, b) => a + b, 0) / values.length;
  const rows = run.flows
    .map((flow) => {
      const cells = run.cells.filter((c) => c.flowId === flow && c.passed !== undefined);
      return {
        flow,
        judged: cells.length,
        passed: cells.filter((c) => c.passed === true).length,
        score: mean(cells.map((c) => c.score ?? 0)),
        latency: mean(cells.map((c) => c.latencyMs ?? 0)),
        cost: cells.reduce((sum, c) => sum + (c.cost ?? 0), 0),
      };
    })
    .sort((a, b) => b.passed - a.passed || (b.score ?? 0) - (a.score ?? 0) || a.cost - b.cost);
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <Table>
        <TableHead>
          <TableRow>
            <TableHeaderCell>{translate("eval.flow")}</TableHeaderCell>
            <TableHeaderCell className="text-right">{translate("evalRunsPanel.passRate")}</TableHeaderCell>
            <TableHeaderCell className="text-right">{translate("evalRunsPanel.avgScore")}</TableHeaderCell>
            <TableHeaderCell className="text-right">{translate("evalRunsPanel.avgLatency")}</TableHeaderCell>
            <TableHeaderCell className="text-right">{translate("evalRunsPanel.totalCost")}</TableHeaderCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {rows.map((r) => (
            <TableRow key={r.flow}>
              <TableCell className="font-mono text-xs text-foreground">{r.flow}</TableCell>
              <TableCell className="text-right tabular-nums">{r.passed}/{r.judged}</TableCell>
              <TableCell className="text-right tabular-nums">{r.score === undefined ? "—" : `${(r.score * 100).toFixed(0)}%`}</TableCell>
              <TableCell className="text-right tabular-nums">{r.latency === undefined ? "—" : `${r.latency.toFixed(0)} ms`}</TableCell>
              <TableCell className="text-right tabular-nums">{formatCost(r.cost)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function MatrixRunDetail({ run, token }: { run: MatrixRun; token: string | undefined }): React.JSX.Element {
  return (
    <div className="space-y-4 border-t border-border p-4">
      {run.flows.length > 1 && <FlowRanking run={run} />}
      {run.tasks.map((task) => {
        const cells = run.cells.filter((cell) => cell.taskId === task.id);
        return (
          <section key={task.id} className="rounded-lg border border-border bg-background p-3">
            <div className="mb-3 grid gap-2 lg:grid-cols-2">
              <div>
                <div className="text-[11px] font-semibold uppercase text-muted-foreground">{translate("evalRunsPanel.taskId", { id: task.id })}</div>
                <p className="mt-1 whitespace-pre-wrap text-sm text-foreground">{task.prompt}</p>
              </div>
              <div>
                <div className="text-[11px] font-semibold uppercase text-muted-foreground">{translate("evalRunsPanel.perfectAnswer")}</div>
                <p className="mt-1 whitespace-pre-wrap text-sm text-foreground">{task.expected ?? "—"}</p>
                {task.assert !== undefined && task.assert.length > 0 && (
                  <ul className="mt-2 flex flex-wrap gap-1.5">
                    {task.assert.map((a) => (
                      <li key={assertionText(a)}><Badge variant="secondary">{assertionText(a)}</Badge></li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
            <div className="grid gap-3 xl:grid-cols-2">
              {cells.map((cell) => (
                <article key={cell.id} className="rounded-md border border-border bg-card p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-mono text-xs font-semibold text-foreground">
                      {cell.flowId}{cell.flowVersion ? ` · v${cell.flowVersion}` : ""}
                    </div>
                    <Badge variant={statusVariant(cell.status)}>{translate(STATUS_KEY[cell.status])}</Badge>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-3 text-xs text-muted-foreground">
                    <span>{translate("evalRunsPanel.score")} {cell.score === undefined ? "—" : <strong className={scoreColor(cell.score)}>{(cell.score * 100).toFixed(1)}%</strong>}</span>
                    <span>{translate("evalRunsPanel.latency")} {cell.latencyMs === undefined ? "—" : `${cell.latencyMs}ms`}</span>
                    <span>{translate("evalRunsPanel.costValue", { value: cell.cost === undefined ? "—" : formatCost(cell.cost) })}</span>
                  </div>
                  {cell.executionId && <div className="mt-1 break-all font-mono text-[10px] text-muted-foreground">{translate("evalRunsPanel.executionExecutionId", { executionId: cell.executionId })}</div>}
                  {cell.error && <div className="mt-2 text-xs text-danger">{cell.error}</div>}
                  <FailedChecks results={cell.assertions} />
                  <div className="mt-3 text-[11px] font-semibold uppercase text-muted-foreground">{translate("evalRunsPanel.response")}</div>
                  <p className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap text-sm text-foreground">
                    {cell.responseText || (cell.status === "running" ? translate("evalRunsPanel.flowRunning") : translate("evalRunsPanel.notStartedYet"))}
                  </p>
                  <TraceDetail runId={run.id} cell={cell} token={token} />
                </article>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function MatrixRunCard({ run, token }: { run: MatrixRun; token: string | undefined }): React.JSX.Element {
  const [expanded, setExpanded] = React.useState(false);
  const { data: detail, isLoading, error } = useQuery<MatrixRun, Error>({
    queryKey: ["eval", "matrix-run", run.id],
    queryFn: () => fetchMatrixRun(token, run.id),
    enabled: expanded,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return expanded && (status === "queued" || status === "running") ? 2_000 : false;
    },
  });
  const progress = run.total === 0 ? 0 : run.completed / run.total;
  return (
    <details
      className="overflow-hidden rounded-lg border border-border bg-card shadow-sm"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary className="cursor-pointer list-none p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="font-semibold text-foreground">{run.name}</div>
            <div className="mt-1 text-xs text-muted-foreground">
              {translate("evalRunsPanel.lengthTasksLength2FlowsValue", { length: run.tasks.length, length2: run.flows.length, value: formatDateTime(run.createdAt) })}
            </div>
          </div>
          <div className="flex items-center gap-3">
            <span className="text-xs text-muted-foreground">{run.completed}/{run.total}</span>
            <Badge variant={statusVariant(run.status)}>{translate(STATUS_KEY[run.status])}</Badge>
          </div>
        </div>
        <div className="mt-3 h-2 overflow-hidden rounded-full bg-muted">
          <div className="h-full bg-accent transition-all" style={{ width: `${progress * 100}%` }} />
        </div>
      </summary>
      {expanded && isLoading && <p className="border-t border-border p-4 text-xs text-muted-foreground">{translate("evalRunsPanel.loadingDetails")}</p>}
      {expanded && error && <p className="border-t border-border p-4 text-xs text-danger">{translate("evalRunsPanel.failedToLoadDetailsMessage", { message: error.message })}</p>}
      {expanded && detail && <MatrixRunDetail run={detail} token={token} />}
    </details>
  );
}

function MatrixRuns({ runs, token }: { runs: MatrixRun[]; token: string | undefined }): React.JSX.Element {
  if (runs.length === 0) {
    return <div className="rounded-lg border border-dashed border-border py-6 text-center text-sm text-muted-foreground">{translate("evalRunsPanel.noMatrixEvaluationStartedYet")}</div>;
  }
  return (
    <div className="space-y-3">
      {runs.map((run) => <MatrixRunCard key={run.id} run={run} token={token} />)}
    </div>
  );
}

function passRateColor(rate: number): string {
  if (rate >= 0.9) return "text-success";
  if (rate >= 0.7) return "text-warning";
  return "text-danger";
}

function RunRow({ run, expanded, onToggle }: {
  run: EvalRunRecord;
  expanded: boolean;
  onToggle: () => void;
}): React.JSX.Element {
  const { report } = run;
  const failedCases = report.cases.filter((evalCase) => !evalCase.passed);
  return (
    <>
      <TableRow onClick={onToggle} className="cursor-pointer hover:bg-muted/50">
        <TableCell className="font-mono text-xs text-foreground">{report.name}</TableCell>
        <TableCell><Badge variant={run.source === "ci" ? "secondary" : "default"}>{run.source}</Badge></TableCell>
        <TableCell className={`font-semibold ${passRateColor(report.passRate)}`}>
          {(report.passRate * 100).toFixed(1)}% ({report.passed}/{report.total})
        </TableCell>
        <TableCell className="text-muted-foreground">{report.avgLatencyMs.toFixed(0)}ms</TableCell>
        <TableCell className="text-muted-foreground">{formatCost(report.totalCost)}</TableCell>
        <TableCell className="text-muted-foreground">{report.avgScore !== undefined ? `${(report.avgScore * 100).toFixed(0)}%` : "—"}</TableCell>
        <TableCell className="text-muted-foreground">{formatDateTime(run.recordedAt)}</TableCell>
      </TableRow>
      {expanded && failedCases.length > 0 && (
        <TableRow>
          <TableCell colSpan={7} className="bg-muted/30 p-3">
            <div className="mb-2 text-xs font-semibold text-foreground">{translate("evalRunsPanel.failedCasesLength", { length: failedCases.length })}</div>
            <div className="flex flex-col gap-1.5">
              {failedCases.map((evalCase) => (
                <div key={evalCase.id} className="rounded border border-border bg-card px-2 py-1.5 text-xs">
                  <div className="font-mono text-muted-foreground">{evalCase.id} ({evalCase.flow})</div>
                  {evalCase.error && <div className="text-danger">error: {evalCase.error}</div>}
                  {evalCase.assertions.filter((assertion) => !assertion.passed).map((assertion, index) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: assertion texts are not unique; list is rendered once from an immutable API result payload; item order is the display order and never mutates in place
                    <div key={index} className="text-danger">✗ {assertion.assertion.type}: {assertion.detail ?? "failed"}</div>
                  ))}
                </div>
              ))}
            </div>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

/** Starts a run: the chosen cases against every chosen flow. */
function NewMatrixRun(): React.JSX.Element {
  const writeGate = useCanWrite("operator");
  const { token, ready, isAuthenticated } = useAuth();
  const { flows } = useFlows({ token: token ?? undefined, enabled: ready && isAuthenticated });
  const flowNames = React.useMemo(() => new Map(flows.map((flow) => [flow.id, flow.name])), [flows]);
  const saved = useEvalCases();
  const start = useStartMatrix();
  const [name, setName] = React.useState(() => translate("evalRunsPanel.defaultName"));
  const [selectedFlows, setSelectedFlows] = React.useState<string[]>([]);
  const [source, setSource] = React.useState<"saved" | "json">("saved");
  const [chosen, setChosen] = React.useState<ReadonlySet<string>>(new Set());
  const [tasksJson, setTasksJson] = React.useState(DEFAULT_TASKS);
  const [concurrency, setConcurrency] = React.useState(2);
  const [record, setRecord] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);

  const cases = saved.data ?? [];
  const tasks = cases.filter((c) => chosen.has(c.id)).map(toTask);

  /** The tasks to run, or the reason why the run cannot start. */
  const prepare = (): { tasks: unknown[] } | { problem: string } => {
    if (selectedFlows.length === 0) return { problem: translate("evalRunsPanel.selectFlow") };
    let toRun: unknown = tasks;
    if (source === "json") {
      try {
        toRun = JSON.parse(tasksJson) as unknown;
      } catch {
        return { problem: translate("evalRunsPanel.tasksNotJson") };
      }
    }
    if (!Array.isArray(toRun)) return { problem: translate("evalRunsPanel.tasksNotArray") };
    if (toRun.length === 0) return { problem: translate("evalRunsPanel.selectCase") };
    if (toRun.length > MAX_CASES) {
      return { problem: translate("evalRunsPanel.tooManyCases", { count: MAX_CASES }) };
    }
    return { tasks: toRun };
  };
  const submit = (): void => {
    const prepared = prepare();
    setFormError("problem" in prepared ? prepared.problem : null);
    if ("problem" in prepared) return;
    start.mutate({
      name,
      tasks: prepared.tasks,
      flows: selectedFlows,
      concurrency,
      ...(record ? { record: true } : {}),
    });
  };

  const field = "mt-1 h-9 w-full rounded-md border border-border bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  return (
    <section className="space-y-4 rounded-lg border border-border bg-card p-4 shadow-sm">
      <div>
        <h2 className="text-base font-semibold text-foreground">{translate("evalRunsPanel.evaluateANewFlowMatrix")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{translate("evalRunsPanel.everyTaskIsExecutedAgainst")}</p>
      </div>
      <FlowMultiSelect label={translate("evalRunsPanel.selectFlows")} options={flows.map((flow) => flow.id)} names={flowNames} value={selectedFlows} onChange={setSelectedFlows} />

      <fieldset className="min-w-0 space-y-3">
        <legend className="mb-2 text-xs font-medium text-foreground">{translate("evalRunsPanel.source.title")}</legend>
        <div className="flex flex-wrap gap-2">
          {(["saved", "json"] as const).map((s) => (
            <Button key={s} type="button" size="sm" variant={source === s ? "primary" : "outline"} aria-pressed={source === s} onClick={() => setSource(s)}>
              {translate(s === "saved" ? "evalRunsPanel.source.saved" : "evalRunsPanel.source.json")}
            </Button>
          ))}
        </div>
        {source === "json" ? (
          <label className="block text-xs font-medium text-foreground">
            {translate("evalRunsPanel.tasksAndPerfectAnswersJSON")}
            <textarea value={tasksJson} onChange={(event) => setTasksJson(event.target.value)} rows={12} spellCheck={false} className="mt-1 w-full rounded-md border border-border bg-background p-3 font-mono text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" />
          </label>
        ) : saved.error ? (
          <LoadError message={saved.error.message} onRetry={() => void saved.refetch()} />
        ) : saved.data !== undefined && cases.length === 0 ? (
          <p className="text-sm text-muted-foreground">{translate("eval.emptyHint")}</p>
        ) : (
          <div className="rounded-md border border-border">
            <label className="flex items-center gap-2 border-b border-border px-3 py-2 text-sm font-medium text-foreground">
              <input
                type="checkbox"
                checked={cases.length > 0 && chosen.size === cases.length}
                onChange={(e) => setChosen(new Set(e.target.checked ? cases.map((c) => c.id) : []))}
              />
              {translate("evalRunsPanel.allCases", { chosen: tasks.length, total: cases.length })}
            </label>
            <ul className="max-h-56 overflow-y-auto">
              {cases.map((c) => (
                <li key={c.id}>
                  <label className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm text-foreground hover:bg-muted">
                    <input
                      type="checkbox"
                      checked={chosen.has(c.id)}
                      onChange={(e) => {
                        const next = new Set(chosen);
                        if (e.target.checked) next.add(c.id);
                        else next.delete(c.id);
                        setChosen(next);
                      }}
                    />
                    <span className="min-w-0 flex-1 truncate">{c.prompt}</span>
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">{c.flowId}</span>
                  </label>
                </li>
              ))}
            </ul>
          </div>
        )}
      </fieldset>

      <label className="flex items-start gap-2 text-sm text-foreground">
        <input type="checkbox" className="mt-0.5" checked={record} onChange={(e) => setRecord(e.target.checked)} />
        <span>
          {translate("evalRunsPanel.record")}
          <span className="block text-xs text-muted-foreground">{translate("evalRunsPanel.recordHint")}</span>
        </span>
      </label>

      <details>
        <summary className="cursor-pointer text-sm font-medium text-foreground">{translate("evalRunsPanel.options")}</summary>
        <div className="mt-3 grid gap-4 sm:grid-cols-[minmax(0,1fr)_12rem]">
          <label className="text-xs font-medium text-foreground">
            {translate("evalRunsPanel.name")}
            <input value={name} onChange={(event) => setName(event.target.value)} className={field} />
          </label>
          <label className="text-xs font-medium text-foreground">
            {translate("evalRunsPanel.concurrency")}
            <input type="number" min={1} max={10} value={concurrency} onChange={(event) => setConcurrency(Number(event.target.value))} className={field} />
          </label>
        </div>
      </details>

      {formError !== null && <div role="alert" className="rounded bg-danger-soft p-3 text-sm text-danger">{formError}</div>}
      {start.error && <LoadError action message={start.error.message} />}
      <p className="text-xs text-muted-foreground">{translate("agentEval.realRuns")}</p>
      <Button type="button" loading={start.isPending} disabled={!writeGate.allowed} title={writeGate.title} onClick={submit}>
        {translate("evalRunsPanel.startMatrixLengthFlows", { length: selectedFlows.length })}
      </Button>
    </section>
  );
}

export interface EvalRunsPanelProps {
  limit?: number;
}

export function EvalRunsPanel({ limit = 20 }: EvalRunsPanelProps): React.JSX.Element {
  // isAuthenticated instead of !!token: also loads with AUTHN_MODE=disabled (no
  // token; the backend serves the operator plane anonymously). authFetch omits
  // the Authorization header for an undefined token.
  const { token, ready, isAuthenticated } = useAuth();
  const [expandedId, setExpandedId] = React.useState<string | null>(null);

  const { data: runs = [], isLoading, error } = useQuery<EvalRunRecord[], Error>({
    queryKey: ["eval", "runs", limit],
    queryFn: () => fetchEvalRuns(token, limit),
    enabled: ready && isAuthenticated,
  });
  const { data: matrixRuns = [], error: matrixError } = useQuery<MatrixRun[], Error>({
    queryKey: ["eval", "matrix-runs", limit],
    queryFn: () => fetchMatrixRuns(token, limit),
    enabled: ready && isAuthenticated,
    refetchInterval: (query) => {
      const current = query.state.data;
      return Array.isArray(current) && current.some((run) =>
        run.status === "queued" || run.status === "running"
      ) ? 2_000 : false;
    },
  });

  return (
    <div className="flex flex-col gap-6">
      <NewMatrixRun />

      <section>
        <h2 className="mb-3 text-sm font-semibold text-foreground">{translate("evalRunsPanel.asynchronousMatrixRuns")}</h2>
        {matrixError ? <LoadError message={matrixError.message} /> : <MatrixRuns runs={matrixRuns} token={token} />}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-semibold text-foreground">{translate("evalRunsPanel.recordedEvalRuns")}</h2>
        <p className="text-xs text-muted-foreground">{translate("evalRunsPanel.resultsFromReplayingAnEval")}<code className="font-mono">bun run src/eval/run.ts</code>{translate("evalRunsPanel.typicallyCIClickARow")}</p>
        {isLoading && <div className="flex items-center gap-2 text-sm text-muted-foreground" aria-busy="true"><div className="h-4 w-4 animate-spin rounded-full border-2 border-accent border-t-transparent" />{translate("evalRunsPanel.loadingEvalRuns")}</div>}
        {error && <div role="alert" className="rounded-md bg-danger-soft p-4 text-sm text-danger">{translate("evalRunsPanel.failedToLoadEvalRuns", { message: error.message })}</div>}
        {!isLoading && !error && runs.length === 0 && <div className="rounded-lg border border-dashed border-border bg-card py-8 text-center text-sm text-muted-foreground">{translate("evalRunsPanel.noEvalRunsRecordedYet")} <code className="font-mono text-xs">POST /admin/eval/runs</code> {translate("evalRunsPanel.seeTheEvalRegressionCI")}</div>}
        {runs.length > 0 && (
          <div className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
            <Table>
              <TableHead><TableRow><TableHeaderCell>{translate("evalRunsPanel.dataset")}</TableHeaderCell><TableHeaderCell>{translate("evalRunsPanel.source")}</TableHeaderCell><TableHeaderCell>{translate("evalRunsPanel.passRate")}</TableHeaderCell><TableHeaderCell>{translate("evalRunsPanel.avgLatency")}</TableHeaderCell><TableHeaderCell>{translate("evalRunsPanel.totalCost")}</TableHeaderCell><TableHeaderCell>{translate("evalRunsPanel.avgScore")}</TableHeaderCell><TableHeaderCell>{translate("evalRunsPanel.recorded")}</TableHeaderCell></TableRow></TableHead>
              <TableBody>{runs.map((run) => <RunRow key={run.id} run={run} expanded={expandedId === run.id} onToggle={() => setExpandedId((current) => current === run.id ? null : run.id)} />)}</TableBody>
            </Table>
          </div>
        )}
      </section>
    </div>
  );
}
