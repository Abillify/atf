// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Periodic recomputation of the governance posture report
 * (`src/compliance/posture-monitor.ts`, ADR 0078 decision 7, WS24-T13).
 *
 * The posture report is otherwise built on demand (monitoring route,
 * `/metrics` probe, CLI). Continuous control monitoring needs it computed on
 * a cadence instead: drift between two operator actions then surfaces within
 * one interval rather than whenever someone next asks. The monitor keeps the
 * latest report in memory and hands every fresh report to `onReport`, which
 * is the seam where per-control change detection (audit event, metric) hooks
 * in — the monitor itself observes nothing beyond logging a failed round.
 *
 * Interval: there is no existing setting that governs LOCAL recomputation
 * (`posturePeerIntervalMs` paces remote peer probes, `auditAnchorIntervalMs`
 * paces anchoring — reusing either would couple unrelated cadences), so the
 * interval is a fixed constant in code, justified in ADR 0078. No env
 * variable: the configuration surface stays closed until WS-27.
 *
 * A failed recomputation never kills the timer and never throws out of the
 * tick: the previous report stays available and the next round is attempted
 * on schedule (fail-visible via `onError`, fail-safe by construction).
 */

import type { PostureReport } from "./posture.js";

/** Fixed recomputation interval: 15 minutes (ADR 0078 decision 7). */
export const DEFAULT_POSTURE_MONITOR_INTERVAL_MS = 15 * 60_000;

export interface PostureMonitorOptions {
  /** Builds the current report from the live runtime facts. May throw. */
  report: () => PostureReport;
  /** Called with every successfully computed report, oldest first. */
  onReport?: (report: PostureReport) => void;
  /** Called when a recomputation throws; the monitor keeps running. */
  onError?: (error: unknown) => void;
  /** Interval between recomputations in ms. Default 15 minutes. */
  intervalMs?: number;
}

/**
 * One recomputation: builds the report, notifies `onReport`, and returns it.
 * Returns `undefined` when the build threw (reported through `onError`).
 * Never throws itself, so a timer tick cannot die.
 */
export function recomputePostureOnce(options: PostureMonitorOptions): PostureReport | undefined {
  try {
    const report = options.report();
    options.onReport?.(report);
    return report;
  } catch (error) {
    options.onError?.(error);
    return undefined;
  }
}

/**
 * Starts the periodic recomputation; the returned function stops it. The
 * first round runs immediately so the monitor has a baseline without waiting
 * a full interval. The timer is unref'd — it never keeps the process alive.
 */
export function startPostureMonitor(options: PostureMonitorOptions): () => void {
  const intervalMs = options.intervalMs ?? DEFAULT_POSTURE_MONITOR_INTERVAL_MS;
  const timer = setInterval(() => void recomputePostureOnce(options), intervalMs);
  (timer as { unref?: () => void }).unref?.();
  recomputePostureOnce(options);
  return () => clearInterval(timer);
}
