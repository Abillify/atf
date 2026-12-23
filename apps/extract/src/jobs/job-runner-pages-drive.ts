// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * jobs/job-runner-pages-drive.ts
 *
 * The page window of a job and the stages of one page.
 *
 * Moved out of `job-runner.ts` unchanged: the functions close over the runner's
 * environment ({@link RunnerEnv}) exactly as they closed over `createJobRunner`.
 */

import type { PageRecord } from "@atf/extract-contract/v2";
import { ExtractError } from "../errors.js";
import { LeaseLostError, type JobRow } from "../persistence/types.js";
import type { StageKey } from "../persistence/extract-queries.js";
import type { VisionPageResult } from "../vision/client.js";
import { parseVisionPage } from "../vision/response.js";
import type { JobRunOutcome } from "./worker.js";
import type { JobEventBus } from "./events.js";
import { BudgetExhaustedError, DEFAULT_BACKOFF, PermanentStageError, TransientStageError, backoffMs, type BudgetLedger, type StageRunner } from "./stage-runner.js";
import { tenantDailyBudgetFailureMessage, type TenantDailyPageBudget } from "./budget.js";
import { classifyRenderedPage, resolvePageSizePt } from "./page-classifier.js";
import { MARKDOWN_BLOCKS_VERSION } from "../pipeline/markdown-blocks.js";
import { renderHash, type DedupRegistry } from "./page-dedup.js";
import type { PreparedAnalyzer } from "./page-analyzer.js";
import type { PreparedSource, PageImage } from "./page-renderer.js";
import { OCR_FALLBACK_WARNING, TRUNCATION_WARNING, buildPageRecord, computeTableBboxes, emptyRecord, errMessage, isCroppable, pageAssetId, refineFigures } from "./job-runner-pages.js";
import { pricingOf, ANALYZED_STAGE, VISION1_STAGE, CROPS_STAGE, EMITTED_STAGE, CURSOR_STAGE, RENDER_LOOKAHEAD_PAGES, type VisionStageParsed } from "./job-runner-stages.js";
import type { RunnerEnv } from "./job-runner-env.js";
import type { Support } from "./job-runner-support.js";
import type { PageSteps } from "./job-runner-page-steps.js";
import type { Figures } from "./job-runner-figures.js";
import type { Staging } from "./job-runner-staging.js";

/** Result of running one page through its stages. */
export interface PageResult {
  completed: boolean;
  paused: boolean;
  /**
   * True when this page's vision model call pushed the tenant over its
   * daily page budget. The page's own
   * checkpoint is persisted — only the JOB fails, so a later manual retry
   * after the day rolls over reuses this page without a model call.
   */
  budgetExceeded?: boolean;
  record: PageRecord;
  assetIds: string[];
  usage: {
    requests: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

export type PagesDrive = ReturnType<typeof createPagesDrive>;

/** Attempts for a page whose request the model refuses. */
const MAX_PAGE_REFUSALS = 4;
/** Refusals that concern this page's request, not the deployment. */
const PAGE_REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 413, 415, 422]);
/** The same refusals in the error text a failed stage row keeps. */
const PAGE_REFUSAL_ERROR = /\bHTTP (?:400|413|415|422)\b/;

const foundNothing = (parsed: { markdown: string; figures: readonly unknown[] }): boolean =>
  parsed.markdown === "" && parsed.figures.length === 0;

export function createPagesDrive(env: RunnerEnv, staging:Staging, figures:Figures, pageSteps:PageSteps, support:Support) {
  const { waitOrPause } = support;
  const { runPageAnalysis, prevPageContextFor, reuseVisionFromPage, runFastPathSummary, tryFastPath } = pageSteps;
  const { runFigurePass2, runTilePass } = figures;
  const { stageCrops, stageEmitRow, lease_guardStageAsset } = staging;
  const { assertLive, clock, config, fastPathEnabled, fastPathMaxInkRatio, logger, metrics, ocr, scope, stageHash, store, vision, withRunSignal } = env;

  /**
   * The ordered scheduler loop with CONTINUOUS REFILL (Phase 11). Keeps up to
   * `pageConcurrency` pages in flight at all times: as soon as a slot frees,
   * the next due pages are claimed, so one slow page never idles the other
   * slots — the previous window scheduler waited for the slowest page of each
   * full window before claiming the next one. Never materialises the full page
   * list.
   *
   * Page events are still published in STRICT page order: a settled page is
   * buffered until every smaller page has settled and been published, so
   * subscribers — and the cumulative usage carried on each event — see exactly
   * the ordering guarantee the window scheduler gave.
   *
   * Backoff is honoured end to end: a page with any unit in its retry backoff is
   * not handed out, and when nothing is due while pages are still unfinished
   * the loop waits for the earliest retry instant — within
   * JOB_MAX_TRANSIENT_WAIT — and otherwise returns `paused(dependency)` with
   * that instant, so the claim resumes the job automatically. It never reports
   * `completed` while a page is unfinished.
   */
  async function drivePages(args: {
    job: JobRow;
    /** First page of the job's `pages` window (1 without one). */
    firstPage: number;
    /** Last page of the window. */
    pageCount: number;
    /** How many pages the job processes (`pageCount - firstPage + 1`). */
    pageTotal: number;
    prepared: PreparedSource;
    analyzer: PreparedAnalyzer | null;
    stageRunner: StageRunner;
    budget: BudgetLedger;
    tenantBudget: TenantDailyPageBudget;
    events: JobEventBus;
    dedup: DedupRegistry;
    abort: AbortController;
  }): Promise<JobRunOutcome> {
    const {
      job,
      firstPage,
      pageCount,
      pageTotal,
      prepared,
      stageRunner,
      budget,
      tenantBudget,
      dedup,
      abort,
    } = args;
    const concurrency = Math.max(1, config.pageConcurrency);

    // Cumulative usage lives as two numbers, not a per-page array.
    const cumulative = {
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    };
    const stall = { since: null as number | null };
    let blindRounds = 0;

    // Continuous refill (Phase 11): instead of running a full window to
    // completion — which made every window wait for its slowest page — keep
    // `concurrency` slots busy and claim the next due page as soon as a slot
    // frees. A settled page is buffered until every SMALLER page has settled,
    // so page events keep their strict page order and the cumulative usage on
    // each event accumulates in publish order. A page that failed WITHOUT a
    // store-side backoff row gets a scheduler-side notBefore so the claim loop
    // cannot hot-spin on it.
    const inFlight = new Map<number, Promise<void>>();
    const settled = new Map<number, PromiseSettledResult<PageResult>>();
    const untrackedBackoff = new Map<number, number>();
    const untrackedRounds = new Map<number, number>();
    let leaseLost: unknown = null;

    const startPage = (page: number): void => {
      const done = runPage({
        job,
        page,
        pageCount,
        prepared,
        analyzer: args.analyzer,
        stageRunner,
        budget,
        tenantBudget,
        dedup,
      })
        .then(
          (result) => {
            settled.set(page, { status: "fulfilled", value: result });
          },
          (err: unknown) => {
            // A lost lease aborts the run at once, so the other pages start no
            // further model calls; the error is re-thrown in page order below.
            if (err instanceof LeaseLostError) {
              leaseLost ??= err;
              abort.abort();
            }
            settled.set(page, { status: "rejected", reason: err });
          },
        )
        .finally(() => {
          inFlight.delete(page);
        });
      inFlight.set(page, done);
    };

    /**
     * Publish every settled page whose predecessors have all settled, in page
     * order. Returns an early job outcome (tenant-budget failure, budget pause)
     * as soon as one is reached in page order; pages settled after it are
     * dropped — their checkpoints persist, so a resume replays them. A lease
     * loss in page order is thrown.
     */
    const publishPrefix = (): JobRunOutcome | null => {
      for (;;) {
        let next: number | null = null;
        for (const page of settled.keys()) {
          if (next === null || page < next) next = page;
        }
        if (next === null) return null;
        for (const running of inFlight.keys()) {
          if (running < next) return null; // must publish `next`'s predecessor first
        }
        const page = next;
        const result = settled.get(page) as PromiseSettledResult<PageResult>;
        settled.delete(page);
        if (result.status === "fulfilled") {
          if (result.value.budgetExceeded === true) {
            // The tenant's daily vision-page budget is exhausted. Design
            // §Budget: the job FAILS rather than pauses — a paused(budget)
            // job would suggest an operator could resume it today, but the
            // counter only resets at the next UTC day. The worker records the
            // cause (which names BUDGET_EXCEEDED) as a job warning and
            // transitions to failed.
            return {
              status: "failed",
              error: tenantDailyBudgetFailureMessage(
                config.visionBudgetPagesPerDay ?? 0,
              ),
            };
          }
          if (result.value.paused) {
            // Budget ran out before a model call: park the job. The checkpoint
            // was left untouched so a resume recomputes in place.
            return { status: "paused", reason: "budget" };
          }
          if (result.value.completed) {
            stall.since = null;
            blindRounds = 0;
            cumulative.requests += result.value.usage.requests;
            cumulative.promptTokens += result.value.usage.promptTokens;
            cumulative.completionTokens += result.value.usage.completionTokens;
            cumulative.totalTokens += result.value.usage.totalTokens;
            args.events.publish({
              type: "page",
              jobId: job.id,
              page,
              pageCount: pageTotal,
              record: result.value.record,
              assetIds: result.value.assetIds,
              usage: { ...cumulative },
            });
          }
        } else {
          const reason: unknown = result.reason;
          if (reason instanceof LeaseLostError || abort.signal.aborted) {
            throw reason instanceof LeaseLostError
              ? reason
              : new LeaseLostError(scope().fence);
          }
          if (reason instanceof BudgetExhaustedError) {
            return { status: "paused", reason: "budget" };
          }
          // A transient stage failure left a retryable checkpoint with backoff;
          // the store skips the page until it is due. Anything else wrote no
          // backoff, so the scheduler backs this page off itself.
          if (!(reason instanceof TransientStageError)) {
            const rounds = (untrackedRounds.get(page) ?? 0) + 1;
            untrackedRounds.set(page, rounds);
            untrackedBackoff.set(
              page,
              clock().getTime() + backoffMs(rounds, DEFAULT_BACKOFF),
            );
          }
          logger.warn(
            { jobId: job.id, page, err: reason },
            "Page stage failed transiently",
          );
        }
      }
    };

    /** Await every in-flight page so no promise settles unobserved. */
    const drainInFlight = async (): Promise<void> => {
      if (inFlight.size > 0) await Promise.allSettled([...inFlight.values()]);
    };

    for (;;) {
      try {
        assertLive();
      } catch (err) {
        await drainInFlight();
        throw err;
      }
      const early = publishPrefix();
      if (early !== null) {
        await drainInFlight();
        return early;
      }
      if (leaseLost !== null) {
        if (inFlight.size === 0) throw leaseLost;
        // A smaller page is still in flight: let it settle so publishPrefix
        // can publish it (or hit the lease loss itself) in page order. Claim
        // no new work — the lease is gone.
        await Promise.race([...inFlight.values()]);
        continue;
      }

      // Claim into the free slots only. The store also hands out pages whose
      // cursor stage is not done yet — including the ones already in flight —
      // so filter those client side.
      const free = concurrency - inFlight.size;
      if (free > 0) {
        const now = clock();
        // Look a few pages past the free slots when the source can render a
        // window in one call: the pages about to start, and the next ones, are
        // warmed together (one pdfinfo + one pdftoppm for the window instead
        // of two subprocesses per page).
        const ahead = prepared.prefetch !== undefined ? RENDER_LOOKAHEAD_PAGES : 0;
        const candidates = await store.nextRunnablePages(
          job.id,
          pageCount,
          CURSOR_STAGE,
          concurrency + ahead,
          now,
          firstPage,
        );
        if (prepared.prefetch !== undefined) {
          const toWarm = candidates
            .filter(
              (page) =>
                !inFlight.has(page) &&
                !settled.has(page) &&
                (untrackedBackoff.get(page) ?? 0) <= now.getTime(),
            )
            .slice(0, free + ahead);
          // Registered synchronously, before the pages start, so a page that
          // renders at once waits for its window instead of racing it.
          void prepared.prefetch(toWarm, abort.signal).catch(() => undefined);
        }
        for (const page of candidates) {
          if (inFlight.size >= concurrency) break;
          if (inFlight.has(page) || settled.has(page)) continue;
          const notBefore = untrackedBackoff.get(page);
          if (notBefore !== undefined) {
            if (notBefore > now.getTime()) continue;
            untrackedBackoff.delete(page);
          }
          startPage(page);
        }
      }

      if (inFlight.size === 0) {
        if (settled.size > 0) continue; // settled while the claim was in flight
        const now = clock();
        const finished = await store.finishedPageCount(job.id, CURSOR_STAGE);
        if (finished >= pageTotal) break;
        // Pages are unfinished but none is runnable: wait for the earliest
        // retry — the store's (checkpoint backoff) or the scheduler's own
        // (failures that wrote no backoff row).
        const retryTimes: number[] = [];
        const storeRetry = await store.earliestRetryAt(job.id, now);
        if (storeRetry !== null) retryTimes.push(storeRetry.getTime());
        for (const notBefore of untrackedBackoff.values()) {
          retryTimes.push(notBefore);
        }
        const retryAt =
          retryTimes.length > 0
            ? new Date(Math.min(...retryTimes))
            : new Date(
                now.getTime() + backoffMs(++blindRounds, DEFAULT_BACKOFF),
              );
        const paused = await waitOrPause(stall, retryAt, abort.signal, true);
        if (paused !== null) return paused;
        continue;
      }

      // Wait for the next page to settle, then refill its slot and publish
      // whatever has become publishable in page order.
      await Promise.race([...inFlight.values()]);
    }

    return { status: "completed" };
  }

  /**
   * The error to raise when the model refused a page. A refusal of the request
   * itself (400, 413, 415, 422) can still be a passing fault of a gateway, so
   * it is retried with backoff — but not for ever: after
   * {@link MAX_PAGE_REFUSALS} attempts the page fails and the job goes on,
   * instead of one page holding the whole document. Refusals that concern the
   * deployment (credentials, model name) and outages keep pausing the job.
   */
  async function refusedForGood(key: StageKey, error: unknown): Promise<unknown> {
    if (
      !(error instanceof ExtractError) ||
      error.code !== "VISION_UNAVAILABLE" ||
      !PAGE_REFUSAL_STATUSES.has(Number(error.context.status))
    ) {
      return error;
    }
    const earlier = await store.getStage("page", key);
    // `attempts` counts rewrites of the row, so it is one behind. It also counts
    // outages, so a page is only given up when the attempt before was refused
    // too: the first refusal after an outage may be the gateway recovering.
    const refusedBefore =
      earlier?.status === "failed" && PAGE_REFUSAL_ERROR.test(earlier.error ?? "");
    const attempt = refusedBefore ? earlier.attempts + 2 : 1;
    if (attempt < MAX_PAGE_REFUSALS) return error;
    return new PermanentStageError(
      `the model refused page ${key.page}, attempt ${attempt}: ${errMessage(error)}`,
      `Die Seite konnte nicht gelesen werden: Das Modell hat sie wiederholt abgelehnt (Versuch ${attempt}).`,
    );
  }

  /**
   * Run one page: vision (render+model+parse folded into the checkpointed
   * stage), crops, then stage the emit-outbox row. On a resume the vision and
   * crop stages are reused from their checkpoints without a model call.
   */
  async function runPage(args: {
    job: JobRow;
    page: number;
    pageCount: number;
    prepared: PreparedSource;
    analyzer: PreparedAnalyzer | null;
    stageRunner: StageRunner;
    budget: BudgetLedger;
    tenantBudget: TenantDailyPageBudget;
    dedup: DedupRegistry;
  }): Promise<PageResult> {
    const {
      job,
      page,
      pageCount,
      prepared,
      stageRunner,
      budget,
      tenantBudget,
      dedup,
    } = args;
    const preparedAnalyzer = args.analyzer;
    const key = (stage: string): StageKey => ({ job_id: job.id, page, stage });
    const empty: PageResult["usage"] = {
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    };

    // Hold the rendered page image for the crop step; it is discarded when the
    // page finishes, so memory does not accumulate across pages.
    let pageImage: PageImage | null = null;

    // Source, page, render DPI, model, the fast-path knobs that decide whether
    // the page is built without the model, and (via stageHash) the run's
    // pipeline/prompt stand — so a changed prompt recomputes.
    const visionInputHash = stageHash([
      job.source_sha256,
      page,
      config.renderDpi,
      config.visionModel,
      `fastPath-v2:${fastPathEnabled ? fastPathMaxInkRatio : "off"}`,
    ]);

    // ── analyzed stage (S2 layout analysis, deterministic checkpoint) ──────
    // The page analyzer itself runs inside the vision closure below (its
    // heading candidates feed the prompt); this checkpoint only records that
    // S2 ran for the page, so the progress view counts it like every other
    // stage — including fast-path and dedup pages. The payload stays a tiny
    // marker: the analysis itself is recomputed deterministically, never
    // persisted. No budget: no model call happens here.
    if (preparedAnalyzer !== null) {
      try {
        await stageRunner.runStage<{ page: number; ok: true }, null>({
          unit: "page",
          key: key(ANALYZED_STAGE),
          inputHash: preparedAnalyzer.inputHash(job.source_sha256, page),
          fn: async () => ({ raw: null, parsed: { page, ok: true } }),
        });
      } catch (error) {
        // The analyzer never throws (it degrades to an empty analysis), so a
        // failure here is a checkpoint-store problem. It must not fail the
        // page — the vision stage reports any real error.
        logger.warn(
          { jobId: job.id, page, error: errMessage(error) },
          "analyzed checkpoint failed",
        );
      }
    }

    // ── vision stage (render + model + parse, one checkpoint) ─────────────
    // Set only when the page actually reached the vision model: a fast-path
    // page, a render-hash dedup reuse, or a checkpoint replay runs no model
    // call and must not be charged against the tenant's daily page budget.
    // The closure flag is the reliable signal —
    // the persisted checkpoint cannot tell a reuse copy from a fresh call.
    let modelCalled = false;
    let visionParsed: VisionStageParsed;
    try {
      const result = await stageRunner.runStage<
        VisionStageParsed | undefined,
        string
      >({
        unit: "page",
        key: key(VISION1_STAGE),
        // The input hash pins render DPI + model + page; a resume with the same
        // stand reuses the checkpoint. The source sha256 anchors the content.
        inputHash: visionInputHash,
        budget: { ledger: budget, estimatedTokens: config.visionTokenEstimate, ...pricingOf(config.visionPricing) },
        fn: async () => {
          let rendered: Awaited<ReturnType<PreparedSource["render"]>>;
          try {
            rendered = await prepared.render(page);
          } catch (error) {
            // A per-page render/text failure (broken xref, decoder choke) is
            // permanent for THIS page: mark it failed with a warning and let the
            // job continue, exactly as v1 collapsed a bad page to an empty one
            // rather than failing the whole document.
            throw new PermanentStageError(
              `render failed on page ${page}: ${errMessage(error)}`,
              `Die Seite konnte nicht gerendert oder ihr Text nicht extrahiert werden: ${errMessage(error)}`,
            );
          }
          pageImage = rendered.image;

          // ── render-hash dedup ──────────────
          // If an already-processed page rendered identically, reuse its vision
          // result verbatim instead of calling the model again. The reuse is a
          // deterministic copy of the source page's persisted vision checkpoint
          // — no model call, no budget spend — exactly the "reuse the vision
          // result" the requirement asks for.
          const hash = await renderHash(rendered.image.buffer);
          const decision = dedup.register(page, hash);
          if (decision.kind === "duplicate") {
            const reused = await reuseVisionFromPage(
              job,
              decision.sourcePage,
              page,
              rendered,
            );
            if (reused !== null) {
              // A deterministic stage result: raw carried over so `reparse`
              // still works, tokensUsed 0 so the budget is not charged twice.
              return { raw: reused.raw, parsed: reused.parsed, tokensUsed: 0 };
            }
            // The source checkpoint was not ready (e.g. still in flight in the
            // same window); fall through to a fresh, correct vision call.
          }

          // ── S2 heading candidates as a Pass-1 hint ──────────
          // Best-effort and order-independent: the analyzer never throws (it
          // degrades to an empty analysis), so a page with no text layer or a
          // container without `-bbox-layout` simply passes no hints. The
          // analysis is cheap (no model) and recomputed here deterministically;
          // the ordered `analyzed` checkpoint above only records that S2 ran.
          const analysis = await runPageAnalysis(preparedAnalyzer, page);
          const headingCandidates = analysis?.headingCandidates.map((c) => ({
            numbering: c.numbering,
            text: c.text,
          }));

          // ── S2 classification ─────────────
          // The real page size in points (never pixels) and the ink outside
          // the S2 text blocks drive the class, which in turn gates the fast
          // path and the tiling stage.
          const sizePt = resolvePageSizePt(
            rendered,
            analysis,
            config.renderDpi,
          );
          const classification = await classifyRenderedPage({
            imageBuffer: rendered.image.buffer,
            rawText: rendered.rawText,
            usedOcr: rendered.usedOcr,
            sizePt,
            analysis,
          });

          // ── text fast-path (task 2.9, requirements 7.5, 18.1) ──────────
          // A `text` page with no table/figure candidates and usable S2
          // geometry builds its blocks deterministically from that geometry —
          // NO vision call, tokensUsed 0. The gate is conservative: any anomaly
          // (not text, no geometry, too much ink outside the blocks, a flagged
          // fidelity check, incomplete coverage of the text layer, a table or
          // figure candidate) falls the page back to the vision path below.
          if (fastPathEnabled && analysis !== null) {
            const fast = await tryFastPath(
              page,
              rendered,
              analysis,
              classification,
              sizePt,
            );
            if (fast !== null) {
              return { raw: null, parsed: fast, tokensUsed: 0 };
            }
          }

          // ── previous-page context ───────────────────────
          const prev = await prevPageContextFor(job, page);

          // This page takes the vision path (either the fast path was disabled
          // / ineligible, or there was no S2 analysis). Count the route so the
          // "Anteil Fast-Path" share reflects it.
          metrics?.recordFastPath("vision");
          modelCalled = true;
          const analyze = (): Promise<VisionPageResult> =>
            vision.analyzePage({
              page,
              pageCount,
              rawText: rendered.rawText,
              image: {
                buffer: rendered.image.buffer,
                mimeType: rendered.image.mimeType,
              },
              ...(headingCandidates !== undefined &&
              headingCandidates.length > 0
                ? { headingCandidates }
                : {}),
              ...(prev.context !== null ? { prevPage: prev.context } : {}),
            });
          let response: VisionPageResult;
          // Set when the Tesseract fallback produced this page's text;
          // drives the warning and `usedOcr` on the checkpoint.
          let ocrFallback = false;
          try {
            response = await analyze();
          } catch (error) {
            // ── Tesseract OCR fallback ───────
            // A VLM outage must not cost a scanned page its content: with
            // OCR_FALLBACK=tesseract, recognise the rendered page image with
            // Tesseract instead and record a warning on the page. The gate is
            // deliberately narrow — only a vision outage (VISION_UNAVAILABLE,
            // the code the client throws once its retries are exhausted) on a
            // page the classifier called a `scan` (a text page keeps its text
            // layer, a drawing needs the model) with the fallback enabled.
            // Anything else, and a failing OCR run too, re-raises the original
            // error unchanged so the stage's transient-retry semantics (and
            // the backoff in the stage runner) stay exactly as before.
            if (
              ocr === null ||
              !ocr.enabled ||
              classification.class !== "scan" ||
              !(error instanceof ExtractError) ||
              error.code !== "VISION_UNAVAILABLE"
            ) {
              throw await refusedForGood(key(VISION1_STAGE), error);
            }
            logger.warn(
              { jobId: job.id, page, err: errMessage(error) },
              "Vision model unavailable; recognising the scanned page with Tesseract instead",
            );
            let text: string;
            try {
              text = await ocr.recognize(
                rendered.image.buffer,
                withRunSignal({}),
              );
            } catch (ocrError) {
              logger.warn(
                { jobId: job.id, page, err: errMessage(ocrError) },
                "Tesseract OCR fallback failed; re-raising the vision error",
              );
              throw await refusedForGood(key(VISION1_STAGE), error);
            }
            ocrFallback = true;
            // A synthetic response in the model's own tag format: `parseVisionPage`
            // below reads it back verbatim, and a reparse of the checkpoint
            // works exactly like one of a real response. No tokens were spent.
            response = {
              raw: `<markdown>\n${text}\n</markdown>`,
              usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
              requests: 0,
              truncated: false,
              maxTokens: 0,
            };
          }
          let parsed = parseVisionPage(response.raw, page);
          // ── blank or lost? ─────────────────
          // An empty answer is a blank sheet or a page the model missed. A
          // second reading tells them apart: only a page found empty twice is
          // reported as blank.
          let blank = false;
          if (foundNothing(parsed) && !response.truncated && !ocrFallback) {
            const second = await analyze().catch(async (error: unknown) => {
              throw await refusedForGood(key(VISION1_STAGE), error);
            });
            const reread = parseVisionPage(second.raw, page);
            blank = foundNothing(reread) && !second.truncated;
            response = {
              ...second,
              requests: response.requests + second.requests,
              usage: {
                promptTokens: response.usage.promptTokens + second.usage.promptTokens,
                completionTokens: response.usage.completionTokens + second.usage.completionTokens,
                totalTokens: response.usage.totalTokens + second.usage.totalTokens,
              },
            };
            parsed = reread;
          }
          // ── S4 deterministic refinement ────
          // Snap each figure bbox to the ink + text blocks and pull the
          // text-layer words inside it. Folded into the vision1 checkpoint
          // (not a separate stage) because it consumes exactly what this stage
          // already has to hand — the rendered page image and this page's S2
          // analysis — and its output must be persisted so a resume reuses the
          // snapped bbox and regionText without recomputing. See the S4 note in
          // `refineFigures`.
          const refined = await refineFigures(
            parsed.figures,
            rendered.image,
            analysis,
          );
          // Deterministic table-region location from the S2 geometry (no
          // model): persisted so buildPageRecord stamps the block bbox on a
          // resume without re-running the analysis.
          const tableBboxes = computeTableBboxes(parsed.markdown, page, analysis);
          const stageParsed: VisionStageParsed = {
            summary: parsed.summary,
            markdown: parsed.markdown,
            figures: refined,
            tables: parsed.tables.map((t) => ({
              index: t.index,
              continues: t.continues,
              continuationOf: t.continuationOf,
            })),
            ...(tableBboxes !== undefined ? { tableBboxes } : {}),
            warnings: [
              ...(blank ? [] : parsed.warnings),
              ...(response.truncated ? [TRUNCATION_WARNING] : []),
              ...(ocrFallback ? [OCR_FALLBACK_WARNING] : []),
            ],
            ...(blank ? { blank } : {}),
            usedOcr: rendered.usedOcr || ocrFallback,
            usage: { requests: response.requests, ...response.usage },
            truncated: response.truncated,
            size: { wPt: sizePt.widthPt, hPt: sizePt.heightPt },
            imageWidth: rendered.image.width,
            imageHeight: rendered.image.height,
            pageClass: classification.class,
            renderHash: hash,
            prevPageContext: prev.context,
            prevPageContextHash: prev.hash,
          };
          return {
            raw: response.raw,
            parsed: stageParsed,
            tokensUsed: response.usage.totalTokens,
          };
        },
      });
      // Tenant daily vision-page budget: charge
      // exactly the pages that took a real model call. The check runs
      // OUTSIDE runStage on purpose — a tenant-budget exhaustion is not a
      // stage failure, and reporting it through the stage would either
      // poison this page's checkpoint (permanent) or retry it pointlessly
      // (transient). The page's own result stays persisted: after the day
      // rolls over, a manual retry reuses it without a model call. The
      // charge also covers a stage that failed permanently AFTER the model
      // answered — the call spent real money even if its parse did not.
      if (modelCalled && !(await tenantBudget.tryConsumePage())) {
        return {
          completed: false,
          paused: false,
          budgetExceeded: true,
          record: emptyRecord(page),
          assetIds: [],
          usage: empty,
        };
      }
      // A reused/resumed checkpoint carries the source page's render hash;
      // re-register it so a *third* identical page still points at a source.
      if (result.parsed?.renderHash != null) {
        dedup.register(page, result.parsed.renderHash);
      }
      if (result.parsed === undefined) {
        // The vision stage failed permanently (its checkpoint is `failed`). Do
        // not lose the document over one page: emit an empty page carrying the
        // failure warning and advance the cursor so the scheduler moves past it,
        // exactly as v1 did.
        const warning =
          result.row.error ?? "Die Seite konnte nicht verarbeitet werden.";
        const record: PageRecord = {
          ...emptyRecord(page),
          warnings: [warning],
        };
        await stageEmitRow(job, page, record);
        await stageRunner.runStage<{ page: number }, null>({
          unit: "page",
          key: key(EMITTED_STAGE),
          inputHash: stageHash(["emit", job.source_sha256, page]),
          fn: async () => ({ raw: null, parsed: { page } }),
        });
        return {
          completed: true,
          paused: false,
          record,
          assetIds: [],
          usage: empty,
        };
      }
      visionParsed = result.parsed;
    } catch (err) {
      if (err instanceof BudgetExhaustedError) {
        return {
          completed: false,
          paused: true,
          record: emptyRecord(page),
          assetIds: [],
          usage: empty,
        };
      }
      throw err;
    }

    // ── crops stage: cut each figure and stage it to the asset area ───────
    const cropKey = key(CROPS_STAGE);
    const existingCrops = await store.getStage("page", cropKey);
    const assetIds: string[] = [];
    if (existingCrops === null || existingCrops.status !== "done") {
      // Re-render is only possible while we still hold the page image (i.e. the
      // vision stage just ran). On a pure resume where vision was reused, the
      // page image is null; re-render it deterministically for the crops.
      if (
        pageImage === null &&
        visionParsed.figures.some((f) => isCroppable(f.bbox))
      ) {
        const rendered = await prepared.render(page);
        pageImage = rendered.image;
      }
      const staged = await stageCrops({
        job,
        page,
        prepared,
        pageImage,
        figures: visionParsed.figures,
      });
      assetIds.push(...staged);
      // A page image is always addressable as an asset even without figures.
      await lease_guardStageAsset(
        args.job,
        page,
        pageAssetId(job.reference, page),
        "page",
      );
      await args.stageRunner.runStage<{ assetIds: string[] }, null>({
        unit: "page",
        key: cropKey,
        inputHash: stageHash(["crops", job.source_sha256, page]),
        fn: async () => ({ raw: null, parsed: { assetIds } }),
      });
    } else {
      const parsed = (
        existingCrops.output as { parsed?: { assetIds?: string[] } } | null
      )?.parsed;
      if (parsed?.assetIds !== undefined) assetIds.push(...parsed.assetIds);
    }

    // ── figure Pass 2 (S5): a checkpointed stage per gated figure ─────────
    // Each figure that passes the gate (kind ∈ FIGURE_PASS2_KINDS, area ≥ the
    // minimum, budget available) gets its own `figure2` checkpoint. The
    // resulting transcription is written back onto `visionParsed.figures` so
    // the page record built below emits it, and a resume replays the checkpoint
    // with no model call. A budget exhaustion pauses the job cleanly, exactly
    // like the page-budget path.
    try {
      await runFigurePass2({
        job,
        page,
        prepared,
        stageRunner,
        budget,
        visionParsed,
      });
    } catch (err) {
      if (err instanceof BudgetExhaustedError) {
        return {
          completed: false,
          paused: true,
          record: emptyRecord(page),
          assetIds,
          usage: empty,
        };
      }
      throw err;
    }

    // ── tiling (S6): split a large-format page into overlapping tiles ─────
    // A `drawing` page or a sheet over A3 is transcribed tile-by-tile at a
    // higher effective resolution and the results merged, with each tile stored
    // as a `tile` asset. A normal page
    // is a single tile and is left untouched. Budget exhaustion pauses the job
    // cleanly, exactly like the figure Pass-2 path above.
    try {
      const tileAssetIds = await runTilePass({
        job,
        page,
        prepared,
        stageRunner,
        budget,
        visionParsed,
      });
      assetIds.push(...tileAssetIds);
    } catch (err) {
      if (err instanceof BudgetExhaustedError) {
        return {
          completed: false,
          paused: true,
          record: emptyRecord(page),
          assetIds,
          usage: empty,
        };
      }
      throw err;
    }

    // ── fast-path page summary ────────────
    // A fast-path page made no vision call, so it has no Pass-1 summary. When
    // the text-LLM is configured, it gets one as its own checkpointed,
    // budget-gated stage; without it the page simply carries none.
    try {
      await runFastPathSummary({
        job,
        page,
        stageRunner,
        budget,
        visionParsed,
      });
    } catch (err) {
      if (err instanceof BudgetExhaustedError) {
        return {
          completed: false,
          paused: true,
          record: emptyRecord(page),
          assetIds,
          usage: empty,
        };
      }
      throw err;
    }

    // ── build the v2 page record ──────────────────────────────────────────
    const record = buildPageRecord(job.reference, page, visionParsed);

    // ── emitted stage: stage the page's emit-outbox row (cursor) ──────────
    await stageEmitRow(job, page, record);
    await stageRunner.runStage<{ page: number }, null>({
      unit: "page",
      key: key(EMITTED_STAGE),
      // The block-model version is part of the emitted record's inputs: a new
      // Markdown → block mapping must not be mistaken for the staged record.
      inputHash: stageHash([
        "emit",
        job.source_sha256,
        page,
        `blocks:${MARKDOWN_BLOCKS_VERSION}`,
      ]),
      fn: async () => ({ raw: null, parsed: { page } }),
    });

    return {
      completed: true,
      paused: false,
      record,
      assetIds,
      usage: visionParsed.usage,
    };
  }

  return { drivePages };
}
