"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * /jobs — Async/batch job status lookup route.
 */

import dynamic from "next/dynamic";
import { useAuth } from "../../../lib/auth/useAuth";
import { PageShell } from "../../../components/PageShell";

const JobsPanel = dynamic(
  () => import("../../../components/JobsPanel").then((m) => m.JobsPanel),
  { ssr: false },
);

export default function JobsPage() {
  const { token, ready, isAuthenticated } = useAuth();

  return (
    <PageShell page="/jobs">
      <JobsPanel token={token} ready={ready} authenticated={isAuthenticated} />
    </PageShell>
  );
}
