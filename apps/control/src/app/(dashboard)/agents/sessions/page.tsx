"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** /agents/sessions: sessions of external coding agents (ADR 0049). */

import { Terminal } from "lucide-react";
import { AgentSessionsPanel, SESSIONS_PATH } from "../../../../components/agents/AgentSessionsPanel";
import { PageShell } from "../../../../components/PageShell";
import { QueryState } from "../../../../components/QueryState";
import { isNotServed, useBackendQuery } from "../../../../hooks/useBackendQuery";
import { translate } from "../../../../lib/i18n";
import { EmptyState } from "../../../../lib/ui";
import type { AgentSessionList } from "../../../../types/agents";

export default function AgentSessionsPage() {
  const query = useBackendQuery<AgentSessionList>(SESSIONS_PATH, { refetchMs: 5_000 });
  return (
    <PageShell page="/agents/sessions">
      {isNotServed(query.error) ? (
        <EmptyState
          icon={Terminal}
          title={translate("agentSessions.off")}
          description={translate("agentSessions.offHint")}
        />
      ) : (
        <QueryState query={query}>{(data) => <AgentSessionsPanel data={data} />}</QueryState>
      )}
    </PageShell>
  );
}
