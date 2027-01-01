// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * jobs/job-runner-docpass.ts
 *
 * The strictly ordered document pass over the staged pages.
 *
 * Moved out of `job-runner.ts` unchanged: the functions close over the runner's
 * environment ({@link RunnerEnv}) exactly as they closed over `createJobRunner`.
 */

import type { PageRecord } from "@atf/extract-contract/v2";
import type { JobRow } from "../persistence/types.js";
import type { JobRunOutcome } from "./worker.js";
import { BudgetExhaustedError, StageNotDueError, TransientStageError, type BudgetLedger, type StageRunner } from "./stage-runner.js";
import type { PreparedAnalyzer } from "./page-analyzer.js";
import { createDocumentPass, parseDocpassState, type DocpassState } from "./docpass/document-pass.js";
import type { SummaryGenerator } from "../summary/generator.js";
import { DOCPASS_STAGE, EMITTED_STAGE } from "./job-runner-stages.js";
import type { RunnerEnv } from "./job-runner-env.js";
import type { PageSteps } from "./job-runner-page-steps.js";

export type Docpass = ReturnType<typeof createDocpass>;

export function createDocpass(env: RunnerEnv, pageSteps:PageSteps) {
  const { runPageAnalysis } = pageSteps;
  const { assertLive, logger, metrics, scope, stageHash, store } = env;

  /**
   * The strictly-ordered streaming document pass.
   *
   * ## Why a separate ordered phase
   *
   * The per-page vision/crops/figure2 stages ran concurrently, which is correct
   * because they are order-independent. S7 is not: page N's `sectionPath` is the
   * heading stack from pages 1..N-1, a table on page N merges only if page N-1
   * left one open, furniture is a rolling window, and the identifier index and
   * refs accumulate across the whole document. So this phase runs once, after
   * the concurrent window has driven every page to the `emitted` cursor (its
   * BASE record staged), and folds the pages in strict ascending order.
   *
   * ## Resume is exact and idempotent
   *
   * For each page the three writes — the enriched emit payload, the running
   * state after the page, and the page's `docpass` checkpoint — commit in ONE
   * transaction. A crash therefore leaves either all three or none: on resume
   * the pass continues from `lastPage + 1`, whose emit payload is guaranteed to
   * still be the BASE record, so `applyPage` never runs twice over an already
   * enriched record. A summary pause returns before the page commits, for the
   * same reason (the summaries produced so far are checkpointed stages and are
   * reused without a model call). Each page reads exactly its own outbox row —
   * no per-page scan over the whole outbox (the old O(N²) pattern).
   */
  async function runDocumentPass(args: {
    job: JobRow;
    /** First page of the job's `pages` window (1 without one). */
    firstPage: number;
    pageCount: number;
    analyzer: PreparedAnalyzer | null;
    stageRunner: StageRunner;
    budget: BudgetLedger;
    summaryGenerator: SummaryGenerator | null;
    /** DOCX authoritative heading levels, or null. */
    headingLevelHints: ReadonlyMap<string, number> | null;
    /** The source states its own structure (Markdown); see DocumentPassConfig. */
    authoredStructure?: boolean;
  }): Promise<JobRunOutcome> {
    const {
      job,
      firstPage,
      pageCount,
      analyzer: preparedAnalyzer,
      stageRunner,
      summaryGenerator,
    } = args;
    const { fence, stand } = scope();

    // Rehydrate the running state from the last finished page.
    const persisted = await store.latestDocpassState(job.id);
    const initial: DocpassState = parseDocpassState(persisted?.state ?? null);
    const pass = createDocumentPass(
      initial,
      {
        ...(args.headingLevelHints !== null
          ? { headingLevelHints: args.headingLevelHints }
          : {}),
        ...(args.authoredStructure === true ? { authoredStructure: true } : {}),
      },
    );
    // A `pages` window starts at `firstPage`; a resume continues after the last
    // page the pass finished (never before the window).
    const resumeFrom = Math.max(firstPage - 1, initial.lastPage) + 1;

    // Whether the summary pass still needs to run its document-end finalize. If
    // the whole per-page loop was already done on a prior run (resumeFrom >
    // pageCount) we still finalize, because a resume may have stopped between
    // the last page and the chapter/document summaries.
    if (resumeFrom > pageCount) {
      return finalizeSummaries(pass, pageCount);
    }

    for (let page = resumeFrom; page <= pageCount; page++) {
      assertLive();
      const pageStarted = Date.now();
      // The BASE record was staged by the emitted stage. A missing record means
      // the page failed permanently upstream; skip it but keep the state moving.
      const baseRow = await store.getStage("page", {
        job_id: job.id,
        page,
        stage: EMITTED_STAGE,
      });
      const emitRow = await store.getEmitBatch(job.id, page);
      const payload = emitRow?.payload as
        | { record?: PageRecord }
        | null
        | undefined;
      const record = payload?.record;
      if (
        baseRow === null ||
        baseRow.status !== "done" ||
        record === undefined
      ) {
        logger.debug(
          { jobId: job.id, page },
          "Document pass: no base record for page; skipping",
        );
        // Advance the checkpoint so a resume does not re-examine this page.
        await stageRunner.runStage<{ page: number }, null>({
          unit: "page",
          key: { job_id: job.id, page, stage: DOCPASS_STAGE },
          inputHash: stageHash(["docpass", job.source_sha256, page, "skip"]),
          fn: async () => ({ raw: null, parsed: { page } }),
        });
        continue;
      }

      // This page's deterministic S2 geometry (heading heights, furniture
      // bands). Best-effort and never throws; null when unavailable.
      const analysis = await runPageAnalysis(preparedAnalyzer, page);
      // Page N+1's BASE record (staged, untouched until N+1 commits), read
      // only to see whether this page's last paragraph runs over the break.
      const nextRecord =
        page < pageCount
          ? ((
              (await store.getEmitBatch(job.id, page + 1))?.payload as
                | { record?: PageRecord }
                | null
                | undefined
            )?.record ?? null)
          : null;
      const applied = pass.applyPage(record, analysis, nextRecord);

      // ── Summary hierarchy ─────────────────
      // A section that closed on this page gets its summary now. A text-LLM
      // outage pauses the job on dependency, a budget exhaustion on budget.
      // Nothing of this page is committed before the summaries succeed, so the
      // resume re-applies the page to its untouched base record.
      if (summaryGenerator !== null && applied.closedSections.length > 0) {
        try {
          await summaryGenerator.onSectionsClosed(applied.closedSections, pass);
        } catch (err) {
          const outcome = summaryPauseOutcome(err, job.id, page);
          if (outcome !== null) return outcome;
          throw err;
        }
      }

      // Enriched payload + state after this page + docpass checkpoint: one
      // transaction, so the resume point and the enriched
      // record can never disagree.
      await store.commitDocpassPage(
        job.id,
        {
          page,
          payload: {
            ...(payload ?? {}),
            type: "page",
            page,
            record: applied.record,
          },
          state: pass.snapshot(),
          checkpoint: {
            job_id: job.id,
            page,
            stage: DOCPASS_STAGE,
            input_hash: stageHash(["docpass", job.source_sha256, page]),
            status: "done",
            output: { raw: null, parsed: { page }, stand },
            next_attempt_at: null,
            error: null,
          },
        },
        fence,
      );
      // The docpass checkpoint is written in the page's own transaction above,
      // not through the stage runner, so its metric is recorded here.
      metrics?.recordStage?.({
        stage: DOCPASS_STAGE,
        outcome: "done",
        durationMs: Date.now() - pageStarted,
      });
      // No `page` event is published here: the concurrent phase already emitted
      // one per page for the SSE/callback stream.
    }

    logger.info({ jobId: job.id, pages: pageCount }, "Document pass complete");

    // ── document-end summaries (chapter + document, and any still-open
    //    section) — a checkpointed stage each, after the last page.
    return finalizeSummaries(pass, pageCount);

    /**
     * Produce the document-end summaries (still-open sections, chapters, the
     * document) via the generator, persisting the final state. Returns a pause
     * outcome when the text-LLM is unreachable or the budget ran out, else
     * `completed`. A no-generator deployment is an immediate `completed`.
     */
    async function finalizeSummaries(
      finalPass: import("./docpass/document-pass.js").DocumentPass,
      last: number,
    ): Promise<JobRunOutcome> {
      if (summaryGenerator === null) return { status: "completed" };
      const outline = finalPass.outline(last);
      try {
        await summaryGenerator.finalize(finalPass, outline, last);
      } catch (err) {
        const paused = summaryPauseOutcome(err, job.id, last);
        if (paused !== null) {
          // Keep the summaries produced so far on the final state; the page
          // loop is complete, so this only adds summary nodes.
          await store.saveDocpassState(
            job.id,
            last,
            finalPass.snapshot(),
            fence,
          );
          return paused;
        }
        throw err;
      }
      // Persist the produced chapter/document summaries so the emitter reads
      // them from the latest docpass_state.
      await store.saveDocpassState(job.id, last, finalPass.snapshot(), fence);
      return { status: "completed" };
    }
  }

  /**
   * Map a model-stage failure to a job pause outcome, or `null` when it is not
   * a pause-worthy failure (the caller rethrows). A budget exhaustion pauses on
   * `budget`; a transient model outage pauses on `dependency` with the
   * checkpoint's retry instant, so the auto-resume picks it up once it is due.
   */
  function summaryPauseOutcome(
    err: unknown,
    jobId: string,
    page: number,
  ): JobRunOutcome | null {
    if (err instanceof BudgetExhaustedError) {
      logger.info({ jobId, page }, "Job paused: token budget exhausted");
      return { status: "paused", reason: "budget" };
    }
    if (err instanceof StageNotDueError) {
      return { status: "paused", reason: "dependency", retryAt: err.retryAt };
    }
    if (err instanceof TransientStageError) {
      logger.warn(
        { jobId, page, err: err.message },
        "Job paused: model unreachable",
      );
      return { status: "paused", reason: "dependency" };
    }
    return null;
  }

  return { runDocumentPass, pauseOutcomeOf: summaryPauseOutcome };
}
