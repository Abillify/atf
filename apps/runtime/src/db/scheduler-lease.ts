// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Cluster-wide lease for periodic jobs (`scheduler_leases`, migration 68).
 *
 * Every Runtime replica runs the same timers, phase-shifted by its start time.
 * A plain advisory lock held during a run only stops overlapping runs; the next
 * replica's tick a few minutes later would still run the job again. The lease
 * records when the job last ran and claims the next run atomically:
 *
 *   INSERT … ON CONFLICT (name) DO UPDATE … WHERE last_run_at <= now() - interval
 *
 * The row lock of that single statement serialises concurrent claims, and only
 * the claim that actually changed the row returns it. So each interval runs the
 * job exactly once across the cluster, on whichever replica ticks first.
 */
import type { Database } from "./database.js";

export const SCHEDULER_LEASE_SQL = `INSERT INTO scheduler_leases (name, last_run_at, holder)
VALUES ($1, now(), $3)
ON CONFLICT (name) DO UPDATE
   SET last_run_at = now(), holder = EXCLUDED.holder
 WHERE scheduler_leases.last_run_at <= now() - make_interval(secs => $2)
RETURNING name`;

/**
 * Claims the run of `name` for this interval. `minIntervalMs` is the shortest
 * gap accepted between two runs anywhere in the cluster; pass slightly less
 * than the timer interval so clock jitter cannot skip a run.
 */
export async function claimSchedulerLease(
  db: Database,
  name: string,
  minIntervalMs: number,
  holder: string,
): Promise<boolean> {
  const rows = await db.query<{ name: string }>(SCHEDULER_LEASE_SQL, [
    name,
    Math.max(0, minIntervalMs) / 1000,
    holder,
  ]);
  return rows.length > 0;
}
