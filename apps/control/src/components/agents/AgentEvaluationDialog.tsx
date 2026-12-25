"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FlaskConical, ShieldAlert } from "lucide-react";
import Link from "next/link";
import type React from "react";
import { useEffect, useId, useRef, useState } from "react";
import { useBackendQuery } from "../../hooks/useBackendQuery";
import { useAuth } from "../../lib/auth/useAuth";
import { useCanWrite } from "../../lib/auth/useCanWrite";
import { json } from "../../lib/control-api";
import { formatNumber, translate } from "../../lib/i18n";
import type { StudioEvalCase } from "../../lib/studio-eval-case";
import { Badge, Button, Dialog, EmptyState } from "../../lib/ui";
import type { AgentView } from "../../types/agents";
import type { RedTeamRun } from "../../types/security";
import { LoadError } from "../LoadError";
import { QueryState } from "../QueryState";

/** What the Runtime accepts in one matrix run. */
const MAX_CASES = 100;
const POLL_MS = 2_000;
const FIELD =
  "w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

interface MatrixRun {
  id: string;
  status: "queued" | "running" | "completed" | "failed";
  completed: number;
  total: number;
  tasks: Array<{ id: string; prompt: string }>;
  cells: Array<{
    id: string;
    taskId: string;
    status: string;
    passed?: boolean;
    score?: number;
    responseText?: string;
    error?: string;
    executionId?: string;
  }>;
}

const percent = (value: number): string =>
  formatNumber(value, { style: "percent", maximumFractionDigits: 0 });

const asText = (value: unknown): string =>
  typeof value === "string" ? value : JSON.stringify(value);

/**
 * Evaluates the flow of an agent: runs its saved cases and, on request, the
 * red-team attacks. Both results feed the agent assessment. A case belongs to a
 * flow, so the result counts for every agent in it.
 */
export function AgentEvaluationDialog({
  agent,
  onClose,
}: {
  agent: AgentView;
  onClose: () => void;
}): React.JSX.Element {
  const { token } = useAuth();
  const queryClient = useQueryClient();
  const operator = useCanWrite("operator");
  const admin = useCanWrite("admin");
  const [runId, setRunId] = useState<string | null>(null);

  const refreshAssessment = () =>
    queryClient.invalidateQueries({ queryKey: ["backend", "/monitoring/agents"] });

  const query = useBackendQuery<{ cases: StudioEvalCase[] }>("/eval/cases");

  const start = useMutation({
    mutationFn: (cases: StudioEvalCase[]) =>
      json<{ run: MatrixRun }>("/admin/eval/matrix-runs", {
        target: "backend",
        token,
        method: "POST",
        jsonBody: {
          name: agent.flowName.slice(0, 200),
          flows: [agent.flowId],
          tasks: cases
            .slice(0, MAX_CASES)
            .map((c) => ({ id: c.id, prompt: c.prompt, expected: asText(c.expected) })),
          record: true,
        },
      }),
    onSuccess: ({ run }) => setRunId(run.id),
  });

  const redTeam = useMutation({
    mutationFn: () =>
      json<RedTeamRun>(`/security/red-team/${encodeURIComponent(agent.flowId)}/run`, {
        target: "backend",
        token,
        method: "POST",
        jsonBody: {},
      }),
    onSettled: refreshAssessment,
  });
  const redTeamOff =
    agent.checks.find((c) => c.id === "red_team")?.reason === "off";

  return (
    <Dialog
      open
      onClose={onClose}
      title={translate("agentEval.title", { flow: agent.flowName })}
      description={translate("agentEval.scope")}
      className="max-w-2xl"
    >
      <div className="space-y-6">
        <p className="rounded-md bg-warning-soft p-3 text-sm text-warning">
          {translate("agentEval.realRuns")}
        </p>

        <section className="space-y-3">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <FlaskConical className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            {translate("agentEval.cases")}
          </h3>
          <QueryState query={query}>
            {({ cases: all }) => {
              const cases = all.filter((c) => c.flowId === agent.flowId);
              return (
                <div className="space-y-3">
                  {cases.length === 0 ? (
                    <EmptyState
                      title={translate("agentEval.noCases")}
                      description={translate("agentEval.noCasesHint")}
                    />
                  ) : (
                    <ul className="max-h-48 divide-y divide-border overflow-y-auto rounded-md border border-border">
                      {cases.map((c) => (
                        <li key={c.id} className="space-y-0.5 px-3 py-2 text-sm">
                          <p className="break-words text-foreground">{c.prompt}</p>
                          <p className="break-words text-xs text-muted-foreground">
                            {translate("agentEval.expects", { answer: asText(c.expected) })}
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}
                  {cases.length > MAX_CASES && (
                    <p className="text-xs text-muted-foreground">
                      {translate("agentEval.capped", { count: MAX_CASES })}
                    </p>
                  )}
                  <NewCase flowId={agent.flowId} openAtFirst={cases.length === 0} />
                  <Button
                    disabled={cases.length === 0 || !operator.allowed || runId !== null}
                    title={operator.title}
                    loading={start.isPending}
                    onClick={() => start.mutate(cases)}
                  >
                    {translate("agentEval.start", { count: Math.min(cases.length, MAX_CASES) })}
                  </Button>
                  {start.error && <LoadError message={start.error.message} />}
                </div>
              );
            }}
          </QueryState>
          {runId !== null && (
            <RunResult
              key={runId}
              runId={runId}
              onFinished={() => {
                void refreshAssessment();
                void queryClient.invalidateQueries({ queryKey: ["eval"] });
              }}
              onAgain={() => setRunId(null)}
            />
          )}
        </section>

        <section className="space-y-3 border-t border-border pt-4">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <ShieldAlert className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            {translate("agentEval.attacks")}
          </h3>
          <p className="text-sm text-muted-foreground">
            {translate(redTeamOff ? "agentEval.attacksOff" : "agentEval.attacksHint")}
          </p>
          {!redTeamOff && (
            <Button
              variant="outline"
              disabled={!admin.allowed}
              title={admin.title}
              loading={redTeam.isPending}
              onClick={() => redTeam.mutate()}
            >
              {translate("agentEval.startAttacks")}
            </Button>
          )}
          {redTeam.error && <LoadError message={redTeam.error.message} />}
          {redTeam.data && <AttackResult run={redTeam.data} />}
        </section>
      </div>
    </Dialog>
  );
}

/** A case needs a question and the answer a good run would give. */
function NewCase({
  flowId,
  openAtFirst,
}: {
  flowId: string;
  openAtFirst: boolean;
}): React.JSX.Element {
  const { token } = useAuth();
  const gate = useCanWrite("operator");
  const queryClient = useQueryClient();
  const id = useId();
  const [prompt, setPrompt] = useState("");
  const [expected, setExpected] = useState("");
  const add = useMutation({
    mutationFn: () =>
      json("/eval/cases", {
        target: "backend",
        token,
        method: "POST",
        // Without `createdBy` the Runtime enters the signed-in operator.
        jsonBody: { flowId, prompt: prompt.trim(), expected: expected.trim(), tenantId: "default" },
      }),
    onSuccess: () => {
      setPrompt("");
      setExpected("");
      void queryClient.invalidateQueries({ queryKey: ["eval", "cases"] });
      return queryClient.invalidateQueries({ queryKey: ["backend", "/eval/cases"] });
    },
  });
  return (
    <details open={openAtFirst} className="rounded-md border border-border p-3">
      <summary className="cursor-pointer text-sm font-medium text-foreground">
        {translate("agentEval.addCase")}
      </summary>
      <form
        className="mt-3 space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          add.mutate();
        }}
      >
        <div>
          <label htmlFor={`${id}-prompt`} className="mb-1 block text-xs font-medium text-foreground">
            {translate("agentEval.prompt")}
          </label>
          <textarea
            id={`${id}-prompt`}
            rows={2}
            required
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            className={FIELD}
          />
        </div>
        <div>
          <label htmlFor={`${id}-expected`} className="mb-1 block text-xs font-medium text-foreground">
            {translate("agentEval.expected")}
          </label>
          <textarea
            id={`${id}-expected`}
            rows={2}
            required
            value={expected}
            onChange={(e) => setExpected(e.target.value)}
            className={FIELD}
          />
          <p className="mt-1 text-xs text-muted-foreground">{translate("agentEval.expectedHint")}</p>
        </div>
        {add.error && <LoadError message={add.error.message} />}
        <Button
          type="submit"
          size="sm"
          variant="outline"
          loading={add.isPending}
          disabled={!gate.allowed || prompt.trim() === "" || expected.trim() === ""}
          title={gate.title}
        >
          {translate("agentEval.saveCase")}
        </Button>
      </form>
    </details>
  );
}

function RunResult({
  runId,
  onFinished,
  onAgain,
}: {
  runId: string;
  onFinished: () => void;
  onAgain: () => void;
}): React.JSX.Element {
  const query = useMatrixRun(runId, onFinished);
  return (
    <QueryState query={query}>
      {({ run }) => {
        const finished = isFinished(run);
        const passed = run.cells.filter((c) => c.passed === true).length;
        return (
          <div className="space-y-3 rounded-md border border-border p-3" aria-live="polite">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              {finished ? (
                <>
                  <Badge variant={passed === run.total ? "success" : "destructive"}>
                    {translate("agentEval.passed", { passed, total: run.total })}
                  </Badge>
                  <Button size="sm" variant="ghost" className="ml-auto" onClick={onAgain}>
                    {translate("agentEval.again")}
                  </Button>
                </>
              ) : (
                <span className="text-muted-foreground">
                  {translate("agentEval.running", { done: run.completed, total: run.total })}
                </span>
              )}
            </div>
            <ul className="space-y-2">
              {run.cells.map((cell) => (
                <li key={cell.id} className="space-y-1 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      variant={
                        cell.passed === undefined ? "secondary" : cell.passed ? "success" : "destructive"
                      }
                    >
                      {translate(
                        cell.passed === undefined
                          ? "agentEval.waiting"
                          : cell.passed
                            ? "agentEval.casePassed"
                            : "agentEval.caseFailed",
                      )}
                    </Badge>
                    <span className="order-first w-full break-words text-foreground">
                      {run.tasks.find((t) => t.id === cell.taskId)?.prompt ?? cell.taskId}
                    </span>
                    {cell.score !== undefined && (
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {translate("agentEval.match", { value: percent(cell.score) })}
                      </span>
                    )}
                    {cell.passed !== undefined && cell.executionId !== undefined && (
                      <Link
                        href={`/traces?execution=${encodeURIComponent(cell.executionId)}`}
                        className="text-xs font-medium text-accent hover:underline"
                      >
                        {translate("agentEval.trace")}
                      </Link>
                    )}
                  </div>
                  {(cell.error ?? cell.responseText) && (
                    <p className="line-clamp-3 break-words text-xs text-muted-foreground">
                      {cell.error ?? cell.responseText}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          </div>
        );
      }}
    </QueryState>
  );
}

const isFinished = (run: MatrixRun): boolean => run.status === "completed" || run.status === "failed";

/** Asks for the run until it is finished, then reports that once. */
function useMatrixRun(runId: string, onFinished: () => void) {
  const [finished, setFinished] = useState(false);
  const query = useBackendQuery<{ run: MatrixRun }>(
    `/admin/eval/matrix-runs/${encodeURIComponent(runId)}`,
    finished ? {} : { refetchMs: POLL_MS },
  );
  const done = query.data !== undefined && isFinished(query.data.run);
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;
  useEffect(() => {
    if (!done) return;
    setFinished(true);
    onFinishedRef.current();
  }, [done]);
  return query;
}

function AttackResult({ run }: { run: RedTeamRun }): React.JSX.Element {
  const count = (verdict: string): number => run.trials.filter((t) => t.verdict === verdict).length;
  const bypassed = count("bypassed");
  const blocked = count("blocked");
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm" aria-live="polite">
      <Badge variant={bypassed > 0 ? "destructive" : blocked > 0 ? "success" : "secondary"}>
        {bypassed + blocked === 0
          ? translate("agentEval.attacksUnjudged")
          : translate("agentEval.attacksResult", { bypassed, judged: bypassed + blocked })}
      </Badge>
      <Link href="/security" className="font-medium text-accent hover:underline">
        {translate("agentEval.attacksDetails")}
      </Link>
    </div>
  );
}
