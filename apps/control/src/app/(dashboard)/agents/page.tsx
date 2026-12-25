"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * /agents: every agent the loaded flows contain, with its limits, tools, recent
 * runs and an assessment. The Runtime does the assessing.
 */

import { AgentInventoryPanel } from "../../../components/agents/AgentInventoryPanel";
import { PageShell } from "../../../components/PageShell";
import { QueryState } from "../../../components/QueryState";
import { useBackendQuery } from "../../../hooks/useBackendQuery";
import type { AgentInventory } from "../../../types/agents";

export default function AgentsPage() {
  const query = useBackendQuery<AgentInventory>("/monitoring/agents", { refetchMs: 30_000 });
  return (
    <PageShell page="/agents">
      <QueryState query={query}>{(data) => <AgentInventoryPanel data={data} />}</QueryState>
    </PageShell>
  );
}
