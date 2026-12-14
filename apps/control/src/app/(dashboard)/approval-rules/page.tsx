"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * /approval-rules — Effective approval rule per tool (ADR 0060 point 7,
 * WS05-T24). Read-only: operators see which rule a tool call is decided
 * under before approving anything.
 */

import dynamic from "next/dynamic";
import { useAuth } from "../../../lib/auth/useAuth";
import { useApprovalRules } from "../../../hooks/useApprovalRules";

// Heavy panel — loaded client-side only (Req. 12.3).
const ApprovalRulesPanel = dynamic(
  () =>
    import("../../../components/ApprovalRulesPanel").then(
      (m) => m.ApprovalRulesPanel,
    ),
  { ssr: false },
);

export default function ApprovalRulesPage() {
  const { token, ready } = useAuth();
  const tokenOpt = token ?? undefined;

  const { report, isLoading, error, available } = useApprovalRules({
    enabled: ready,
    ...(tokenOpt !== undefined ? { token: tokenOpt } : {}),
  });

  return (
    <div className="mx-auto w-full max-w-screen-2xl p-4 sm:p-6">
      <ApprovalRulesPanel
        report={report}
        isLoading={isLoading}
        error={error}
        available={available}
      />
    </div>
  );
}
