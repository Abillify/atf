"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * /flows — everything about the served flows in one place (Req. 9.9): registry
 * (editing happens in /studio), health (load failures, digests, last eval), the
 * models clients call them by, version diff and release check.
 */

import dynamic from "next/dynamic";
import type React from "react";
import { PageShell } from "../../../components/PageShell";
import { PageTabs } from "../../../components/PageTabs";
import { useFlowHealth } from "../../../hooks/useFlowHealth";
import { useAuth } from "../../../lib/auth/useAuth";

// Heavy panels — loaded client-side only, when their tab opens (Req. 12.3).
const FlowsTab = dynamic(() => import("../../../components/FlowsTab").then((m) => m.FlowsTab), { ssr: false });
const FlowHealthPanel = dynamic(
  () => import("../../../components/FlowHealthPanel").then((m) => m.FlowHealthPanel),
  { ssr: false },
);
const ModelCatalogPanel = dynamic(
  () => import("../../../components/ModelCatalogPanel").then((m) => m.ModelCatalogPanel),
  { ssr: false },
);
const FlowDiffTab = dynamic(
  () => import("../../../components/FlowDiffTab").then((m) => m.FlowDiffTab),
  { ssr: false },
);
const FlowReleasePanel = dynamic(
  () => import("../../../components/FlowReleasePanel").then((m) => m.FlowReleasePanel),
  { ssr: false },
);

function FlowHealth(): React.JSX.Element {
  const { token, ready } = useAuth();
  return (
    <FlowHealthPanel {...useFlowHealth({ enabled: ready, ...(token ? { token } : {}) })} />
  );
}

export default function FlowsPage() {
  const { token, ready } = useAuth();
  return (
    <PageShell page="/flows">
      <PageTabs
        page="/flows"
        panels={{
          registry: () => <FlowsTab enabled={ready} {...(token ? { token } : {})} />,
          health: () => <FlowHealth />,
          models: () => <ModelCatalogPanel />,
          diff: () => <FlowDiffTab />,
          release: () => <FlowReleasePanel />,
        }}
      />
    </PageShell>
  );
}
