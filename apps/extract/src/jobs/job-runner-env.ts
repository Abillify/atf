// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * jobs/job-runner-env.ts
 *
 * The environment `createJobRunner` builds once and hands to the parts of the
 * runner that were split out of it. Everything in here used to be a local of
 * the one closure.
 */

import type { VisionClient } from "../vision/client.js";
import type { SummaryClient } from "../summary/client.js";
import type { JobRunnerDeps } from "./job-runner-config.js";
import type { RunScope } from "./job-runner-stages.js";

type OrNull<T> = NonNullable<T> | null;

export interface RunnerEnv {
  events: JobRunnerDeps["events"];
  scope: () => RunScope;
  store: JobRunnerDeps["store"];
  config: JobRunnerDeps["config"];
  logger: JobRunnerDeps["logger"];
  stageHash: (parts: ReadonlyArray<string | number>) => string;
  vision: VisionClient;
  assertLive: () => void;
  clock: NonNullable<JobRunnerDeps["now"]>;
  deps: JobRunnerDeps;
  identifier: OrNull<JobRunnerDeps["identifier"]>;
  maxTransientWaitMs: number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  fastPathEnabled: boolean;
  fastPathMaxInkRatio: number;
  metrics: OrNull<JobRunnerDeps["metrics"]>;
  summaryClient: SummaryClient | null;
  emitter: OrNull<JobRunnerDeps["emitter"]>;
  sourceStore: OrNull<JobRunnerDeps["sourceStore"]>;
  ocr: OrNull<JobRunnerDeps["ocr"]>;
  withRunSignal: <T extends { signal?: AbortSignal | undefined }>(input: T) => T;
  // ENV_MEMBERS
}
