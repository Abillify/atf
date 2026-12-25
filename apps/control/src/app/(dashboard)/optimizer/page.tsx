"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * /optimizer — improving flows (Req. 9.1, 9.2, 9.3, 12.3): optimizer variants,
 * the cost and quality targets they are measured against, and the autopilot that
 * runs red team, optimizer and canary as one loop.
 */

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { useAuth } from "../../../lib/auth/useAuth";
import { useOptimizer } from "../../../hooks/useOptimizer";
import { useFlows } from "../../../hooks/useFlows";
import { SloPanel } from "../../../components/SloPanel";
import { PageShell } from "../../../components/PageShell";
import { PageTabs } from "../../../components/PageTabs";
import { translate } from "../../../lib/i18n";

// Heavy panel — loaded client-side only (Req. 12.3).
const OptimizerPanel = dynamic(
  () =>
    import("../../../components/OptimizerPanel").then((m) => m.OptimizerPanel),
  { ssr: false },
);

const AutopilotPanel = dynamic(
  () =>
    import("../../../components/AutopilotPanel").then((m) => m.AutopilotPanel),
  { ssr: false },
);

export default function OptimizerPage() {
  const { token, ready } = useAuth();
  const tokenOpt = token ?? undefined;

  const { flows } = useFlows({
    enabled: ready,
    ...(tokenOpt !== undefined ? { token: tokenOpt } : {}),
  });

  const [optimizerFlowId, setOptimizerFlowId] = useState<string>("");

  // Deep-link support: /optimizer?flow=<id> preselects a flow (e.g. after
  // "Create variant" from the History trace-analysis panel starts a run).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const flow = new URLSearchParams(window.location.search).get("flow");
    if (flow !== null && flow !== "") setOptimizerFlowId(flow);
  }, []);

  const optimizer = useOptimizer({
    enabled: ready,
    ...(optimizerFlowId !== "" ? { flowId: optimizerFlowId } : {}),
    ...(tokenOpt !== undefined ? { token: tokenOpt } : {}),
  });

  const flowOptions = flows.map((f) => ({ id: f.id, name: f.name }));

  return (
    <PageShell page="/optimizer">
      <PageTabs
        page="/optimizer"
        panels={{
          variants: () => (
            <OptimizerPanel
              flows={flowOptions}
              selectedFlowId={optimizerFlowId}
              onSelectFlow={setOptimizerFlowId}
              runs={optimizer.runs}
              isLoading={optimizer.isLoading}
              error={optimizer.error}
              isTriggering={optimizer.isTriggering}
              onRun={(flowId, options) => void optimizer.run(flowId, options)}
              onPromote={(runId, label) => void optimizer.promote(runId, label)}
            />
          ),
          slo: () => <SloPanel />,
          autopilot: () => (
            <>
              <div>
                <h2 className="text-base font-semibold text-foreground">
                  {translate("autopilot.continuousSafetyQualityAutopilot")}
                </h2>
                <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
                  {translate("autopilot.closedFeedbackLoopRedTeam")}
                </p>
              </div>
              <AutopilotPanel limit={30} flows={flowOptions} hideHeading />
            </>
          ),
        }}
      />
    </PageShell>
  );
}
