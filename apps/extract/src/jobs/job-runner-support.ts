// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * jobs/job-runner-support.ts
 *
 * Small shared helpers of the job runner.
 *
 * Moved out of `job-runner.ts` unchanged: the functions close over the runner's
 * environment ({@link RunnerEnv}) exactly as they closed over `createJobRunner`.
 */

import type { JobRunOutcome } from "./worker.js";
import type { RunnerEnv } from "./job-runner-env.js";

export type Support = ReturnType<typeof createSupport>;

export function createSupport(env: RunnerEnv) {
  const { assertLive, clock, maxTransientWaitMs, sleep } = env;

  /**
   * Wait for `retryAt` when it falls within the run's transient-wait budget
   * (retry with backoff first, pause only after JOB_MAX_TRANSIENT_WAIT), else
   * return the `paused(dependency)` outcome with the auto-resume instant.
   */
  async function waitOrPause(
    stall: { since: number | null },
    retryAt: Date,
    signal: AbortSignal,
    withRetryAt: boolean,
  ): Promise<JobRunOutcome | null> {
    const nowMs = clock().getTime();
    if (stall.since === null) stall.since = nowMs;
    if (retryAt.getTime() - stall.since <= maxTransientWaitMs) {
      await sleep(Math.max(0, retryAt.getTime() - nowMs), signal);
      assertLive();
      return null;
    }
    return withRetryAt
      ? { status: "paused", reason: "dependency", retryAt }
      : { status: "paused", reason: "dependency" };
  }

  return { waitOrPause };
}
