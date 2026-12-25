"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * /eval: the saved test cases of all flows, and the runs that check flows
 * against them. The same cases are used by the evaluation of an agent
 * (/agents) and can be created from a run in Studio or from user feedback.
 */

import { ClipboardCheck, Plus } from "lucide-react";
import type React from "react";
import { useMemo, useState } from "react";
import { EvalRunsPanel } from "../../../components/EvalRunsPanel";
import { EvalCaseForm } from "../../../components/eval/EvalCaseForm";
import { EvalCaseList } from "../../../components/eval/EvalCaseList";
import { FlowPicker } from "../../../components/FlowPicker";
import { PageShell } from "../../../components/PageShell";
import { PageTabs } from "../../../components/PageTabs";
import { QueryState } from "../../../components/QueryState";
import { useEvalCases } from "../../../hooks/useEval";
import { useFlows } from "../../../hooks/useFlows";
import { useAuth } from "../../../lib/auth/useAuth";
import { useCanWrite } from "../../../lib/auth/useCanWrite";
import { translate } from "../../../lib/i18n";
import { Button, Dialog, EmptyState } from "../../../lib/ui";
import type { EvalCase } from "../../../types/eval";

function EvalCasesPanel(): React.JSX.Element {
  const gate = useCanWrite("operator");
  const query = useEvalCases();
  const [adding, setAdding] = useState(false);
  return (
    <section className="space-y-4">
      <QueryState query={query}>
        {(cases) => (
          <>
            {cases.length === 0 ? (
              <EmptyState
                icon={ClipboardCheck}
                title={translate("eval.empty")}
                description={translate("eval.emptyHint")}
                action={
                  <Button disabled={!gate.allowed} title={gate.title} onClick={() => setAdding(true)}>
                    {translate("agentEval.addCase")}
                  </Button>
                }
              />
            ) : (
              <FilteredCases
                cases={cases}
                action={
                  <Button disabled={!gate.allowed} title={gate.title} onClick={() => setAdding(true)}>
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    {translate("agentEval.addCase")}
                  </Button>
                }
              />
            )}
          </>
        )}
      </QueryState>
      {adding && <NewCaseDialog onClose={() => setAdding(false)} />}
    </section>
  );
}

function FilteredCases({ cases, action }: { cases: EvalCase[]; action: React.ReactNode }): React.JSX.Element {
  const [search, setSearch] = useState("");
  const [flow, setFlow] = useState("");
  const flows = useMemo(
    () => [...new Set(cases.map((c) => c.flowId))].sort().map((id) => ({ id, name: id })),
    [cases],
  );
  const needle = search.trim().toLowerCase();
  const shown = cases.filter(
    (c) =>
      (flow === "" || c.flowId === flow) &&
      [c.prompt, c.flowId, c.createdBy].some((s) => s.toLowerCase().includes(needle)),
  );
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={translate("eval.search")}
          aria-label={translate("eval.search")}
          className="h-9 w-full rounded-md border border-border bg-card px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-72"
        />
        <FlowPicker
          flows={flows}
          value={flow}
          onChange={setFlow}
          emptyOption={translate("eval.allFlows")}
          placeholder={translate("eval.allFlows")}
          ariaLabel={translate("eval.flow")}
          className="w-full sm:w-64"
        />
        <div className="sm:ml-auto">{action}</div>
      </div>
      {shown.length === 0 ? (
        <EmptyState title={translate("eval.noMatch")} />
      ) : (
        <EvalCaseList cases={shown} showFlow />
      )}
    </>
  );
}

function NewCaseDialog({ onClose }: { onClose: () => void }): React.JSX.Element {
  const { token, ready, isAuthenticated } = useAuth();
  const { flows } = useFlows({ token: token ?? undefined, enabled: ready && isAuthenticated });
  const [flow, setFlow] = useState("");
  return (
    <Dialog open onClose={onClose} title={translate("agentEval.addCase")} className="max-w-2xl">
      <div className="space-y-4">
        <FlowPicker
          flows={flows}
          value={flow}
          onChange={setFlow}
          ariaLabel={translate("eval.flow")}
          className="w-full"
        />
        <EvalCaseForm flowId={flow} onSaved={onClose} />
      </div>
    </Dialog>
  );
}

export default function EvalPage() {
  return (
    <PageShell page="/eval">
      <PageTabs page="/eval" panels={{ cases: () => <EvalCasesPanel />, runs: () => <EvalRunsPanel /> }} />
    </PageShell>
  );
}
