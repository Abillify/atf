"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * /cost — Cost & Tokens route (Req. 9.1, 9.2, 9.3, 12.3).
 *
 * Two tabs: "Spend & Tokens" (the existing CostPanel — past/current spend)
 * and "FinOps Forecast" (budget burn-rate projection + CO2/ESG accounting —
 * the forward-looking and sustainability counterpart).
 */

import dynamic from "next/dynamic";
import { useAuth } from "../../../lib/auth/useAuth";
import { useMetrics } from "../../../hooks/useMetrics";
import { PageTabs } from "../../../components/PageTabs";
import { PageShell } from "../../../components/PageShell";

// Heavy chart panel — loaded client-side only (Req. 12.3).
const CostPanel = dynamic(
  () => import("../../../components/CostPanel").then((m) => m.CostPanel),
  { ssr: false },
);
const FinOpsPanel = dynamic(
  () => import("../../../components/FinOpsPanel").then((m) => m.FinOpsPanel),
  { ssr: false },
);

export default function CostPage() {
  const { token, ready } = useAuth();
  const tokenOpt = token ?? undefined;

  const { summary } = useMetrics({
    enabled: ready,
    ...(tokenOpt !== undefined ? { token: tokenOpt } : {}),
  });

  return (
    <PageShell page="/cost">
      <PageTabs
        page="/cost"
        panels={{ spend: () => <CostPanel summary={summary} />, finops: () => <FinOpsPanel /> }}
      />
    </PageShell>
  );
}
