// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the periodic posture monitor (`src/compliance/posture-monitor.ts`).
 *
 * The tick logic is tested through {@link recomputePostureOnce} (deterministic,
 * no timers); the timer lifecycle through a short real interval.
 */

import { describe, expect, test } from "bun:test";
import {
  DEFAULT_POSTURE_MONITOR_INTERVAL_MS,
  recomputePostureOnce,
  startPostureMonitor,
  type PostureMonitorOptions,
} from "../posture-monitor.js";
import type { PostureReport } from "../posture.js";

function report(score: number): PostureReport {
  return {
    generatedAt: "2026-02-01T12:00:00.000Z",
    operationalProfile: "production",
    preset: null,
    status: score >= 100 ? "ok" : "warn",
    score,
    summary: { ok: 1, warn: score >= 100 ? 0 : 1, fail: 0 },
    checks: [{ id: "evidence_key", area: "evidence", status: "ok", message: "ok", weight: 3 }],
    productionGate: { fatal: [], warnings: [] },
  };
}

describe("posture monitor", () => {
  test("default interval is 15 minutes, no env involved", () => {
    expect(DEFAULT_POSTURE_MONITOR_INTERVAL_MS).toBe(15 * 60_000);
  });

  test("one recomputation delivers the fresh report to onReport", () => {
    const seen: PostureReport[] = [];
    const result = recomputePostureOnce({ report: () => report(100), onReport: (r) => seen.push(r) });
    expect(result?.score).toBe(100);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.score).toBe(100);
  });

  test("negative: a throwing build is reported, keeps the old state, never throws", () => {
    const errors: unknown[] = [];
    const options: PostureMonitorOptions = {
      report: () => {
        throw new Error("flow registry exploded");
      },
      onError: (e) => errors.push(e),
    };
    expect(recomputePostureOnce(options)).toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain("flow registry exploded");
    // A second failing round is reported again — the monitor does not give up.
    expect(recomputePostureOnce(options)).toBeUndefined();
    expect(errors).toHaveLength(2);
  });

  test("negative: a throwing onReport is reported through onError too", () => {
    const errors: unknown[] = [];
    const result = recomputePostureOnce({
      report: () => report(90),
      onReport: () => {
        throw new Error("listener exploded");
      },
      onError: (e) => errors.push(e),
    });
    expect(result).toBeUndefined();
    expect(errors).toHaveLength(1);
  });

  test("a recovering round delivers again after a failure", () => {
    const errors: unknown[] = [];
    const seen: PostureReport[] = [];
    let broken = true;
    const options: PostureMonitorOptions = {
      report: () => {
        if (broken) throw new Error("temporarily unavailable");
        return report(100);
      },
      onReport: (r) => seen.push(r),
      onError: (e) => errors.push(e),
    };
    expect(recomputePostureOnce(options)).toBeUndefined();
    broken = false;
    expect(recomputePostureOnce(options)?.score).toBe(100);
    expect(errors).toHaveLength(1);
    expect(seen).toHaveLength(1);
  });

  test("start runs one round immediately, repeats on the interval, stop ends it", async () => {
    let count = 0;
    const stop = startPostureMonitor({
      report: () => {
        count += 1;
        return report(100);
      },
      intervalMs: 15,
    });
    expect(count).toBe(1); // immediate baseline round
    await new Promise((resolve) => setTimeout(resolve, 55));
    stop();
    const afterStop = count;
    expect(afterStop).toBeGreaterThanOrEqual(3);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(count).toBe(afterStop); // stopped, no further rounds
  });
});
