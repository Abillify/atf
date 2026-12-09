// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Durable state of the adaptive router (`adaptive_routing_cells`).
 *
 * The router keeps learning in memory; this layer shares it. Each process
 * writes the CHANGES it made (`alpha = alpha + delta`), never absolute values,
 * so replicas learning at the same time add up instead of overwriting each
 * other, and it periodically reads the shared state back. It starts on the
 * first adaptive call, so deployments that never use the strategy never touch
 * the table. Every database failure is logged and ignored: routing continues
 * on what the process knows.
 *
 * The rows hold counts keyed by pool, request type and member — no request
 * text and no user or tenant identifiers.
 */

import type { Database } from "../db/database.js";
import type { Logger } from "../observability/logger.js";
import {
  REQUEST_TYPES,
  type AdaptiveRouter,
  type CellDelta,
  type CellRow,
  type RequestType,
} from "./adaptive-router.js";

export interface AdaptiveStateStore {
  /** The most recently updated cells, at most `limit`. */
  load(limit: number): Promise<CellRow[]>;
  /** Adds the deltas to the stored cells, creating missing ones from the prior (1, 1). */
  applyDeltas(deltas: readonly CellDelta[]): Promise<void>;
}

interface CellRecord {
  pool_key: string;
  request_type: string;
  member: string;
  alpha: number | string;
  beta: number | string;
}

const isRequestType = (value: string): value is RequestType =>
  (REQUEST_TYPES as readonly string[]).includes(value);

export class PostgresAdaptiveStateStore implements AdaptiveStateStore {
  constructor(private readonly db: Database) {}

  async load(limit: number): Promise<CellRow[]> {
    const run = <T>(cb: (db: Database) => Promise<T>): Promise<T> =>
      this.db.withOperator ? this.db.withOperator(cb) : cb(this.db);
    const rows = await run((db) =>
      db.query<CellRecord>(
        `SELECT pool_key, request_type, member, alpha, beta
           FROM adaptive_routing_cells
          ORDER BY updated_at DESC
          LIMIT $1`,
        [limit],
      ),
    );
    const out: CellRow[] = [];
    for (const row of rows) {
      const alpha = Number(row.alpha);
      const beta = Number(row.beta);
      if (!isRequestType(row.request_type) || !Number.isFinite(alpha) || !Number.isFinite(beta)) {
        continue;
      }
      out.push({
        poolKey: row.pool_key,
        requestType: row.request_type,
        member: row.member,
        alpha,
        beta,
      });
    }
    return out;
  }

  async applyDeltas(deltas: readonly CellDelta[]): Promise<void> {
    if (deltas.length === 0) return;
    const run = <T>(cb: (db: Database) => Promise<T>): Promise<T> =>
      this.db.withOperator ? this.db.withOperator(cb) : cb(this.db);
    await run(async (db) => {
      for (const d of deltas) {
        await db.query(
          `INSERT INTO adaptive_routing_cells (pool_key, request_type, member, alpha, beta)
           VALUES ($1, $2, $3, GREATEST(1, 1 + $4::float8), GREATEST(1, 1 + $5::float8))
           ON CONFLICT (pool_key, request_type, member) DO UPDATE
             SET alpha = GREATEST(1, adaptive_routing_cells.alpha + $4::float8),
                 beta = GREATEST(1, adaptive_routing_cells.beta + $5::float8),
                 updated_at = now()`,
          [d.poolKey, d.requestType, d.member, d.dAlpha, d.dBeta],
        );
      }
    });
  }
}

export interface AdaptivePersistenceOptions {
  /** Seconds between flush + refresh rounds. Default 30. */
  intervalMs?: number;
  /** Cells loaded from the store. Default 5000. */
  loadLimit?: number;
}

/** Lazily started sync loop between a router and a store. */
export class AdaptivePersistence {
  private timer: ReturnType<typeof setInterval> | undefined;
  private started = false;
  private busy = false;
  private readonly intervalMs: number;
  private readonly loadLimit: number;

  constructor(
    private readonly router: AdaptiveRouter,
    private readonly store: AdaptiveStateStore,
    private readonly logger: Pick<Logger, "warn"> | undefined,
    options: AdaptivePersistenceOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? 30_000;
    this.loadLimit = options.loadLimit ?? 5_000;
  }

  /** Hooks the router so the first adaptive call starts the loop. */
  attach(): void {
    this.router.onUse = () => this.start();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    void this.syncOnce();
    this.timer = setInterval(() => void this.syncOnce(), this.intervalMs);
    // A pending sync must never keep the process alive.
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** One round: write local changes, then merge the shared state. */
  async syncOnce(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    const deltas = this.router.takeDeltas();
    try {
      await this.store.applyDeltas(deltas);
    } catch (error) {
      this.router.restoreDeltas(deltas);
      this.warn("write", error);
    }
    try {
      this.router.mergeRemote(await this.store.load(this.loadLimit));
    } catch (error) {
      this.warn("read", error);
    } finally {
      this.busy = false;
    }
  }

  /** Stops the loop and writes what is left. */
  async stop(): Promise<void> {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    this.router.onUse = undefined;
    const deltas = this.router.takeDeltas();
    try {
      await this.store.applyDeltas(deltas);
    } catch (error) {
      this.warn("write", error);
    }
  }

  private warn(phase: string, error: unknown): void {
    this.logger?.warn("Adaptive routing state sync failed; continuing in memory", {
      phase,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
