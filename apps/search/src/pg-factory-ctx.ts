// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * pg-factory-ctx.ts
 *
 * Shared state handed from the postgres-client factory to the method-group
 * modules (Requirement 13.6 module split). Every member keeps the exact name
 * and semantics it had as a factory-local before the split.
 */

import type pino from "pino";
import type { Pool, PoolClient } from "pg";
import type { AccessScope } from "./access-scope.js";
import type { CollectionDDLConfig, CollectionMeta } from "./collection-ddl.js";
import type { FtsLexiconCache } from "./fts-lexicon-cache.js";
import type { EngineDetection } from "./pg-engine-detect.js";
import type {
  CircuitBreakerStatus,
  PostgresResponse,
} from "./pg-types.js";
import type { StatsBuffer } from "./stats-buffer.js";

export interface PgFactoryCtx {
  pool: Pool;
  logger: pino.Logger;
  withClient<T>(
    operation: (client: PoolClient) => Promise<T>,
  ): Promise<PostgresResponse<T>>;
  /**
   * Tenant-scoped transaction (ADR 0061): BEGIN + `app.current_tenant` (or
   * the operator GUC) around the operation, fail closed on a scope without
   * tenant and operator. Data paths use this; `withClient` stays for DDL,
   * health checks and cross-tenant maintenance with an operator scope.
   */
  withTenantClient<T>(
    scope: AccessScope,
    operation: (client: PoolClient) => Promise<T>,
  ): Promise<PostgresResponse<T>>;
  /** TENANT_RLS_ENABLED (ADR 0061) — policies and GUC paths depend on it. */
  tenantRlsEnabled: boolean;
  getOrLoadCollectionMeta(
    client: PoolClient,
    table: string,
  ): Promise<CollectionMeta>;
  scopedWhere(
    scope: AccessScope,
    params: unknown[],
    alias?: string,
  ): { sql: string; params: unknown[] };
  versionedWhere(
    table: string,
    collection: string,
    scope: AccessScope,
    params: unknown[],
    validAt?: string,
  ): { sql: string; params: unknown[] };
  escapeRegex(s: string): string;
  ensuredCollections: Map<string, CollectionMeta>;
  ensureCollectionLocks: Map<string, Promise<PostgresResponse<void>>>;
  statsBuffer: StatsBuffer;
  detectBm25Engine: EngineDetection["detectBm25Engine"];
  checkPgvectorVersion: EngineDetection["checkPgvectorVersion"];
  effectiveIterativeScan: EngineDetection["effectiveIterativeScan"];
  efSearch: number;
  hnswMaxScanTuples: number;
  defaultFtsLanguage: string;
  statsStoreRawQuery: boolean;
  statsQueryPepper: string | null;
  rrfK: number;
  rrfWeightDense: number;
  rrfWeightFts: number;
  rrfFtsPartialMatch: number;
  rrfWeightIdentifier: number;
  rrfWeightSparse: number;
  rrfMissingZero: boolean;
  ftsRanker: "ts_rank_cd" | "bm25";
  /** FTS_CONTEXTUAL_HEADER=on: weight-D header (title + section path) in ts_search. */
  ftsContextualHeader: boolean;
  /** FTS_COMPOUND_SPLIT=query|index: query-side compound splitting per collection. */
  ftsCompoundSplit: boolean;
  /** FTS_COMPOUND_SPLIT=index: compound parts are also written into ts_search at ingest. */
  ftsCompoundIndex: boolean;
  /** Lexicon cache backing compound splitting (only consulted when enabled). */
  ftsLexiconCache: FtsLexiconCache;
  quantizationConfig: "none" | "binary";
  expectedEmbeddingModel: string | undefined;
  expectedEmbeddingModelRevision: string | undefined;
  circuitBreakerGetters: Array<() => CircuitBreakerStatus>;
  vecType: string;
  ddlConfig: CollectionDDLConfig;
}
