// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * jobs/job-runner.ts
 *
 * The real {@link JobRunner}: the v1 per-page pipeline ported onto stages and a
 * DB-backed ordered scheduler.
 *
 * ## What it does
 *
 * The v1 pipeline rendered every page in parallel with `mapOrdered`, collected
 * the whole document in memory, and returned it. That is fine for a 40-page
 * upload and impossible for a 10 000-page job: the array alone would be
 * gigabytes. This runner replaces the in-memory fan-out with a *DB-backed
 * ordered scheduler*. It repeatedly asks the store for the next window of
 * unfinished page numbers (`nextRunnablePages`, LIMIT `PAGE_CONCURRENCY`), runs
 * those pages concurrently through their stages, and loops. The store's `LIMIT`
 * is what keeps memory flat: the runner never holds more than `PAGE_CONCURRENCY`
 * pages, and never builds a full-document array.
 *
 * Each page runs the same work v1 did, now as {@link StageRunner} stages so a
 * resume reuses completed checkpoints without a model call:
 *
 *   render   deterministic — rasterise the page and read its text layer
 *   vision1  the one model call — summary, figures, body Markdown
 *   parse    deterministic — the tolerant v1 parser over the raw response
 *   crops    deterministic — cut each figure and stage it to the asset outbox
 *   emitted  the page's emit-outbox row is staged (the cursor stage)
 *
 * `render` and `parse` are folded onto `vision1` in one `runStage` closure —
 * the model call is the expensive, checkpointed unit, and its raw response is
 * what a `reparse` re-parses. The crop and emit steps have their own cursor
 * checkpoints so a resume that already sent a page does not re-cut its crops.
 *
 * Figure crops are written to the asset staging area (`asset_outbox`) the moment
 * they are produced, and the page's emit-outbox row is staged as soon as the
 * page's stages complete — both in page order. The actual send to Search is task
 * 1.12; here we only stage. As each page finishes, a {@link JobEvent} is
 * published so the SSE stream and the callback (task 1.14 wires the callback
 * itself) are fed from job/stage events rather than from an in-memory pipeline.
 *
 * ## What it does NOT do
 *
 * No Search-side revision/commit, no emitter send/reconcile, no streaming
 * document pass, no tiling, no new prompts. This is the structural port; the
 * vision prompt and parser are reused verbatim.
 *
 * ## Layout
 *
 * `createJobRunner` builds the run scope, the guarded model clients and a
 * `RunnerEnv` (`job-runner-env.ts`), then assembles the parts that used to be
 * inner functions of this one closure: stage names and the run scope
 * (`-stages`), outbox staging (`-staging`), figure and tile passes
 * (`-figures`), identification (`-identity`), per-page steps (`-page-steps`),
 * reparse (`-reparse`), the emit phase (`-emit`), native sources (`-native`),
 * the document pass (`-docpass`), the page window (`-pages-drive`) and the
 * shared wait helper (`-support`). `runJob` stays here: it is the sequence
 * that ties them together.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { sha256Hex } from "@atf/extract-contract";
import { PAGE_WINDOW_KEY, firstPageOf, pageWindowOf } from "./page-window.js";
import { identityOf, ingestOptionsOf, resolveVersion } from "./identity.js";
import { LeaseLostError, type StageUnit } from "../persistence/types.js";
import type { VisionClient } from "../vision/client.js";
import type { ParsedVisionPage } from "../vision/response.js";
import type { JobRunContext, JobRunner, JobRunOutcome } from "./worker.js";
import { createStageRunner, recordModelResponse, type BudgetLedger, type StageExecution, } from "./stage-runner.js";
import { RESTARTABLE_STAGES, reusePolicyFor, standKey as standKeyOf, stageOrderIndex, type PipelineSnapshot } from "./snapshot.js";
import { createDbBudgetLedger, createTenantDailyPageBudget, type TenantDailyPageBudget } from "./budget.js";
import { createDedupRegistry } from "./page-dedup.js";
import type { PreparedAnalyzer } from "./page-analyzer.js";
import type { PreparedSource } from "./page-renderer.js";
import type { SummaryClient } from "../summary/client.js";
import { createSummaryGenerator, type SummaryGenerator } from "../summary/generator.js";
import type { JobRunnerDeps } from "./job-runner-config.js";
import { filenameOf, sourceMimeTypeOf } from "./job-runner-pages.js";
import { createEmit } from "./job-runner-emit.js";
import { createImages } from "./job-runner-images.js";
import { createNative } from "./job-runner-native.js";
import { createDocpass } from "./job-runner-docpass.js";
import { createPagesDrive } from "./job-runner-pages-drive.js";
import { createStaging } from "./job-runner-staging.js";
import { createFigures } from "./job-runner-figures.js";
import { createSupport } from "./job-runner-support.js";
import { createPageSteps } from "./job-runner-page-steps.js";
import { createReparse } from "./job-runner-reparse.js";
import { createIdentity, type IdentifyStep } from "./job-runner-identity.js";
import type { RunnerEnv } from "./job-runner-env.js";
import { CROPS_STAGE, DOCPASS_STAGE, EMITTED_STAGE, REPARSE_FLAG, REPARSE_APPLIED_FLAG, RESTART_APPLIED_MARKER, isModelStage, defaultSleep, stageMetricLabel, type RunScope, } from "./job-runner-stages.js";
export {
  RENDER_STAGE,
  ANALYZED_STAGE,
  VISION1_STAGE,
  CROPS_STAGE,
  FIGURE2_STAGE,
  TILED_STAGE,
  DOCPASS_STAGE,
  EMITTED_STAGE,
  CURSOR_STAGE,
  PIPELINE_REVISION,
} from "./job-runner-stages.js";
export type { VisionStageParsed } from "./job-runner-stages.js";
export type {
  JobRunnerConfig,
  JobRunnerDeps,
  RunnerMetrics,
  SourceIdentifier,
} from "./job-runner-config.js";

/**
 * Build the real job runner. It advances the job through `preparing →
 * processing → emitting`, drives every page through its stages in strict order
 * with bounded concurrency, and returns a terminal-ish outcome the worker
 * finalises (`completed`/`paused`/`failed`).
 */
export function createJobRunner(deps: JobRunnerDeps): JobRunner {
  const { store, renderer, events, config, logger } = deps;
  const emitter = deps.emitter ?? null;
  const identifier = deps.identifier ?? null;
  const sourceStore = deps.sourceStore ?? null;
  const analyzer = deps.analyzer ?? null;
  const metrics = deps.metrics ?? null;
  const ocr = deps.ocr ?? null;
  const fastPathEnabled = config.textFastPath === true;
  const fastPathMaxInkRatio = config.textFastPathMaxInkRatio ?? 0.04;
  const clock = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? defaultSleep;
  const maxTransientWaitMs = Math.max(0, config.maxTransientWaitMs ?? 0);

  // ── run scope and guarded model clients ───────────────────────────────
  // The run's fence, stand and abort signal travel with the async context, so
  // the helpers below (and the concurrent page window) see them without extra
  // parameters. The model clients are wrapped once: every call carries the
  // run's AbortSignal (a lost lease cancels in-flight calls and refuses new
  // ones), and every response is recorded against the running stage so its raw
  // bytes and tokens are persisted even when the stage fails afterwards.
  const runScope = new AsyncLocalStorage<RunScope>();

  function scope(): RunScope {
    const current = runScope.getStore();
    if (current === undefined) throw new Error("job-runner: no active run scope");
    return current;
  }

  /** Throw LeaseLostError once the run has been aborted. */
  function assertLive(): void {
    const current = runScope.getStore();
    if (current?.signal.aborted) throw new LeaseLostError(current.fence);
  }

  function withRunSignal<T extends { signal?: AbortSignal | undefined }>(input: T): T {
    const current = runScope.getStore();
    if (current === undefined) return input;
    const signal =
      input.signal !== undefined ? AbortSignal.any([input.signal, current.signal]) : current.signal;
    return { ...input, signal };
  }

  async function guardedCall<R extends { raw: string }>(call: () => Promise<R>): Promise<R> {
    assertLive();
    let result: R;
    try {
      result = await call();
    } catch (err) {
      // An abort caused by a lost lease surfaces as a lost lease, not as a
      // vision outage (which would be retried).
      assertLive();
      throw err;
    }
    recordModelResponse(result);
    assertLive();
    return result;
  }

  const vision: VisionClient = {
    analyzePage: (input) => guardedCall(() => deps.vision.analyzePage(withRunSignal(input))),
    analyzeFigure: (input) => guardedCall(() => deps.vision.analyzeFigure(withRunSignal(input))),
    probe: () => deps.vision.probe(),
  };

  const innerSummary = deps.summaryClient ?? null;
  const summaryClient: SummaryClient | null =
    innerSummary === null
      ? null
      : {
          async summarize(input) {
            assertLive();
            const result = await innerSummary.summarize(input);
            recordModelResponse({ raw: result.text, usage: result.usage, requests: result.requests });
            assertLive();
            return result;
          },
          probe: () => innerSummary.probe(),
        };

  /** The input hash of a stage: its own inputs plus the run's stand. */
  function stageHash(parts: ReadonlyArray<string | number>): string {
    return sha256Hex([...parts, `stand:${scope().standKey}`].join("\n"));
  }

  async function run(ctx: JobRunContext): Promise<JobRunOutcome> {
    const { job, lease } = ctx;
    const abort = new AbortController();
    const onOuterAbort = (): void => abort.abort();
    if (ctx.signal !== undefined) {
      if (ctx.signal.aborted) abort.abort();
      else ctx.signal.addEventListener("abort", onOuterAbort, { once: true });
    }
    const stand: PipelineSnapshot = ctx.stand ?? {
      pipelineHash: job.pipeline_hash ?? "",
      promptHash: job.prompt_hash ?? "",
    };
    const runContext: RunScope = {
      fence: lease.fence,
      signal: abort.signal,
      stand,
      standKey: standKeyOf(stand),
    };
    try {
      return await runScope.run(runContext, () => runJob(ctx, abort));
    } catch (err) {
      if (err instanceof LeaseLostError) abort.abort();
      throw err;
    } finally {
      ctx.signal?.removeEventListener("abort", onOuterAbort);
    }
  }

  async function runJob(
    ctx: JobRunContext,
    abort: AbortController,
  ): Promise<JobRunOutcome> {
    const { lease } = ctx;
    let job = ctx.job;
    const fence = lease.fence;
    const cfg = job.config as Record<string, unknown>;
    const reparseRequested = cfg[REPARSE_FLAG] === true;
    const reparseApplied =
      reparseRequested || cfg[REPARSE_APPLIED_FLAG] === true;
    const policy = reusePolicyFor(ctx.resume);

    // resume_policy: continue reuses every finished
    // checkpoint whatever its hash; restart-stage reuses the ones before the
    // restart stage; a reparse reuses the (re-parsed) model checkpoints so the
    // rebuilt downstream never calls a model for a unit that already has one.
    const reuse = (stage: string, _unit: StageUnit): boolean =>
      policy.reuseDoneRegardlessOfHash(stage) ||
      (reparseApplied && isModelStage(stage));
    const recordStage = metrics?.recordStage;
    const stageRunner = createStageRunner({
      store,
      lease,
      logger,
      now: clock,
      stand: scope().stand,
      reuseDoneRegardlessOfHash: reuse,
      signal: abort.signal,
      // Every stage execution feeds the per-stage metrics.
      ...(recordStage !== undefined
        ? {
            onStage: (observation: StageExecution) =>
              recordStage.call(metrics, {
                stage: stageMetricLabel(observation.stage),
                outcome: observation.outcome,
                durationMs: observation.durationMs,
                tokens: observation.tokens,
              }),
          }
        : {}),
    });
    // Every job books its spend on the row; an uncapped ledger never refuses
    // a reservation, so `token_budget IS NULL` still means "no limit".
    const budget: BudgetLedger = createDbBudgetLedger(store, job.id, fence);
    // The tenant/day axis: independent of the
    // per-job token ledger above, this caps how many VLM pages the owning
    // tenant may spend today across ALL its jobs. A job without a tenant is
    // uncapped — there is no tenant to attribute the spend to.
    const tenantBudget: TenantDailyPageBudget = createTenantDailyPageBudget(
      store,
      {
        tenantId: job.created_by_tenant,
        limit: config.visionBudgetPagesPerDay ?? 0,
        now: clock,
      },
    );

    // The summary generator binds to this run's stage runner and budget ledger,
    // so each summary is a checkpointed, budget-gated stage. The stand key is
    // folded into the model slot of its input hash, so a changed prompt/pipeline
    // stand recomputes summaries exactly like every other model stage.
    const summaryGenerator: SummaryGenerator | null =
      summaryClient !== null
        ? createSummaryGenerator({
            client: summaryClient,
            stageRunner,
            logger,
            jobId: job.id,
            sourceSha256: job.source_sha256,
            model: `${config.summaryModel ?? ""}|stand:${scope().standKey}`,
            budget,
            tokenEstimate: config.summaryTokenEstimate ?? 512,
            ...(config.summaryPricing !== undefined ? { pricing: config.summaryPricing } : {}),
          })
        : null;

    // ── preparing: resolve and prepare the source ─────────────────────────
    if (job.status === "queued") {
      await store.setJobStatus(job.id, "preparing", null, fence);
    }

    // ── identify, source phase: before any work, ask Search which document
    //    this is (its canonical reference — another format of an indexed
    //    document ingests as a new revision of it) and whether the very same
    //    file is already indexed. Recorded on the job, so a resume skips it.
    const ingestOptions = ingestOptionsOf(cfg);
    let identity = identityOf(cfg);
    if (identity === undefined) {
      const step = await identifySourcePhase(job, ingestOptions.dedup);
      if (step.kind === "paused") return step.outcome;
      identity = step.identity;
      if (identity.canonicalReference !== job.reference) {
        logger.info(
          {
            jobId: job.id,
            requested: job.reference,
            canonical: identity.canonicalReference,
          },
          "Ingesting as a new revision of the document indexed under the canonical reference",
        );
        job = (await store.setJobReference(
          job.id,
          identity.canonicalReference,
          fence,
        )) ?? { ...job, reference: identity.canonicalReference };
      }
      await saveIdentity(job.id, identity);
    }
    if (identity.decision === "duplicate")
      return finishDuplicate(job, identity);

    const sourceMimeType = sourceMimeTypeOf(job);
    let prepared: PreparedSource;
    try {
      prepared = await renderer.prepare({
        sourceSha256: job.source_sha256,
        filename: filenameOf(job),
        reference: job.reference,
        ...(sourceMimeType !== undefined ? { declaredMimeType: sourceMimeType } : {}),
      });
    } catch (err) {
      logger.error({ jobId: job.id, err }, "Job source preparation failed");
      return {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    // ── identify, content phase: the text fingerprint and the version, before
    //    any model call, so a duplicate in another format costs no vision.
    if (!identity.complete) {
      let step: IdentifyStep;
      try {
        step = await identifyContentPhase(job, identity, prepared);
      } catch (err) {
        await prepared.close();
        throw err;
      }
      if (step.kind === "paused") {
        await prepared.close();
        return step.outcome;
      }
      identity = step.identity;
      await saveIdentity(job.id, identity);
      if (identity.decision === "duplicate") {
        await prepared.close();
        return finishDuplicate(job, identity);
      }
    }

    // ── native path: BPMN / chart-free XLSX / e-mail / Markdown (model only for embedded images) ────────
    if (prepared.native !== null) {
      try {
        if (reparseRequested) {
          // Native records carry no model response; a reparse has nothing to do.
          await store.patchJobConfig(job.id, { [REPARSE_FLAG]: false }, fence);
        }
        return await runNativeSource({
          job,
          native: prepared.native,
          stageRunner,
          lease,
          cfg,
          budget,
          summaryGenerator,
        });
      } finally {
        await prepared.close();
      }
    }

    // Bind the deterministic S2 analyzer to this run's prepared PDF.
    const preparedAnalyzer: PreparedAnalyzer | null =
      analyzer !== null && prepared.pdfPath !== null
        ? analyzer.forSource({ pdfPath: prepared.pdfPath, home: prepared.home })
        : null;

    try {
      // The `pages` window (contract 2.4) in SOURCE page numbers. `pageCount`
      // below is the LAST page of the window — the bound every page loop and
      // query uses — `firstPage` its start, and `pageTotal` how many pages the
      // job processes (what `job.page_count` and the progress events report).
      const window = pageWindowOf(job, prepared.pageCount);
      if (window.count === 0) {
        logger.warn(
          { jobId: job.id, sourcePages: prepared.pageCount, pages: job.config.pages },
          "Job refused: the pages selection starts after the last page of the source",
        );
        return {
          status: "failed",
          error: `The pages selection starts at page ${window.first}, but the source has only ${prepared.pageCount} page(s)`,
        };
      }
      const firstPage = window.first;
      const pageCount = window.last;
      const pageTotal = window.count;
      // MAX_PAGES: the same ceiling the v1 extractor applies
      // before any model call. Without it a v2 job whose token budget is unset
      // — and a job with no attributable tenant, which the daily budget leaves
      // uncapped — drives vision over every page of an over-long document with
      // no bound. Refuse before `setJobPageCount`/`processing` so the job never
      // spends a token; the worker records the cause as a warning and fails it
      // terminally (a retry would read the same page count).
      if (
        config.maxPages !== undefined &&
        config.maxPages > 0 &&
        pageTotal > config.maxPages
      ) {
        logger.warn(
          { jobId: job.id, pageCount: pageTotal, maxPages: config.maxPages },
          "Job refused: the pages to process exceed MAX_PAGES",
        );
        return {
          status: "failed",
          error: `The job covers ${pageTotal} pages; the configured limit is ${config.maxPages} (MAX_PAGES)`,
        };
      }
      await store.setJobPageCount(job.id, pageTotal, fence);
      // The emitter reads the stream's first page from the config (it starts
      // from a fresh read of the job, without the prepared source).
      if (firstPage !== firstPageOf(cfg)) {
        await store.patchJobConfig(
          job.id,
          { [PAGE_WINDOW_KEY]: { first: firstPage, last: pageCount } },
          fence,
        );
      }
      events.publish({ type: "prepared", jobId: job.id, pageCount: pageTotal });

      // ── processing: drive pages through stages in order ─────────────────
      await store.setJobStatus(job.id, "processing", null, fence);

      // ── reparse: re-apply the parsers to every persisted
      //    raw response, then rebuild the downstream — no model call ───────
      if (reparseRequested) {
        const reparsed = await reparseCheckpoints({
          job,
          firstPage,
          pageCount,
          prepared,
          analyzer: preparedAnalyzer,
          stageRunner,
        });
        await store.invalidateDownstream(
          job.id,
          {
            fromPage: 1,
            stages: [CROPS_STAGE, EMITTED_STAGE, DOCPASS_STAGE],
            deleteAssets: true,
            configPatch: {
              [REPARSE_FLAG]: false,
              [REPARSE_APPLIED_FLAG]: true,
            },
          },
          fence,
        );
        logger.info(
          { jobId: job.id, reparsed },
          "Reparse applied; downstream invalidated for rebuild",
        );
      }

      // ── restart-stage: recompute from the restart stage
      //    on for every page. Applied once per stand; the marker makes a
      //    resume of an interrupted restart continue instead of starting over.
      if (policy.restartFrom !== null) {
        const marker = `${scope().standKey}:${RESTARTABLE_STAGES[policy.restartFrom] ?? "vision1"}`;
        if (cfg[RESTART_APPLIED_MARKER] !== marker) {
          const cropsIdx = stageOrderIndex(CROPS_STAGE);
          await store.invalidateDownstream(
            job.id,
            {
              fromPage: 1,
              stages:
                policy.restartFrom <= cropsIdx
                  ? [CROPS_STAGE, EMITTED_STAGE, DOCPASS_STAGE]
                  : [EMITTED_STAGE, DOCPASS_STAGE],
              deleteAssets: policy.restartFrom <= cropsIdx,
              configPatch: { [RESTART_APPLIED_MARKER]: marker },
            },
            fence,
          );
          logger.info(
            { jobId: job.id, marker },
            "restart-stage applied; downstream invalidated",
          );
        }
      }

      // Render-hash dedup registry for this run.
      const dedup = createDedupRegistry();

      const outcome = await drivePages({
        job,
        firstPage,
        pageCount,
        pageTotal,
        prepared,
        analyzer: preparedAnalyzer,
        stageRunner,
        budget,
        tenantBudget,
        events,
        dedup,
        abort,
      });
      if (outcome.status !== "completed") return outcome;

      // ── embedded objects (a DOCX's Visio, Excel, BPMN …): each a child
      //    document with its native parser, grouped under this document by
      //    Search. Ids are stable, so a resume creates none twice.
      if (
        prepared.embeddedSources !== undefined &&
        prepared.embeddedSources.length > 0
      ) {
        await spawnAttachmentJobs(
          job,
          cfg,
          prepared.embeddedSources,
          undefined,
        );
      }

      // ── version from the transcribed first page: a scan has no text layer,
      //    so the content phase could not read its version; the vision
      //    transcription of page 1 can.
      if (
        identity.version === undefined ||
        identity.version.source === "source_modified"
      ) {
        const firstPage = await firstPageText(job.id);
        if (firstPage !== "") {
          const version = await resolveVersion({
            options: { ...ingestOptions, dedup: ingestOptions.dedup },
            firstPageText: firstPage,
            llm: deps.summaryClient ?? null,
            signal: scope().signal,
            onTokens: (tokens) => consumeTokens(job.id, tokens),
            onLlmError: (err) =>
              logger.warn(
                { jobId: job.id, err },
                "Version detection by the text model failed",
              ),
          });
          if (
            version !== undefined &&
            version.source !== identity.version?.source
          ) {
            identity = { ...identity, version };
            await saveIdentity(job.id, identity);
          }
        }
      }

      // ── document pass (S7): strictly ordered, after the concurrent window ─
      const docPassOutcome = await runDocumentPass({
        job,
        firstPage,
        pageCount,
        analyzer: preparedAnalyzer,
        stageRunner,
        budget,
        summaryGenerator,
        headingLevelHints: prepared.docxHeadingHints?.levelByText ?? null,
      });
      if (docPassOutcome.status !== "completed") return docPassOutcome;

      // ── emitting: stream the staged outbox to Search and reconcile ──────
      const emitOutcome = await runEmit({ job, prepared, lease });
      if (emitOutcome.status !== "completed") return emitOutcome;

      if (reparseApplied) {
        await store.patchJobConfig(
          job.id,
          { [REPARSE_APPLIED_FLAG]: false },
          fence,
        );
      }
      events.publish({ type: "done", jobId: job.id, status: "completed" });
      return { status: "completed" };
    } finally {
      await prepared.close();
    }
  }

  const env: RunnerEnv = { assertLive, clock, config, deps, emitter, events, fastPathEnabled, fastPathMaxInkRatio, identifier, logger, maxTransientWaitMs, metrics, ocr, scope, sleep, sourceStore, stageHash, store, summaryClient, vision, withRunSignal };
  const staging = createStaging(env);
  const figures = createFigures(env, staging);
  const pageSteps = createPageSteps(env);
  const { reparseCheckpoints } = createReparse(env, pageSteps);
  const support = createSupport(env);
  const { identifySourcePhase, identifyContentPhase, saveIdentity, consumeTokens, firstPageText, finishDuplicate } =
    createIdentity(env, support);

  const emit = createEmit(env, support);
  const { runEmit } = emit;

  const docpass = createDocpass(env, pageSteps);
  const { runDocumentPass } = docpass;

  const { runNativeSource, spawnAttachmentJobs } = createNative(env, staging, emit, docpass, createImages(env));

  const { drivePages } = createPagesDrive(env, staging, figures, pageSteps, support);

  return { run };
}

export type { PageRenderer } from "./page-renderer.js";
export type { ParsedVisionPage };
