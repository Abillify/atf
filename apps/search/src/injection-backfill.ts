// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Injection-score backfill for existing collections (ADR 0073, decision 7).
 *
 * The ingest-time classifier only sees chunks that flow through the batch
 * worker while it is configured. Chunks stored before that — or while the
 * classifier was off — carry `injection_score IS NULL` and are invisible to
 * the score arm of the query-time `injection_risk` check. This module scores
 * exactly those rows, collection by collection and tenant by tenant, so an
 * operator can turn the classifier on for a populated index without
 * re-ingesting anything.
 *
 * Properties (ADR 0073 decision 7):
 *   - Only unclassified rows are selected (`injection_score IS NULL`), so the
 *     run is resumable: restarting it never re-scores a row that already has
 *     a score, and a re-run after a classifier outage picks up where the
 *     failures left off.
 *   - The update re-checks `injection_score IS NULL`, so a concurrent ingest
 *     that classified the same row in the meantime is never overwritten.
 *   - Work is bounded by the same concurrency limit as ingest
 *     (`INJECTION_CLASSIFIER_CONCURRENCY`), applied per collection/tenant —
 *     never more than `concurrency` classifier calls are in flight at all.
 *   - Fail-open like ingest: a failed classifier call leaves the row `NULL`
 *     (still unclassified, still retried by the next run) and never aborts
 *     the run.
 *   - Every statement runs inside a transaction carrying the ADR 0061 GUCs:
 *     the tenant enumeration under the explicit operator scope (with FORCE
 *     RLS an owner otherwise sees no rows), the per-tenant read/update with
 *     `app.current_tenant` set AND the operator scope on — the tenant
 *     predicate in the WHERE clause stays the narrow bound, the operator GUC
 *     only makes the cross-tenant maintenance path greppable, exactly like
 *     migrations and retention.
 *
 * A single pass always terminates: unclassified rows are walked with keyset
 * pagination (`injection_score IS NULL AND id > lastId`), not by repeatedly
 * selecting the first unclassified rows — otherwise a persistently failing
 * classifier would make the same NULL rows reappear forever. Rows the
 * classifier failed on stay NULL behind the cursor and are picked up by the
 * next run.
 *
 * No `any` at module boundaries.
 */

import { mapWithConcurrency } from "./concurrency.js";
import { runInTenantTransaction, type TenantTxClient, operatorPoolFor } from "./tenant-rls.js";
import type { InjectionClassifierClient } from "./injection-classifier-client.js";

/** Minimal single-connection query surface (a pg `PoolClient` satisfies it). */
export interface BackfillQueryClient extends TenantTxClient {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
}

/** Connection source (a pg `Pool` satisfies it). */
export interface BackfillPool {
  connect(): Promise<BackfillQueryClient & { release(): void }>;
}

/** Logger surface used here — pino's object-first call style satisfies it. */
export interface BackfillLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
}

export interface InjectionBackfillOptions {
  /**
   * Restrict the run to one collection (the un-prefixed name, as the API
   * takes it). Unknown or unregistered collections are reported as skipped,
   * never as an error over the whole index.
   */
  collection?: string;
  /** Rows read per batch. Default 200. */
  batchSize?: number;
  /**
   * Classifier calls in flight (INJECTION_CLASSIFIER_CONCURRENCY). Default 2,
   * matching the ingest bound. Values below 1 are raised to 1.
   */
  concurrency?: number;
  /** Count pending rows only; never calls the classifier, never writes. */
  dryRun?: boolean;
  logger?: BackfillLogger;
}

export interface TenantBackfillResult {
  tenant_id: string;
  /** Rows read (dry run: rows pending classification). */
  scanned: number;
  /** Rows whose score was written. */
  scored: number;
  /** Classifier failures — those rows stay NULL and are retried next run. */
  failed: number;
}

export interface CollectionBackfillResult {
  collection_table: string;
  /**
   * Set when the collection was not processed: `missing_table` (a config row
   * whose table no longer exists), `missing_column` (the table predates
   * collection schema 16 — run the Search migrations first) or
   * `not_selected` (another collection was requested).
   */
  skipped?: "missing_table" | "missing_column" | "not_selected";
  tenants: TenantBackfillResult[];
  scanned: number;
  scored: number;
  failed: number;
}

export interface InjectionBackfillReport {
  dry_run: boolean;
  collections: CollectionBackfillResult[];
  scanned: number;
  scored: number;
  failed: number;
}

/** Collection tables are `vc_<name>`; anything else is not ours to touch. */
const COLLECTION_TABLE_RE = /^vc_[A-Za-z][A-Za-z0-9_]*$/;

function validateCollectionTableName(table: string): boolean {
  return COLLECTION_TABLE_RE.test(table);
}

/**
 * Registered collection tables, in a stable order. `vs_collection_config` is
 * tenant-neutral (no policy), so this reads without any scope.
 */
async function listCollectionTables(
  client: BackfillQueryClient,
): Promise<string[]> {
  const res = await client.query<{ collection_table: string }>(
    `SELECT collection_table
       FROM vs_collection_config
      ORDER BY collection_table`,
  );
  return res.rows.map((r) => r.collection_table);
}

/** True when the table exists in the current search path. */
async function tableExists(
  client: BackfillQueryClient,
  table: string,
): Promise<boolean> {
  const res = await client.query<{ t: string | null }>(
    `SELECT to_regclass($1) AS t`,
    [table],
  );
  return res.rows[0]?.t != null;
}

/** True when the table already carries the ADR 0073 score column. */
async function hasInjectionScoreColumn(
  client: BackfillQueryClient,
  table: string,
): Promise<boolean> {
  const res = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n
       FROM information_schema.columns
      WHERE table_name = $1 AND column_name = 'injection_score'`,
    [table],
  );
  return Number(res.rows[0]?.n ?? "0") > 0;
}

interface PendingRow {
  id: string;
  content: string;
}

/**
 * Score the pending rows of one collection, tenant by tenant. The caller
 * holds a checked-out connection; each step opens its own GUC-carrying
 * transaction so no classifier round-trip ever happens inside an open write
 * transaction.
 */
async function backfillCollection(
  client: BackfillQueryClient,
  classifier: InjectionClassifierClient,
  table: string,
  options: Required<Pick<InjectionBackfillOptions, "batchSize" | "concurrency">> & {
    dryRun: boolean;
    logger?: BackfillLogger;
  },
): Promise<CollectionBackfillResult> {
  const result: CollectionBackfillResult = {
    collection_table: table,
    tenants: [],
    scanned: 0,
    scored: 0,
    failed: 0,
  };

  if (options.dryRun) {
    const tenants = await runInTenantTransaction(client, { operator: true }, () =>
      client.query<{ tenant_id: string; n: string }>(
        `SELECT tenant_id, count(*)::text AS n
           FROM "${table}"
          WHERE injection_score IS NULL
          GROUP BY tenant_id
          ORDER BY tenant_id`,
      ),
    );
    for (const row of tenants.rows) {
      const pending = Number(row.n);
      result.tenants.push({
        tenant_id: row.tenant_id,
        scanned: pending,
        scored: 0,
        failed: 0,
      });
      result.scanned += pending;
    }
    return result;
  }

  const tenantIds = await runInTenantTransaction(client, { operator: true }, async () => {
    const res = await client.query<{ tenant_id: string }>(
      `SELECT DISTINCT tenant_id
         FROM "${table}"
        ORDER BY tenant_id`,
    );
    return res.rows.map((r) => r.tenant_id);
  });

  for (const tenantId of tenantIds) {
    const tenant = await backfillTenant(client, classifier, table, tenantId, options);
    result.tenants.push(tenant);
    result.scanned += tenant.scanned;
    result.scored += tenant.scored;
    result.failed += tenant.failed;
  }
  if (result.scanned > 0) {
    options.logger?.info(
      {
        table,
        scanned: result.scanned,
        scored: result.scored,
        failed: result.failed,
      },
      "Injection backfill: collection done",
    );
  }
  return result;
}

/**
 * Keyset walk over one tenant's unclassified rows. Every pending row is read
 * exactly once per pass (terminating even when the classifier keeps
 * failing); only rows with a score are written, and only while they are
 * still unclassified.
 */
async function backfillTenant(
  client: BackfillQueryClient,
  classifier: InjectionClassifierClient,
  table: string,
  tenantId: string,
  options: Required<Pick<InjectionBackfillOptions, "batchSize" | "concurrency">> & {
    logger?: BackfillLogger;
  },
): Promise<TenantBackfillResult> {
  const tenant: TenantBackfillResult = {
    tenant_id: tenantId,
    scanned: 0,
    scored: 0,
    failed: 0,
  };
  let lastId = "0";
  for (;;) {
    const batch = await runInTenantTransaction(
      client,
      { tenantId, operator: true },
      async () => {
        const res = await client.query<PendingRow>(
          `SELECT id::text AS id, content
             FROM "${table}"
            WHERE tenant_id = $1 AND injection_score IS NULL AND id > $2::bigint
            ORDER BY id
            LIMIT $3`,
          [tenantId, lastId, options.batchSize],
        );
        return res.rows;
      },
    );
    if (batch.length === 0) break;
    lastId = batch[batch.length - 1]?.id ?? lastId;
    tenant.scanned += batch.length;

    const scores = await mapWithConcurrency(batch, options.concurrency, async (row) => {
      try {
        const verdict = await classifier.classify(row.content);
        if (verdict.ok) return { id: row.id, score: verdict.result.score };
        options.logger?.warn(
          { table, tenantId, id: row.id, code: verdict.error.code },
          "Injection backfill: classifier failed; row stays unclassified",
        );
        return { id: row.id, score: null };
      } catch (cause) {
        // classify() never throws by contract; belt and braces, because
        // mapWithConcurrency rejects the whole mapping on a throw.
        options.logger?.warn(
          { table, tenantId, id: row.id, cause: String(cause) },
          "Injection backfill: classifier threw; row stays unclassified",
        );
        return { id: row.id, score: null };
      }
    });

    const writable = scores.filter((s): s is { id: string; score: number } => s.score !== null);
    if (writable.length > 0) {
      const written = await runInTenantTransaction(
        client,
        { tenantId, operator: true },
        async () => {
          let total = 0;
          for (const row of writable) {
            const res = await client.query(
              `UPDATE "${table}"
                  SET injection_score = $3
                WHERE tenant_id = $1 AND id = $2::bigint AND injection_score IS NULL`,
              [tenantId, row.id, row.score],
            );
            total += res.rowCount ?? 0;
          }
          return total;
        },
      );
      tenant.scored += written;
    }
    tenant.failed += scores.length - writable.length;
  }
  return tenant;
}

/**
 * Run the backfill over every registered collection (or one, when
 * `options.collection` names it). Throws only on connection-level failures;
 * per-collection problems are reported via `skipped`, classifier problems via
 * the `failed` counters.
 */
export async function runInjectionBackfill(
  pool: BackfillPool,
  classifier: InjectionClassifierClient,
  options: InjectionBackfillOptions = {},
): Promise<InjectionBackfillReport> {
  const opts = {
    batchSize: Math.max(1, Math.trunc(options.batchSize ?? 200)),
    concurrency: Math.max(1, Math.trunc(options.concurrency ?? 2)),
    dryRun: options.dryRun === true,
    logger: options.logger,
  };
  const wanted =
    options.collection !== undefined && options.collection !== ""
      ? `vc_${options.collection}`
      : undefined;
  if (wanted !== undefined && !validateCollectionTableName(wanted)) {
    throw new Error(
      "Injection backfill: invalid collection name (letters, digits and underscores, starting with a letter)",
    );
  }

  const report: InjectionBackfillReport = {
    dry_run: opts.dryRun,
    collections: [],
    scanned: 0,
    scored: 0,
    failed: 0,
  };

  // A cross-tenant maintenance job: the whole run uses the operator role's
  // pool (ADR 0061); its per-tenant writes keep their tenant predicates.
  const client = await operatorPoolFor(pool).connect();
  try {
    const tables = await listCollectionTables(client);
    for (const table of tables) {
      if (!validateCollectionTableName(table)) {
        opts.logger?.warn(
          { table },
          "Injection backfill: registered collection table name is not a vc_* table; skipping",
        );
        continue;
      }
      if (wanted !== undefined && table !== wanted) continue;

      const exists = await tableExists(client, table);
      if (!exists) {
        report.collections.push({
          collection_table: table,
          skipped: "missing_table",
          tenants: [],
          scanned: 0,
          scored: 0,
          failed: 0,
        });
        continue;
      }
      if (!(await hasInjectionScoreColumn(client, table))) {
        opts.logger?.warn(
          { table },
          "Injection backfill: table predates collection schema 16 (no injection_score column); run the Search migrations first",
        );
        report.collections.push({
          collection_table: table,
          skipped: "missing_column",
          tenants: [],
          scanned: 0,
          scored: 0,
          failed: 0,
        });
        continue;
      }

      const collectionResult = await backfillCollection(client, classifier, table, opts);
      report.collections.push(collectionResult);
      report.scanned += collectionResult.scanned;
      report.scored += collectionResult.scored;
      report.failed += collectionResult.failed;
    }
    if (wanted !== undefined && !report.collections.some((c) => c.collection_table === wanted)) {
      report.collections.push({
        collection_table: wanted,
        skipped: "not_selected",
        tenants: [],
        scanned: 0,
        scored: 0,
        failed: 0,
      });
    }
  } finally {
    client.release();
  }
  return report;
}
