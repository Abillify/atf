"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
import type { UseQueryResult } from "@tanstack/react-query";
import { useBackendQuery } from "./useBackendQuery";
import type {
  KnowledgeCollectionsResponse,
  KnowledgeDocumentsResponse,
  KnowledgeJobResponse,
  KnowledgeJobsResponse,
  KnowledgeStatsResponse,
  KnowledgeSummariesResponse,
} from "../types/knowledge";

/** Tabs of the knowledge page, in `lib/nav.ts` order; the first is the default. */
export const KNOWLEDGE_TABS = ["collections", "documents", "jobs", "stats"] as const;
export type KnowledgeTab = (typeof KNOWLEDGE_TABS)[number];

/** Extraction jobs move while the operator watches; the rest is fetched on demand. */
const JOBS_REFETCH_MS = 60_000;

interface TenantOptions {
  /**
   * Tenant to read. Sent as `tenant_id` only when non-empty: an identity with
   * a verified tenant claim reads its own tenant without it.
   */
  tenantId?: string;
  enabled?: boolean;
}

interface PageOptions {
  limit?: number;
  offset?: number;
}

/**
 * `/monitoring/knowledge/<route>?<query>`. Empty and undefined values are
 * left out, so the Runtime sees only parameters the operator set.
 */
function knowledgePath(
  route: string,
  tenantId: string | undefined,
  params: Record<string, string | number | undefined> = {},
): string {
  const query = new URLSearchParams();
  const tenant = tenantId?.trim() ?? "";
  if (tenant !== "") query.set("tenant_id", tenant);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    const text = String(value).trim();
    if (text !== "") query.set(key, text);
  }
  const search = query.toString();
  return `/monitoring/knowledge/${route}${search === "" ? "" : `?${search}`}`;
}

/** Collections of the tenant (`GET /monitoring/knowledge/collections`). */
export function useKnowledgeCollections(
  options: TenantOptions = {},
): UseQueryResult<KnowledgeCollectionsResponse, Error> {
  return useBackendQuery<KnowledgeCollectionsResponse>(
    knowledgePath("collections", options.tenantId),
    { enabled: options.enabled ?? true },
  );
}

/** Documents and folders of one collection (`GET /monitoring/knowledge/documents`). */
export function useKnowledgeDocuments(
  options: TenantOptions & PageOptions & { collection: string | null; pathPrefix?: string },
): UseQueryResult<KnowledgeDocumentsResponse, Error> {
  return useBackendQuery<KnowledgeDocumentsResponse>(
    knowledgePath("documents", options.tenantId, {
      collection: options.collection ?? undefined,
      path_prefix: options.pathPrefix,
      limit: options.limit,
      offset: options.offset,
    }),
    { enabled: (options.enabled ?? true) && options.collection !== null },
  );
}

/** Stored summaries of one collection (`GET /monitoring/knowledge/summaries`). */
export function useKnowledgeSummaries(
  options: TenantOptions & PageOptions & { collection: string | null; pathPrefix?: string },
): UseQueryResult<KnowledgeSummariesResponse, Error> {
  return useBackendQuery<KnowledgeSummariesResponse>(
    knowledgePath("summaries", options.tenantId, {
      collection: options.collection ?? undefined,
      path_prefix: options.pathPrefix,
      limit: options.limit,
      offset: options.offset,
    }),
    { enabled: (options.enabled ?? true) && options.collection !== null },
  );
}

/** Recent ingest and search statistics (`GET /monitoring/knowledge/stats`). */
export function useKnowledgeStats(
  options: TenantOptions & { limit?: number } = {},
): UseQueryResult<KnowledgeStatsResponse, Error> {
  return useBackendQuery<KnowledgeStatsResponse>(
    knowledgePath("stats", options.tenantId, { limit: options.limit }),
    { enabled: options.enabled ?? true },
  );
}

/** Extraction jobs and the queue summary (`GET /monitoring/knowledge/jobs`), polled. */
export function useKnowledgeJobs(
  options: TenantOptions & PageOptions = {},
): UseQueryResult<KnowledgeJobsResponse, Error> {
  return useBackendQuery<KnowledgeJobsResponse>(
    knowledgePath("jobs", options.tenantId, { limit: options.limit, offset: options.offset }),
    { enabled: options.enabled ?? true, refetchMs: JOBS_REFETCH_MS },
  );
}

/** One extraction job with its progress (`GET /monitoring/knowledge/jobs/:id`). */
export function useKnowledgeJob(
  options: TenantOptions & { jobId: string | null },
): UseQueryResult<KnowledgeJobResponse, Error> {
  return useBackendQuery<KnowledgeJobResponse>(
    knowledgePath(`jobs/${encodeURIComponent(options.jobId ?? "")}`, options.tenantId),
    { enabled: (options.enabled ?? true) && options.jobId !== null },
  );
}
