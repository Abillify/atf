// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Wire types of the read-only knowledge view, `GET /monitoring/knowledge/*`
 * (ADR 0037). The Runtime proxies Search and Extract metadata for one tenant;
 * the bodies are restated here because Control never imports from the
 * services. Dates arrive as ISO strings.
 */

/** A Search collection as listed by `GET /monitoring/knowledge/collections`. */
export interface KnowledgeCollection {
  collection: string;
  table: string;
  ftsLanguage: string;
  sparseEnabled: boolean;
  sparseVocabSize: number | null;
  quantization: "none" | "binary";
  vectorSize: number | null;
  embeddingModel: string | null;
  embeddingModelRevision: string | null;
  indexBuildVersion: string | null;
  indexAlgorithm: string | null;
  indexParameters: Record<string, number> | null;
  created: string;
  updatedAt: string;
  totalDocs: number;
  totalChunks: number;
  allowedUsers: string[];
  allowedGroups: string[];
}

/** Counts of one collection, returned when `collection` is set. */
export interface KnowledgeCollectionStats {
  collection: string;
  totalDocs: number;
  totalChunks: number;
  pathPrefix: string | null;
  capabilities: {
    unitRows: number;
    unitGraph: boolean;
    outline: boolean;
    pages: boolean;
    [key: string]: unknown;
  };
}

export interface KnowledgeCollectionsResponse {
  tenantId: string;
  collections: KnowledgeCollection[];
  stats?: KnowledgeCollectionStats;
}

export interface KnowledgeDocument {
  reference: string;
  title: string | null;
  link: string | null;
  source: string | null;
  chunks: number;
  size: number;
  modified: string;
}

export interface KnowledgeFolder {
  path: string;
  documents: number;
  chunks: number;
  subfolderCount: number;
  subfolders: string[];
}

export interface KnowledgeDocumentsResponse {
  tenantId: string;
  documents: KnowledgeDocument[];
  total: number;
  folders: KnowledgeFolder[];
  files: number;
}

export interface KnowledgeSummary {
  reference: string;
  title: string | null;
  link: string | null;
  summary: string | null;
  isSummary: boolean;
  modified: string;
}

export interface KnowledgeSummariesResponse {
  tenantId: string;
  summaries: KnowledgeSummary[];
  total: number;
}

export interface KnowledgeIngestStat {
  tenant_id: string;
  collection: string;
  operation: "insert" | "update" | "version";
  reference: string;
  timestamp: string;
  duration_ms: number;
  chunks_processed: number;
}

export interface KnowledgeSearchStat {
  tenant_id: string;
  collection: string;
  query: string | null;
  query_hash: string | null;
  timestamp: string;
  duration_ms: number;
  results_count: number;
  hybrid_search: boolean;
  reranked: boolean;
}

export interface KnowledgeStatsResponse {
  tenantId: string;
  stats: {
    limit: number;
    offset: number;
    ingest_stats?: KnowledgeIngestStat[];
    search_stats?: KnowledgeSearchStat[];
  };
}

/** Extract job states (`packages/extract-contract` `jobStatusSchema`). */
export type KnowledgeJobStatus =
  | "queued"
  | "preparing"
  | "processing"
  | "emitting"
  | "committing"
  | "completed"
  | "failed"
  | "paused"
  | "cancelled";

/** An Extract job (`packages/extract-contract` `jobSchema`). */
export interface KnowledgeJob {
  jobId: string;
  reference: string;
  status: KnowledgeJobStatus;
  pauseReason?: "budget" | "dependency" | "manual";
  pageCount?: number;
  progress?: Record<string, { done: number; total: number; failed: number }>;
  warnings: string[];
  tokensUsed?: number;
  tokenBudget?: number;
  costUsd?: number;
  etaSeconds?: number | null;
  revisionId?: string;
  createdAt?: string;
  updatedAt?: string;
  resolvedReference?: string;
  version?: unknown;
  duplicateOf?: unknown;
  sourceSha256?: string;
  sourceFilename?: string;
  collection?: string;
  visibility?: unknown;
  resumePolicy?: unknown;
  priority?: number;
}

export interface KnowledgeJobsSummary {
  total: number;
  byStatus: Record<string, number>;
  pausedByReason: Record<string, number>;
  active: number;
  waiting: number;
  tokensUsed: number;
  costUsd: number;
  activePages: unknown;
  oldestWaitingAt: string | null;
  generatedAt: string;
}

export interface KnowledgeJobsResponse {
  tenantId: string;
  jobs: KnowledgeJob[];
  total: number;
  limit: number;
  offset: number;
  summary: KnowledgeJobsSummary;
}

export interface KnowledgeJobResponse {
  tenantId: string;
  job: KnowledgeJob;
}
