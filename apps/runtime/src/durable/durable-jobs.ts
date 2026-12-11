// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type { Logger } from "../observability/logger.js";
import type { JobRecord, JobStore } from "../graph/job-store.js";
import type { RequestContext } from "../types/monitoring.js";
import { DurableRun } from "./durable-run.js";
import type { DurableRunStore } from "./run-store.js";

const RESUME_POLL_MS = 5_000;

/** The job side of durable runs: one run per job, under the job's id. */
export class DurableJobs {
  /**
   * Bearer tokens of the jobs suspended by this process. They are never
   * stored; a job that continues elsewhere, or after a restart, runs without
   * one, as any recovered job does.
   */
  private readonly tokens = new Map<string, string>();

  constructor(
    readonly store: DurableRunStore,
    private readonly logger?: Logger,
  ) {}

  /** Undefined when an earlier attempt's journal no longer exists. */
  async open(
    jobId: string,
    ctx: RequestContext,
    resuming: boolean,
    abort: () => void,
  ): Promise<DurableRun | undefined> {
    return DurableRun.open(
      this.store,
      {
        runId: jobId,
        resuming,
        ...(ctx.clientId !== undefined ? { tenantId: ctx.clientId } : {}),
        ...(ctx.userId !== undefined ? { userId: ctx.userId } : {}),
      },
      abort,
    );
  }

  async suspend(jobId: string, ctx: RequestContext): Promise<void> {
    if (ctx.ssoToken !== "") this.tokens.set(jobId, ctx.ssoToken);
    await this.store.suspend(jobId);
  }

  async close(jobId: string): Promise<void> {
    this.tokens.delete(jobId);
    await this.store.close(jobId);
  }

  /** The caller's token, if the job was suspended by this process. */
  takeToken(jobId: string): string | undefined {
    const token = this.tokens.get(jobId);
    this.tokens.delete(jobId);
    return token;
  }

  /** Looks for jobs to continue every few seconds, and for abandoned journals. */
  start(deps: {
    jobStore: JobStore;
    run: (job: JobRecord) => Promise<void>;
    sweepMs: number;
    /** How long a job can exist; a journal older than that has no job. */
    maxAgeMs: number;
  }): void {
    let busy = false;
    const tick = async (): Promise<void> => {
      if (busy) return;
      busy = true;
      try {
        await this.resumeDecided(deps.jobStore, deps.run, 2 * deps.sweepMs);
        await this.store.purge(Date.now() - deps.maxAgeMs);
      } catch (err) {
        this.logger?.warn("Durable run sweep failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        busy = false;
      }
    };
    setInterval(() => void tick(), Math.min(RESUME_POLL_MS, deps.sweepMs)).unref?.();
  }

  /**
   * Continues the jobs whose approvals are decided. The process that
   * suspended a job, and so has its token, goes first; others take it over
   * after `graceMs`.
   */
  async resumeDecided(
    jobStore: JobStore,
    run: (job: JobRecord) => Promise<void>,
    graceMs: number,
  ): Promise<string[]> {
    const now = Date.now();
    const resumed: string[] = [];
    const late = new Set(await this.store.resumable(now, now - graceMs));
    for (const jobId of await this.store.resumable(now, now)) {
      if (!this.tokens.has(jobId) && !late.has(jobId)) continue;
      if (!(await this.store.claim(jobId))) continue;
      const job = await jobStore.resume(jobId);
      if (job === undefined) {
        // Cancelled or expired while it waited.
        await this.close(jobId);
        continue;
      }
      resumed.push(jobId);
      void run(job).catch((err: unknown) => {
        this.logger?.warn("Resumed job failed", {
          jobId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
    return resumed;
  }
}
