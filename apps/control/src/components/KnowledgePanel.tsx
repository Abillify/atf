"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Knowledge panel — read-only view of one tenant's knowledge base (ADR 0037).
 *
 * Renders what the Runtime proxies from Search and Extract under
 * `GET /monitoring/knowledge/*`: collections, the documents, folders and
 * summaries of a selected collection, extraction jobs with one job's details,
 * and recent ingest and search statistics. Metadata only: no document
 * content and no write action. Queries, tab and selection are owned by the
 * page; the panel stays presentational.
 */

import { Fragment, useState } from "react";
import type React from "react";
import { Library } from "lucide-react";
import { KNOWLEDGE_TABS, type KnowledgeTab } from "../hooks/useKnowledge";
import { ControlApiError } from "../lib/control-api";
import { formatDateTime, formatNumber, translate } from "../lib/i18n";
import {
  Badge,
  Button,
  EmptyState,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  type BadgeVariant,
} from "../lib/ui";
import type {
  KnowledgeCollectionsResponse,
  KnowledgeDocumentsResponse,
  KnowledgeJob,
  KnowledgeJobResponse,
  KnowledgeJobStatus,
  KnowledgeJobsResponse,
  KnowledgeStatsResponse,
  KnowledgeSummariesResponse,
} from "../types/knowledge";
import { LoadError } from "./LoadError";

/** The part of a query result the panel reads; a TanStack query result fits. */
export interface KnowledgeQueryView<T> {
  data: T | undefined;
  error: Error | null;
  refetch?: () => unknown;
}

export interface KnowledgePanelProps {
  tab: KnowledgeTab;
  onTabChange: (tab: string) => void;
  /** Applied tenant; empty reads the tenant of the operator identity. */
  tenantId: string;
  onTenantChange: (tenantId: string) => void;
  collections: KnowledgeQueryView<KnowledgeCollectionsResponse>;
  /** Collection whose documents and summaries are shown. */
  collection: string | null;
  onSelectCollection: (collection: string) => void;
  documents: KnowledgeQueryView<KnowledgeDocumentsResponse>;
  summaries: KnowledgeQueryView<KnowledgeSummariesResponse>;
  pathPrefix: string;
  onPathPrefixChange: (pathPrefix: string) => void;
  /** Page size and start of the document list. */
  pageSize: number;
  offset: number;
  onOffsetChange: (offset: number) => void;
  jobs: KnowledgeQueryView<KnowledgeJobsResponse>;
  jobId: string | null;
  onSelectJob: (jobId: string | null) => void;
  job: KnowledgeQueryView<KnowledgeJobResponse>;
  stats: KnowledgeQueryView<KnowledgeStatsResponse>;
}

/** The Runtime's 503 names the missing variable when the view is not set up. */
const NOT_CONFIGURED = /KNOWLEDGE_SEARCH_URL|KNOWLEDGE_EXTRACT_URL|TRANSACTION_SIGNING_KEY/;
/** The Runtime's 400 when the identity has no tenant and none was entered. */
const TENANT_REQUIRED = "tenant_id is required";

const FIELD =
  "h-9 w-full rounded-md border border-border bg-card px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-56";

const TAB_LABEL_KEY: Record<
  KnowledgeTab,
  | "knowledgePanel.tab.collections"
  | "knowledgePanel.tab.documents"
  | "knowledgePanel.tab.jobs"
  | "knowledgePanel.tab.stats"
> = {
  collections: "knowledgePanel.tab.collections",
  documents: "knowledgePanel.tab.documents",
  jobs: "knowledgePanel.tab.jobs",
  stats: "knowledgePanel.tab.stats",
};

const JOB_STATUS_BADGE: Record<KnowledgeJobStatus, BadgeVariant> = {
  queued: "secondary",
  preparing: "default",
  processing: "default",
  emitting: "default",
  committing: "default",
  completed: "success",
  failed: "destructive",
  paused: "warning",
  cancelled: "outline",
};

const JOB_STATUS_LABEL_KEY: Record<
  KnowledgeJobStatus,
  | "knowledgePanel.status.queued"
  | "knowledgePanel.status.preparing"
  | "knowledgePanel.status.processing"
  | "knowledgePanel.status.emitting"
  | "knowledgePanel.status.committing"
  | "knowledgePanel.status.completed"
  | "knowledgePanel.status.failed"
  | "knowledgePanel.status.paused"
  | "knowledgePanel.status.cancelled"
> = {
  queued: "knowledgePanel.status.queued",
  preparing: "knowledgePanel.status.preparing",
  processing: "knowledgePanel.status.processing",
  emitting: "knowledgePanel.status.emitting",
  committing: "knowledgePanel.status.committing",
  completed: "knowledgePanel.status.completed",
  failed: "knowledgePanel.status.failed",
  paused: "knowledgePanel.status.paused",
  cancelled: "knowledgePanel.status.cancelled",
};

function errorKind(error: Error | null): "notConfigured" | "tenantRequired" | "other" | null {
  if (error === null) return null;
  if (error instanceof ControlApiError) {
    if (error.status === 503 && NOT_CONFIGURED.test(error.message)) return "notConfigured";
    if (error.status === 400 && error.message.startsWith(TENANT_REQUIRED)) return "tenantRequired";
  }
  return "other";
}

/**
 * Loading, error and data of one query. A view that is not set up and a
 * missing tenant are states the operator can act on, not load errors.
 */
function KnowledgeQuery<T>({
  query,
  children,
}: {
  query: KnowledgeQueryView<T>;
  children: (data: T) => React.ReactNode;
}): React.JSX.Element {
  const kind = errorKind(query.error);
  if (kind === "notConfigured") {
    return (
      <EmptyState
        icon={Library}
        title={translate("knowledgePanel.notConfigured")}
        description={query.error?.message}
      />
    );
  }
  if (kind === "tenantRequired") {
    return (
      <EmptyState
        icon={Library}
        title={translate("knowledgePanel.tenantRequired")}
        description={translate("knowledgePanel.tenantRequiredHint")}
      />
    );
  }
  const { refetch } = query;
  return (
    <>
      {query.error && (
        <LoadError
          message={query.error.message}
          {...(refetch !== undefined ? { onRetry: () => void refetch() } : {})}
        />
      )}
      {query.data !== undefined
        ? children(query.data)
        : !query.error && (
            <div
              role="status"
              aria-busy="true"
              aria-label={translate("queryState.loading")}
              className="space-y-3"
            >
              <Skeleton height="h-20" />
            </div>
          )}
    </>
  );
}

function TenantForm({
  tenantId,
  onTenantChange,
}: Pick<KnowledgePanelProps, "tenantId" | "onTenantChange">): React.JSX.Element {
  const [draft, setDraft] = useState(tenantId);
  return (
    <form
      className="flex flex-wrap items-end gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        onTenantChange(draft.trim());
      }}
    >
      <label className="block w-full space-y-1 text-xs font-medium text-muted-foreground sm:w-auto">
        <span className="block">{translate("knowledgePanel.tenantLabel")}</span>
        <input
          className={FIELD}
          value={draft}
          placeholder={translate("knowledgePanel.tenantPlaceholder")}
          aria-describedby="knowledge-tenant-hint"
          onChange={(e) => setDraft(e.target.value)}
        />
      </label>
      <Button type="submit" variant="secondary">
        {translate("knowledgePanel.apply")}
      </Button>
      <p id="knowledge-tenant-hint" className="w-full text-xs text-muted-foreground">
        {translate("knowledgePanel.tenantHint")}
      </p>
    </form>
  );
}

function CollectionsTab({
  collections,
  collection,
  onSelectCollection,
}: Pick<
  KnowledgePanelProps,
  "collections" | "collection" | "onSelectCollection"
>): React.JSX.Element {
  return (
    <KnowledgeQuery query={collections}>
      {(data) =>
        data.collections.length === 0 ? (
          <EmptyState icon={Library} title={translate("knowledgePanel.noCollections")} />
        ) : (
          <div className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
            <Table
              caption={translate("knowledgePanel.collectionsCaption", { tenant: data.tenantId })}
            >
              <TableHead>
                <TableRow>
                  <TableHeaderCell>{translate("knowledgePanel.colCollection")}</TableHeaderCell>
                  <TableHeaderCell>{translate("knowledgePanel.colDocuments")}</TableHeaderCell>
                  <TableHeaderCell>{translate("knowledgePanel.colChunks")}</TableHeaderCell>
                  <TableHeaderCell>{translate("knowledgePanel.colCreated")}</TableHeaderCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {data.collections.map((c) => (
                  <TableRow
                    key={c.collection}
                    className={c.collection === collection ? "bg-muted/50" : ""}
                  >
                    <TableCell>
                      <button
                        type="button"
                        className="font-mono text-xs text-accent underline hover:no-underline"
                        aria-label={translate("knowledgePanel.openCollection", {
                          name: c.collection,
                        })}
                        onClick={() => onSelectCollection(c.collection)}
                      >
                        {c.collection}
                      </button>
                    </TableCell>
                    <TableCell>{formatNumber(c.totalDocs)}</TableCell>
                    <TableCell>{formatNumber(c.totalChunks)}</TableCell>
                    <TableCell className="whitespace-nowrap">{formatDateTime(c.created)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )
      }
    </KnowledgeQuery>
  );
}

function DocumentsTab({
  collections,
  collection,
  onSelectCollection,
  documents,
  summaries,
  pathPrefix,
  onPathPrefixChange,
  pageSize,
  offset,
  onOffsetChange,
}: Pick<
  KnowledgePanelProps,
  | "collections"
  | "collection"
  | "onSelectCollection"
  | "documents"
  | "summaries"
  | "pathPrefix"
  | "onPathPrefixChange"
  | "pageSize"
  | "offset"
  | "onOffsetChange"
>): React.JSX.Element {
  const [prefixDraft, setPrefixDraft] = useState(pathPrefix);
  const names = collections.data?.collections.map((c) => c.collection) ?? [];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <label className="block w-full space-y-1 text-xs font-medium text-muted-foreground sm:w-auto">
          <span className="block">{translate("knowledgePanel.colCollection")}</span>
          <select
            className={FIELD}
            value={collection ?? ""}
            onChange={(e) => {
              if (e.target.value !== "") onSelectCollection(e.target.value);
            }}
          >
            <option value="">{translate("knowledgePanel.pickCollection")}</option>
            {names.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            onPathPrefixChange(prefixDraft.trim());
          }}
        >
          <label className="block w-full space-y-1 text-xs font-medium text-muted-foreground sm:w-auto">
            <span className="block">{translate("knowledgePanel.pathPrefixLabel")}</span>
            <input
              className={FIELD}
              value={prefixDraft}
              placeholder={translate("knowledgePanel.pathPrefixPlaceholder")}
              onChange={(e) => setPrefixDraft(e.target.value)}
            />
          </label>
          <Button type="submit" variant="secondary">
            {translate("knowledgePanel.apply")}
          </Button>
        </form>
      </div>
      {collection === null ? (
        <EmptyState icon={Library} title={translate("knowledgePanel.selectCollection")} />
      ) : (
        <>
          <KnowledgeQuery query={documents}>
            {(data) => (
              <div className="space-y-4">
                {data.folders.length > 0 && (
                  <div className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
                    <Table caption={translate("knowledgePanel.foldersCaption", { name: collection })}>
                      <TableHead>
                        <TableRow>
                          <TableHeaderCell>{translate("knowledgePanel.colFolder")}</TableHeaderCell>
                          <TableHeaderCell>{translate("knowledgePanel.colDocuments")}</TableHeaderCell>
                          <TableHeaderCell>{translate("knowledgePanel.colChunks")}</TableHeaderCell>
                        </TableRow>
                      </TableHead>
                      <TableBody>
                        {data.folders.map((f) => (
                          <TableRow key={f.path}>
                            <TableCell>
                              <button
                                type="button"
                                className="break-all font-mono text-xs text-accent underline hover:no-underline"
                                aria-label={translate("knowledgePanel.openFolder", { path: f.path })}
                                onClick={() => {
                                  setPrefixDraft(f.path);
                                  onPathPrefixChange(f.path);
                                }}
                              >
                                {f.path}
                              </button>
                            </TableCell>
                            <TableCell>{formatNumber(f.documents)}</TableCell>
                            <TableCell>{formatNumber(f.chunks)}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
                {data.documents.length === 0 ? (
                  <EmptyState icon={Library} title={translate("knowledgePanel.noDocuments")} />
                ) : (
                  <div className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
                    <Table caption={translate("knowledgePanel.documentsCaption", { name: collection })}>
                      <TableHead>
                        <TableRow>
                          <TableHeaderCell>{translate("knowledgePanel.colReference")}</TableHeaderCell>
                          <TableHeaderCell>{translate("knowledgePanel.colChunks")}</TableHeaderCell>
                          <TableHeaderCell>{translate("knowledgePanel.colSize")}</TableHeaderCell>
                          <TableHeaderCell>{translate("knowledgePanel.colModified")}</TableHeaderCell>
                        </TableRow>
                      </TableHead>
                      <TableBody>
                        {data.documents.map((d) => (
                          <TableRow key={d.reference}>
                            <TableCell>
                              <span className="block break-all font-mono text-xs">{d.reference}</span>
                              {d.title !== null && d.title !== d.reference && (
                                <span className="block text-xs text-muted-foreground">{d.title}</span>
                              )}
                            </TableCell>
                            <TableCell>{formatNumber(d.chunks)}</TableCell>
                            <TableCell>{formatNumber(d.size)}</TableCell>
                            <TableCell className="whitespace-nowrap">{formatDateTime(d.modified)}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                  <span>
                    {translate("knowledgePanel.range", {
                      from: formatNumber(data.documents.length === 0 ? 0 : offset + 1),
                      to: formatNumber(offset + data.documents.length),
                      total: formatNumber(data.total),
                    })}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={offset === 0}
                    onClick={() => onOffsetChange(Math.max(0, offset - pageSize))}
                  >
                    {translate("knowledgePanel.previous")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={offset + data.documents.length >= data.total}
                    onClick={() => onOffsetChange(offset + pageSize)}
                  >
                    {translate("knowledgePanel.next")}
                  </Button>
                </div>
              </div>
            )}
          </KnowledgeQuery>
          <section className="space-y-2">
            <h2 className="text-sm font-semibold text-foreground">
              {translate("knowledgePanel.summaries")}
            </h2>
            <KnowledgeQuery query={summaries}>
              {(data) =>
                data.summaries.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {translate("knowledgePanel.noSummaries")}
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {data.summaries.map((s) => (
                      <li
                        key={s.reference}
                        className="rounded-lg border border-border bg-card p-3 text-sm"
                      >
                        <span className="block break-all font-mono text-xs text-foreground">
                          {s.title ?? s.reference}
                        </span>
                        <span className="block text-muted-foreground">
                          {s.summary ?? translate("knowledgePanel.noSummaryText")}
                        </span>
                      </li>
                    ))}
                  </ul>
                )
              }
            </KnowledgeQuery>
          </section>
        </>
      )}
    </div>
  );
}

function JobDetails({
  job,
  onClose,
}: {
  job: KnowledgeQueryView<KnowledgeJobResponse>;
  onClose: () => void;
}): React.JSX.Element {
  return (
    <section
      aria-label={translate("knowledgePanel.jobDetails")}
      className="space-y-3 rounded-lg border border-border bg-card p-4"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-foreground">
          {translate("knowledgePanel.jobDetails")}
        </h2>
        <Button size="sm" variant="ghost" onClick={onClose}>
          {translate("knowledgePanel.close")}
        </Button>
      </div>
      <KnowledgeQuery query={job}>
        {({ job: j }) => (
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-xs sm:grid-cols-[max-content_1fr]">
            <dt className="text-muted-foreground">{translate("knowledgePanel.colJob")}</dt>
            <dd className="break-all font-mono">{j.jobId}</dd>
            <dt className="text-muted-foreground">{translate("knowledgePanel.colReference")}</dt>
            <dd className="break-all font-mono">{j.reference}</dd>
            <dt className="text-muted-foreground">{translate("knowledgePanel.colStatus")}</dt>
            <dd>
              <JobStatusBadge job={j} />
            </dd>
            {j.collection !== undefined && (
              <>
                <dt className="text-muted-foreground">{translate("knowledgePanel.colCollection")}</dt>
                <dd className="font-mono">{j.collection}</dd>
              </>
            )}
            {j.pageCount !== undefined && (
              <>
                <dt className="text-muted-foreground">{translate("knowledgePanel.colPages")}</dt>
                <dd>{formatNumber(j.pageCount)}</dd>
              </>
            )}
            {j.tokensUsed !== undefined && (
              <>
                <dt className="text-muted-foreground">{translate("knowledgePanel.tokensUsed")}</dt>
                <dd>{formatNumber(j.tokensUsed)}</dd>
              </>
            )}
            {j.etaSeconds !== undefined && j.etaSeconds !== null && (
              <>
                <dt className="text-muted-foreground">{translate("knowledgePanel.eta")}</dt>
                <dd>{translate("knowledgePanel.seconds", { value: formatNumber(j.etaSeconds) })}</dd>
              </>
            )}
            {j.progress !== undefined &&
              Object.entries(j.progress).map(([stage, p]) => (
                <Fragment key={stage}>
                  <dt className="font-mono text-muted-foreground">{stage}</dt>
                  <dd>
                    {translate("knowledgePanel.progress", {
                      done: formatNumber(p.done),
                      total: formatNumber(p.total),
                      failed: formatNumber(p.failed),
                    })}
                  </dd>
                </Fragment>
              ))}
            {j.warnings.length > 0 && (
              <>
                <dt className="text-muted-foreground">{translate("knowledgePanel.warnings")}</dt>
                <dd>
                  <ul className="list-disc pl-4">
                    {j.warnings.map((w) => (
                      <li key={w}>{w}</li>
                    ))}
                  </ul>
                </dd>
              </>
            )}
          </dl>
        )}
      </KnowledgeQuery>
    </section>
  );
}

function JobStatusBadge({ job }: { job: KnowledgeJob }): React.JSX.Element {
  const key = JOB_STATUS_LABEL_KEY[job.status];
  return (
    <Badge variant={JOB_STATUS_BADGE[job.status] ?? "secondary"}>
      {key === undefined ? job.status : translate(key)}
    </Badge>
  );
}

function JobsTab({
  jobs,
  jobId,
  onSelectJob,
  job,
}: Pick<KnowledgePanelProps, "jobs" | "jobId" | "onSelectJob" | "job">): React.JSX.Element {
  return (
    <div className="space-y-4">
      <KnowledgeQuery query={jobs}>
        {(data) => (
          <div className="space-y-4">
            <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
              {(
                [
                  ["knowledgePanel.summaryTotal", data.summary.total],
                  ["knowledgePanel.summaryActive", data.summary.active],
                  ["knowledgePanel.summaryWaiting", data.summary.waiting],
                  ["knowledgePanel.summaryFailed", data.summary.byStatus.failed ?? 0],
                  ["knowledgePanel.tokensUsed", data.summary.tokensUsed],
                ] as const
              ).map(([key, value]) => (
                <div key={key} className="rounded-lg border border-border bg-card p-3">
                  <dt className="text-xs text-muted-foreground">{translate(key)}</dt>
                  <dd className="text-lg font-semibold text-foreground">{formatNumber(value)}</dd>
                </div>
              ))}
            </dl>
            {data.jobs.length === 0 ? (
              <EmptyState icon={Library} title={translate("knowledgePanel.noJobs")} />
            ) : (
              <div className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
                <Table
                  caption={translate("knowledgePanel.jobsCaption", {
                    shown: formatNumber(data.jobs.length),
                    total: formatNumber(data.total),
                  })}
                >
                  <TableHead>
                    <TableRow>
                      <TableHeaderCell>{translate("knowledgePanel.colReference")}</TableHeaderCell>
                      <TableHeaderCell>{translate("knowledgePanel.colStatus")}</TableHeaderCell>
                      <TableHeaderCell>{translate("knowledgePanel.colPages")}</TableHeaderCell>
                      <TableHeaderCell>{translate("knowledgePanel.colCreated")}</TableHeaderCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {data.jobs.map((j) => (
                      <TableRow key={j.jobId} className={j.jobId === jobId ? "bg-muted/50" : ""}>
                        <TableCell>
                          <button
                            type="button"
                            className="break-all text-left font-mono text-xs text-accent underline hover:no-underline"
                            aria-label={translate("knowledgePanel.openJob", { reference: j.reference })}
                            onClick={() => onSelectJob(j.jobId)}
                          >
                            {j.reference}
                          </button>
                        </TableCell>
                        <TableCell>
                          <JobStatusBadge job={j} />
                        </TableCell>
                        <TableCell>{j.pageCount === undefined ? "—" : formatNumber(j.pageCount)}</TableCell>
                        <TableCell className="whitespace-nowrap">
                          {j.createdAt === undefined ? "—" : formatDateTime(j.createdAt)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>
        )}
      </KnowledgeQuery>
      {jobId !== null && <JobDetails job={job} onClose={() => onSelectJob(null)} />}
    </div>
  );
}

function StatsTab({ stats }: Pick<KnowledgePanelProps, "stats">): React.JSX.Element {
  return (
    <KnowledgeQuery query={stats}>
      {({ stats: s }) => {
        const ingest = s.ingest_stats ?? [];
        const search = s.search_stats ?? [];
        if (ingest.length === 0 && search.length === 0) {
          return <EmptyState icon={Library} title={translate("knowledgePanel.noStats")} />;
        }
        return (
          <div className="space-y-6">
            {ingest.length > 0 && (
              <div className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
                <Table caption={translate("knowledgePanel.ingestCaption")}>
                  <TableHead>
                    <TableRow>
                      <TableHeaderCell>{translate("knowledgePanel.colTime")}</TableHeaderCell>
                      <TableHeaderCell>{translate("knowledgePanel.colCollection")}</TableHeaderCell>
                      <TableHeaderCell>{translate("knowledgePanel.colOperation")}</TableHeaderCell>
                      <TableHeaderCell>{translate("knowledgePanel.colReference")}</TableHeaderCell>
                      <TableHeaderCell>{translate("knowledgePanel.colChunks")}</TableHeaderCell>
                      <TableHeaderCell>{translate("knowledgePanel.colDuration")}</TableHeaderCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {ingest.map((row) => (
                      <TableRow key={`${row.timestamp}:${row.collection}:${row.reference}`}>
                        <TableCell className="whitespace-nowrap">{formatDateTime(row.timestamp)}</TableCell>
                        <TableCell className="font-mono text-xs">{row.collection}</TableCell>
                        <TableCell className="font-mono text-xs">{row.operation}</TableCell>
                        <TableCell className="break-all font-mono text-xs">{row.reference}</TableCell>
                        <TableCell>{formatNumber(row.chunks_processed)}</TableCell>
                        <TableCell>
                          {translate("knowledgePanel.milliseconds", { value: formatNumber(row.duration_ms) })}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
            {search.length > 0 && (
              <div className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
                <Table caption={translate("knowledgePanel.searchCaption")}>
                  <TableHead>
                    <TableRow>
                      <TableHeaderCell>{translate("knowledgePanel.colTime")}</TableHeaderCell>
                      <TableHeaderCell>{translate("knowledgePanel.colCollection")}</TableHeaderCell>
                      <TableHeaderCell>{translate("knowledgePanel.colQuery")}</TableHeaderCell>
                      <TableHeaderCell>{translate("knowledgePanel.colResults")}</TableHeaderCell>
                      <TableHeaderCell>{translate("knowledgePanel.colDuration")}</TableHeaderCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {search.map((row) => (
                      <TableRow key={`${row.timestamp}:${row.collection}:${row.query_hash ?? row.query ?? ""}`}>
                        <TableCell className="whitespace-nowrap">{formatDateTime(row.timestamp)}</TableCell>
                        <TableCell className="font-mono text-xs">{row.collection}</TableCell>
                        <TableCell className="break-all font-mono text-xs">
                          {row.query ?? row.query_hash ?? "—"}
                        </TableCell>
                        <TableCell>{formatNumber(row.results_count)}</TableCell>
                        <TableCell>
                          {translate("knowledgePanel.milliseconds", { value: formatNumber(row.duration_ms) })}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>
        );
      }}
    </KnowledgeQuery>
  );
}

export function KnowledgePanel(props: KnowledgePanelProps): React.JSX.Element {
  const { tab, onTabChange } = props;
  return (
    <div className="space-y-4">
      <TenantForm tenantId={props.tenantId} onTenantChange={props.onTenantChange} />
      <Tabs value={tab} onValueChange={onTabChange}>
        <TabsList className="mb-4">
          {KNOWLEDGE_TABS.map((id) => (
            <TabsTrigger key={id} value={id}>
              {translate(TAB_LABEL_KEY[id])}
            </TabsTrigger>
          ))}
        </TabsList>
        {KNOWLEDGE_TABS.map((id) => (
          <TabsContent key={id} value={id}>
            {tab === id && (
              <div className="space-y-6">
                {id === "collections" && <CollectionsTab {...props} />}
                {id === "documents" && <DocumentsTab key={props.collection ?? ""} {...props} />}
                {id === "jobs" && <JobsTab {...props} />}
                {id === "stats" && <StatsTab {...props} />}
              </div>
            )}
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}
