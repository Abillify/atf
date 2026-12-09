// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Binary quantization for an EXISTING collection (T8.2).
 *
 * New collections get a `bit_vector` column and its HNSW indexes at creation
 * (`QUANTIZATION=binary` / `X-Quantization: binary`). This module converts a
 * collection that already holds data, in an order that keeps searches correct
 * while it runs:
 *
 *   1. require pgvector >= 0.7 (`binary_quantize`, `bit_hamming_ops`);
 *   2. add the nullable `bit_vector` column (metadata-only) and mark the
 *      collection as "building": new writes fill the column, searches still
 *      use the float32 path;
 *   3. backfill the column in batches with `binary_quantize(vector)`;
 *   4. build the Hamming indexes with `CREATE INDEX CONCURRENTLY` (outside any
 *      transaction, so writers are not blocked);
 *   5. a last backfill pass for rows a replica with an older cached view wrote
 *      meanwhile, then flip the stored setting to `binary`.
 *
 * Every step is idempotent: a run that stopped halfway is simply started again.
 * pgvector's `binary_quantize` maps a component to 1 when it is > 0; the
 * write path (`toBinaryString`) maps >= 0 to 1. The two differ only for
 * components that are exactly 0.
 */

import type { PoolClient } from "pg";
import type { Logger } from "pino";
import { AppError, loadCollectionMeta, type CollectionMeta } from "./collection-ddl.js";
import { pgvectorVersionAtLeast } from "./pg-helpers.js";

type Queryable = Pick<PoolClient, "query">;

export const BINARY_BACKFILL_BATCH = 5000;

export interface EnableBinaryQuantizationResult {
  /** True when the collection was already binary (nothing was done). */
  unchanged: boolean;
  /** Rows whose `bit_vector` this run filled. */
  backfilled: number;
  /** Rows still without a `bit_vector` after the run (rows without a vector). */
  remaining: number;
}

export interface EnableBinaryQuantizationOptions {
  table: string;
  collection: string;
  hnswM: number;
  efConstruction: number;
  logger?: Pick<Logger, "info" | "warn">;
  batchSize?: number;
  /** Called with the meta that is now authoritative, to refresh a process cache. */
  onMeta?: (meta: CollectionMeta) => void;
}

/** True when the installed pgvector can run binary quantization (>= 0.7). */
export async function pgvectorSupportsBinaryQuantization(
  exec: Queryable,
): Promise<boolean> {
  const res = await exec.query<{ extversion: string | null }>(
    "SELECT extversion FROM pg_extension WHERE extname = 'vector'",
  );
  const version = res.rows[0]?.extversion ?? null;
  return version !== null && pgvectorVersionAtLeast(version, 0, 7);
}

async function backfill(
  client: Queryable,
  table: string,
  vectorSize: number,
  batch: number,
): Promise<number> {
  let total = 0;
  for (;;) {
    const res = await client.query(
      `UPDATE "${table}" SET bit_vector = binary_quantize(vector)::bit(${vectorSize})
        WHERE id IN (
          SELECT id FROM "${table}"
           WHERE bit_vector IS NULL AND vector IS NOT NULL
           ORDER BY id LIMIT ${batch}
        )`,
    );
    const n = res.rowCount ?? 0;
    total += n;
    if (n < batch) return total;
  }
}

/** Drops an index a cancelled CONCURRENTLY build left behind as invalid. */
async function dropIfInvalid(client: Queryable, index: string): Promise<void> {
  const res = await client.query<{ indisvalid: boolean }>(
    `SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname = $1`,
    [index],
  );
  if (res.rows[0] !== undefined && res.rows[0].indisvalid === false) {
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${index}"`);
  }
}

export async function enableBinaryQuantization(
  client: Queryable,
  opts: EnableBinaryQuantizationOptions,
): Promise<EnableBinaryQuantizationResult> {
  const { table, collection, hnswM, efConstruction, logger } = opts;
  const batch = opts.batchSize ?? BINARY_BACKFILL_BATCH;
  const meta = await loadCollectionMeta(client as PoolClient, table);
  if (meta === null) {
    throw new AppError("COLLECTION_NOT_FOUND", `Collection "${collection}" does not exist`);
  }
  if (meta.quantization === "binary") {
    return { unchanged: true, backfilled: 0, remaining: 0 };
  }
  if (meta.vectorSize === null) {
    throw new AppError(
      "BINARY_QUANTIZATION_UNSUPPORTED",
      `Collection "${collection}" has no recorded vector size`,
    );
  }
  if (!(await pgvectorSupportsBinaryQuantization(client))) {
    throw new AppError(
      "BINARY_QUANTIZATION_UNSUPPORTED",
      "Binary quantization needs pgvector >= 0.7 (binary_quantize, bit_hamming_ops)",
    );
  }
  const size = meta.vectorSize;

  // Long statements: no statement timeout for this connection.
  await client.query("SET statement_timeout = 0");

  await client.query(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS bit_vector bit(${size})`);
  await client.query(
    `UPDATE vs_collection_config SET quantization_building = TRUE, updated_at = NOW()
      WHERE collection_table = $1`,
    [table],
  );
  opts.onMeta?.({ ...meta, binaryBuilding: true });
  logger?.info({ collection }, "Binary quantization: backfilling bit_vector");

  let backfilled = await backfill(client, table, size, batch);
  logger?.info({ collection, backfilled }, "Binary quantization: building indexes");

  const indexes: Array<[string, string]> = [
    [
      `${table}_bit_vector_hnsw_idx`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${table}_bit_vector_hnsw_idx"
         ON "${table}" USING hnsw (bit_vector bit_hamming_ops)
         WITH (m = ${hnswM}, ef_construction = ${efConstruction})`,
    ],
    [
      `${table}_bit_vector_latest_hnsw_idx`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${table}_bit_vector_latest_hnsw_idx"
         ON "${table}" USING hnsw (bit_vector bit_hamming_ops)
         WITH (m = ${hnswM}, ef_construction = ${efConstruction})
         WHERE (is_latest = TRUE)`,
    ],
  ];
  for (const [name, ddl] of indexes) {
    await dropIfInvalid(client, name);
    await client.query(ddl);
  }

  // Rows written while the indexes were building by a replica that had not yet
  // seen the "building" state.
  backfilled += await backfill(client, table, size, batch);
  const left = await client.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM "${table}" WHERE bit_vector IS NULL AND vector IS NOT NULL`,
  );
  const remaining = Number(left.rows[0]?.n ?? "0");
  if (remaining > 0) {
    // Searching with the bit path now would hide these rows; stay in "building".
    throw new AppError(
      "BINARY_QUANTIZATION_INCOMPLETE",
      `${remaining} rows still have no bit_vector (writers with an old cached view?). Restart the other Search instances and run this again.`,
    );
  }

  await client.query(
    `UPDATE vs_collection_config
        SET quantization = 'binary', quantization_building = FALSE, updated_at = NOW()
      WHERE collection_table = $1`,
    [table],
  );
  opts.onMeta?.({ ...meta, quantization: "binary", binaryBuilding: false });
  logger?.info({ collection, backfilled }, "Binary quantization enabled");
  return { unchanged: false, backfilled, remaining };
}
