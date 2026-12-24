// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Postgres-backed Store implementation (`src/db/store/postgres-store.ts`)
 *
 * Uses the project's `Database` interface (Bun's native SQL client). Key-value
 * operations use INSERT ON CONFLICT UPDATE with an `expires_at` column for TTL.
 * Counter uses an atomic UPSERT that increments within a fixed time window and
 * auto-expires stale entries (Requirement 2.4).
 *
 * The store automatically creates its backing tables on first use (idempotent
 * via `IF NOT EXISTS`). Expired entries are filtered at read time and dropped
 * every few minutes by the processes that write.
 *
 * No `any` at module boundaries.
 */

import type { Store, CounterStore, StoreFactory } from "./store.js";
import type { Database } from "../database.js";
import { withSchemaLock } from "../schema-lock.js";
import { safeSqlIdentifier } from "../sql-identifier.js";
import type { Logger } from "../../observability/logger.js";

// ---------------------------------------------------------------------------
// Key serialisation helper
// ---------------------------------------------------------------------------

function serializeKey(key: unknown): string {
  if (typeof key === "string") return key;
  return JSON.stringify(key);
}

// ---------------------------------------------------------------------------
// Table initialisation (idempotent)
// ---------------------------------------------------------------------------

// Both names are internal constants interpolated into DDL/DML; they are
// validated through the central identifier whitelist (Req 7.10) so a future
// edit can never introduce an unsafe identifier. Fails fast at module load.
const KV_TABLE = safeSqlIdentifier("store_kv", "store KV table name");
const COUNTER_TABLE = safeSqlIdentifier(
  "store_counters",
  "store counter table name",
);

const CREATE_KV_TABLE = `
CREATE TABLE IF NOT EXISTS ${KV_TABLE} (
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  expires_at TIMESTAMPTZ,
  PRIMARY KEY (namespace, key)
)`;

const CREATE_COUNTER_TABLE = `
CREATE TABLE IF NOT EXISTS ${COUNTER_TABLE} (
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  window_start BIGINT NOT NULL,
  count BIGINT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (namespace, key, window_start)
)`;

/** How often one process drops expired rows. */
const PURGE_INTERVAL_MS = 5 * 60_000;

let tablesInitialized = false;

async function ensureTables(db: Database): Promise<void> {
  if (tablesInitialized) return;
  await withSchemaLock(db, async (connection) => {
    await connection.query(CREATE_KV_TABLE);
    await connection.query(CREATE_COUNTER_TABLE);
  });
  tablesInitialized = true;
}

/** Reset the initialization flag (useful for tests). */
export function resetPostgresStoreInit(): void {
  tablesInitialized = false;
}

// ---------------------------------------------------------------------------
// PostgresStore (key-value)
// ---------------------------------------------------------------------------

class PostgresStore<K, V> implements Store<K, V> {
  constructor(
    private readonly db: Database,
    private readonly namespace: string,
    /** Resolves once the tables exist; rejects when they cannot be created. */
    private readonly ready: () => Promise<void>,
    /** Drops expired rows now and then; never waits, never throws. */
    private readonly purge: () => void,
  ) {}

  private fullKey(k: K): string {
    return `${this.namespace}:${serializeKey(k)}`;
  }

  async get(key: K): Promise<V | undefined> {
    await this.ready();
    const rows = await this.db.query<{ value: string }>(
      `SELECT value FROM ${KV_TABLE}
       WHERE namespace = $1 AND key = $2
         AND (expires_at IS NULL OR expires_at > NOW())`,
      [this.namespace, this.fullKey(key)],
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    try {
      return JSON.parse(row.value) as V;
    } catch {
      return undefined;
    }
  }

  async set(key: K, value: V, opts?: { ttlMs?: number }): Promise<void> {
    await this.ready();
    const serialized = JSON.stringify(value);
    const expiresAt =
      opts?.ttlMs !== undefined && opts.ttlMs > 0
        ? new Date(Date.now() + opts.ttlMs).toISOString()
        : null;
    await this.db.query(
      `INSERT INTO ${KV_TABLE} (namespace, key, value, expires_at)
       VALUES ($1, $2, $3, $4::timestamptz)
       ON CONFLICT (namespace, key)
       DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`,
      [this.namespace, this.fullKey(key), serialized, expiresAt],
    );
    if (expiresAt !== null) this.purge();
  }

  async delete(key: K): Promise<void> {
    await this.ready();
    await this.db.query(
      `DELETE FROM ${KV_TABLE} WHERE namespace = $1 AND key = $2`,
      [this.namespace, this.fullKey(key)],
    );
  }
}

// ---------------------------------------------------------------------------
// PostgresCounterStore
// ---------------------------------------------------------------------------

class PostgresCounterStore<K> implements CounterStore<K> {
  constructor(
    private readonly db: Database,
    private readonly namespace: string,
    /** Resolves once the tables exist; rejects when they cannot be created. */
    private readonly ready: () => Promise<void>,
    /** Drops expired rows now and then; never waits, never throws. */
    private readonly purge: () => void,
  ) {}

  private fullKey(k: K): string {
    return `${this.namespace}:${serializeKey(k)}`;
  }

  async incr(key: K, by: number, windowMs: number): Promise<number> {
    await this.ready();
    const windowStart = Math.floor(Date.now() / windowMs) * windowMs;
    const expiresAt = new Date(windowStart + windowMs).toISOString();
    const fk = this.fullKey(key);

    // One statement: ON CONFLICT DO UPDATE locks the row, so concurrent
    // writers to the same bucket are serialised by PostgreSQL itself.
    const rows = await this.db.query<{ count: string | number }>(
      `INSERT INTO ${COUNTER_TABLE} (namespace, key, window_start, count, expires_at)
       VALUES ($1, $2, $3, $4, $5::timestamptz)
       ON CONFLICT (namespace, key, window_start)
       DO UPDATE SET count = ${COUNTER_TABLE}.count + EXCLUDED.count
       RETURNING count`,
      [
        this.namespace,
        fk,
        windowStart,
        Math.max(1, Math.round(by)),
        expiresAt,
      ],
    );
    this.purge();

    if (rows.length === 0) return 0;
    const row = rows[0];
    if (row === undefined) return 0;
    const value = typeof row.count === "number" ? row.count : Number(row.count);
    return Number.isFinite(value) ? value : 0;
  }
}

// ---------------------------------------------------------------------------
// PostgresStoreFactory
// ---------------------------------------------------------------------------

export interface PostgresStoreFactoryOptions {
  /** Database connection (project's `Database` interface). */
  db: Database;
  /** Optional logger. */
  logger?: Logger;
}

/**
 * Factory producing namespace-isolated Postgres-backed stores.
 * Automatically creates backing tables on first use (idempotent).
 */
export class PostgresStoreFactory implements StoreFactory {
  private readonly db: Database;
  private readonly logger?: Logger;
  private initPromise: Promise<void> | undefined;
  private nextPurgeAt = Date.now() + PURGE_INTERVAL_MS;

  constructor(options: PostgresStoreFactoryOptions) {
    this.db = options.db;
    this.logger = options.logger;
  }

  /**
   * Starts creating the tables without waiting for them. A failure is logged
   * in {@link init} and reported by the first operation on the store; here it
   * must not become an unhandled rejection, which would end the process.
   */
  private warmUp(): void {
    this.init().catch(() => {
      /* logged in init(), retried by the next operation */
    });
  }

  /** Expired rows are filtered when read; this keeps them from piling up. */
  private purgeExpired(): void {
    if (Date.now() < this.nextPurgeAt) return;
    this.nextPurgeAt = Date.now() + PURGE_INTERVAL_MS;
    for (const table of [KV_TABLE, COUNTER_TABLE]) {
      this.db.query(`DELETE FROM ${table} WHERE expires_at < NOW()`).catch((err: unknown) => {
        this.logger?.warn("PostgresStoreFactory: failed to drop expired rows", {
          table,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  private async init(): Promise<void> {
    if (this.initPromise === undefined) {
      this.initPromise = ensureTables(this.db).catch((err) => {
        this.logger?.warn(
          "PostgresStoreFactory: failed to create backing tables",
          {
            error: err instanceof Error ? err.message : String(err),
          },
        );
        // Allow retry on next access
        this.initPromise = undefined;
        throw err;
      });
    }
    return this.initPromise;
  }

  keyValue<K, V>(namespace: string): Store<K, V> {
    this.warmUp();
    return new PostgresStore<K, V>(this.db, namespace, () => this.init(), () => this.purgeExpired());
  }

  counter<K>(namespace: string): CounterStore<K> {
    this.warmUp();
    return new PostgresCounterStore<K>(this.db, namespace, () => this.init(), () => this.purgeExpired());
  }

  backing(): "postgres" {
    return "postgres";
  }
}
