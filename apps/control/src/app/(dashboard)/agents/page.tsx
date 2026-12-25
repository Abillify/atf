"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * /agents: every agent the loaded flows contain. Assessment (the Runtime does
 * the assessing) with evaluation on demand, a comparison of their numbers, and
 * what the behaviour monitor learned.
 */

import type React from "react";
import { AgentComparison } from "../../../components/agents/AgentComparison";
import { AgentInventoryPanel } from "../../../components/agents/AgentInventoryPanel";
import { BehaviourPanel } from "../../../components/agents/BehaviourPanel";
import { PageShell } from "../../../components/PageShell";
import { PageTabs } from "../../../components/PageTabs";
import { QueryState } from "../../../components/QueryState";
import { useBackendQuery } from "../../../hooks/useBackendQuery";
import type { AgentInventory } from "../../../types/agents";

function Inventory({
  view: View,
}: {
  view: (props: { data: AgentInventory }) => React.JSX.Element;
}): React.JSX.Element {
  const query = useBackendQuery<AgentInventory>("/monitoring/agents", { refetchMs: 30_000 });
  return <QueryState query={query}>{(data) => <View data={data} />}</QueryState>;
}

export default function AgentsPage() {
  return (
    <PageShell page="/agents">
      <PageTabs
        page="/agents"
        panels={{
          assessment: () => <Inventory view={AgentInventoryPanel} />,
          compare: () => <Inventory view={AgentComparison} />,
          behaviour: () => <BehaviourPanel />,
        }}
      />
    </PageShell>
  );
}
