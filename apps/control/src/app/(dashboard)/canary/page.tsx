"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * /canary — how new versions prove themselves on live traffic: canary rollouts,
 * A/B experiments and shadow runs (Req. 9.1, 9.2, 9.3, 12.3).
 */

import dynamic from "next/dynamic";
import type React from "react";
import { ExperimentsPanel } from "../../../components/ExperimentsPanel";
import { PageShell } from "../../../components/PageShell";
import { PageTabs } from "../../../components/PageTabs";
import { useCanary } from "../../../hooks/useCanary";
import { useAuth } from "../../../lib/auth/useAuth";

// Heavy panels — loaded client-side only (Req. 12.3).
const CanaryPanel = dynamic(
  () => import("../../../components/CanaryPanel").then((m) => m.CanaryPanel),
  { ssr: false },
);
const ShadowPanel = dynamic(
  () => import("../../../components/ShadowPanel").then((m) => m.ShadowPanel),
  { ssr: false },
);

function Canary(): React.JSX.Element {
  const { token, ready } = useAuth();
  const { deployments, error } = useCanary({ enabled: ready, ...(token ? { token } : {}) });
  return <CanaryPanel deployments={deployments} error={error} />;
}

export default function CanaryPage() {
  return (
    <PageShell page="/canary">
      <PageTabs
        page="/canary"
        panels={{
          canary: () => <Canary />,
          experiments: () => <ExperimentsPanel />,
          shadow: () => <ShadowPanel />,
        }}
      />
    </PageShell>
  );
}
