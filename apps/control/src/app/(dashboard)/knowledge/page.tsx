"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * /knowledge — Knowledge base route (ADR 0037).
 *
 * Read-only view of one tenant's knowledge base through the Runtime
 * (`GET /monitoring/knowledge/*`, permission `knowledge:read`): Search
 * collections, the documents, folders and summaries of a selected collection,
 * Extract jobs with one job's details, and recent ingest and search
 * statistics. Control never calls Search or Extract itself; every read is
 * scoped to one tenant and audited by the Runtime as `knowledge.read`. The
 * page needs the operator role, like `knowledge:read` in the Runtime.
 */
import dynamic from "next/dynamic";
import { useState } from "react";
import { PageShell } from "../../../components/PageShell";
import {
  KNOWLEDGE_TABS,
  useKnowledgeCollections,
  useKnowledgeDocuments,
  useKnowledgeJob,
  useKnowledgeJobs,
  useKnowledgeStats,
  useKnowledgeSummaries,
} from "../../../hooks/useKnowledge";
import { useTabParam } from "../../../hooks/useTabParam";
import { RequireRole } from "../../../lib/auth/RequireRole";
import { translate } from "../../../lib/i18n";
import { EmptyState } from "../../../lib/ui";
// Knowledge tables — loaded client-side only, like the other monitoring pages.
const KnowledgePanel = dynamic(
  () => import("../../../components/KnowledgePanel").then((m) => m.KnowledgePanel),
  { ssr: false },
);
/** Documents per page; Search accepts up to 1000. */
const PAGE_SIZE = 50;
export default function KnowledgePage() {
  return (
    <PageShell page="/knowledge">
      <RequireRole
        minRole="operator"
        fallback={<EmptyState title={translate("knowledgePanel.needsOperator")} />}
      >
        <KnowledgeBrowser />
      </RequireRole>
    </PageShell>
  );
}
function KnowledgeBrowser() {
  const [tab, setTab] = useTabParam(KNOWLEDGE_TABS);
  const [tenantId, setTenantId] = useState("");
  const [collection, setCollection] = useState<string | null>(null);
  const [pathPrefix, setPathPrefix] = useState("");
  const [offset, setOffset] = useState(0);
  const [jobId, setJobId] = useState<string | null>(null);
  const collections = useKnowledgeCollections({
    tenantId,
    enabled: tab === "collections" || tab === "documents",
  });
  const documentsOptions = {
    tenantId,
    collection,
    pathPrefix,
    enabled: tab === "documents",
  };
  const documents = useKnowledgeDocuments({ ...documentsOptions, limit: PAGE_SIZE, offset });
  const summaries = useKnowledgeSummaries({ ...documentsOptions, limit: PAGE_SIZE });
  const jobs = useKnowledgeJobs({ tenantId, limit: PAGE_SIZE, enabled: tab === "jobs" });
  const job = useKnowledgeJob({ tenantId, jobId, enabled: tab === "jobs" });
  const stats = useKnowledgeStats({ tenantId, limit: PAGE_SIZE, enabled: tab === "stats" });
  return (
    <KnowledgePanel
      tab={tab}
      onTabChange={setTab}
      tenantId={tenantId}
      onTenantChange={(next) => {
        // Another tenant has other collections and jobs.
        setTenantId(next);
        setCollection(null);
        setPathPrefix("");
        setOffset(0);
        setJobId(null);
      }}
      collections={collections}
      collection={collection}
      onSelectCollection={(next) => {
        setCollection(next);
        setPathPrefix("");
        setOffset(0);
        setTab("documents");
      }}
      documents={documents}
      summaries={summaries}
      pathPrefix={pathPrefix}
      onPathPrefixChange={(next) => {
        setPathPrefix(next);
        setOffset(0);
      }}
      pageSize={PAGE_SIZE}
      offset={offset}
      onOffsetChange={setOffset}
      jobs={jobs}
      jobId={jobId}
      onSelectJob={setJobId}
      job={job}
      stats={stats}
    />
  );
}
