// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Background jobs that legitimately span tenants must run under the explicit
 * operator context (ADR 0061), never owner exemption, and each maintenance run
 * leaves a structured audit entry. These tests pin that contract on the two
 * reapers that write tenant-scoped tables: the stats buffer (flush + weekly
 * retention prune over vs_ingest_stats / vs_search_stats) and the revision TTL
 * cleaner.
 */

import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createStatsBuffer } from "../src/stats-buffer.js";
import { createRevisionTtlCleaner } from "../src/revision-ttl-cleaner.js";
import type { RevisionStore } from "../src/revision-store.js";

interface RecordedCall {
  sql: string;
  params: unknown[] | undefined;
}

/** A pooled connection that records every statement it is asked to run. */
function recordingPool() {
  const calls: RecordedCall[] = [];
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    return { rows: [], rowCount: 0 };
  });
  const release = vi.fn();
  const pool = {
    connect: async () => ({ query, release }),
    query,
  } as unknown as import("pg").Pool;
  return { pool, calls, query, release };
}

/** A pino logger that collects emitted records instead of writing them out. */
function collectingLogger(level: "info" | "silent" = "info") {
  const records: Array<Record<string, unknown>> = [];
  const logger = pino({ level }, { write: (line: string) => records.push(JSON.parse(line)) });
  return { logger, records };
}

/**
 * Assert that the statement matching `insertNeedle` runs inside a transaction
 * that turned the operator scope on — BEGIN → set_config(operator_scope,'on') →
 * INSERT → COMMIT — rather than as a bare statement relying on owner exemption.
 */
function expectOperatorTxAround(calls: RecordedCall[], needle: string): void {
  const insertIdx = calls.findIndex((c) => c.sql.includes(needle));
  expect(insertIdx, `no statement containing ${needle}`).toBeGreaterThan(-1);
  let beginIdx = -1;
  for (let i = insertIdx - 1; i >= 0; i--) {
    if (calls[i]?.sql === "BEGIN") {
      beginIdx = i;
      break;
    }
  }
  let commitIdx = -1;
  for (let i = insertIdx + 1; i < calls.length; i++) {
    if (calls[i]?.sql === "COMMIT") {
      commitIdx = i;
      break;
    }
  }
  expect(beginIdx, "INSERT is not preceded by BEGIN").toBeGreaterThanOrEqual(0);
  expect(commitIdx, "INSERT is not followed by COMMIT").toBeGreaterThan(insertIdx);
  const between = calls.slice(beginIdx + 1, commitIdx);
  const guc = between.find((c) => c.sql.includes("app.operator_scope"));
  expect(guc, "transaction does not set app.operator_scope").toBeDefined();
  expect(guc?.params?.[1], "operator scope was not turned on").toBe("on");
}

describe("stats buffer runs under operator scope", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("flushes pending rows inside an operator-scope transaction", async () => {
    const { pool, calls } = recordingPool();
    const { logger } = collectingLogger("silent");
    const buffer = createStatsBuffer(pool, logger, 0, 8 * 24 * 60 * 60 * 1000);

    buffer.recordIngest({
      tenant_id: "tenant-a",
      collection: "docs",
      operation: "ingest",
      reference: "doc-1",
      duration_ms: 5,
      chunks_processed: 3,
    });
    await buffer.flush();

    expectOperatorTxAround(calls, "INSERT INTO vs_ingest_stats");
  });

  it("prunes retention inside an operator-scope transaction and logs an audit entry", async () => {
    const { pool, calls } = recordingPool();
    const { logger, records } = collectingLogger("info");
    // Flush interval beyond the prune window so only the weekly prune fires.
    const buffer = createStatsBuffer(pool, logger, 30, 8 * 24 * 60 * 60 * 1000);

    await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60 * 1000);

    // Match the retention DELETE specifically — the schema-DDL path also runs
    // a `tenant_id IS NULL` backfill DELETE, which lives in its own (non-
    // operator) transaction and is not what this test pins.
    expectOperatorTxAround(calls, "DELETE FROM vs_ingest_stats WHERE timestamp");
    const audit = records.find(
      (r) => r.event === "operator_run" && r.job === "stats_retention_prune",
    );
    expect(audit, "retention prune did not emit a per-run audit entry").toBeDefined();
    expect(audit?.retentionDays).toBe(30);

    await buffer.close();
  });
});

describe("revision TTL cleaner audits each operator run", () => {
  it("emits a per-run audit entry naming the operator sweep", async () => {
    const { logger, records } = collectingLogger("info");
    const store = {
      reapExpired: vi.fn(async () => ({ ok: true as const, result: { reaped: 2 } })),
    } as unknown as RevisionStore;
    const cleaner = createRevisionTtlCleaner(store, { intervalMs: 0, logger });

    const reaped = await cleaner.runOnce();

    expect(reaped).toBe(2);
    const audit = records.find(
      (r) => r.event === "operator_run" && r.job === "revision_ttl_sweep",
    );
    expect(audit, "TTL sweep did not emit a per-run audit entry").toBeDefined();
    expect(audit?.reaped).toBe(2);
  });
});
