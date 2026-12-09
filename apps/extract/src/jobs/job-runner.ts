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
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { buildAssetId, figureLocalId, tileLocalId, sha256Hex } from "@atf/extract-contract";
import {
  buildFigureId,
  buildFigurePlaceholder,
  isValidBoundingBox,
  type BoundingBox,
} from "@atf/extract-contract/v1";
import type {
  Block,
  BBox,
  IdentifyRequest,
  IdentifyResponse,
  PageRecord,
  TileRef,
  Transcription,
} from "@atf/extract-contract/v2";
import { Readable } from "node:stream";
import { RevisionTransientError } from "../revision-client.js";
import { resolveFormat } from "../formats.js";
import { ExtractError } from "../errors.js";
import { quotedParentOf, withQuotedHistory } from "../pipeline/native/index.js";
import { textFingerprint } from "./fingerprint.js";
import {
  PAGE_WINDOW_KEY,
  firstPageOf,
  hasPageSelection,
  pageWindowOf,
} from "./page-window.js";
import {
  EMAIL_KEY,
  FINGERPRINT_MAX_PAGES,
  IDENTITY_KEY,
  INHERITED_ATTRIBUTE_KEYS,
  attachmentReference,
  childJobId,
  identityOf,
  identifyRequestFor,
  ingestOptionsOf,
  resolveVersion,
  type JobIdentity,
} from "./identity.js";
import {
  LeaseLostError,
  type JobRow,
  type AssetOutboxRow,
  type Fence,
  type PageStageRow,
  type StageUnit,
} from "../persistence/types.js";
import type { StageKey } from "../persistence/extract-queries.js";
import type { VisionClient, VisionPageResult } from "../vision/client.js";
import {
  parseVisionPage,
  parseTranscription,
  labelCoverage,
  type ParsedVisionPage,
} from "../vision/response.js";
import type { FigureCrop } from "../pipeline/raster.js";
import type { JobRunContext, JobRunner, JobRunOutcome } from "./worker.js";
import type { JobEventBus } from "./events.js";
import {
  BudgetExhaustedError,
  DEFAULT_BACKOFF,
  PermanentStageError,
  StageNotDueError,
  TransientStageError,
  backoffMs,
  createStageRunner,
  isStageOutput,
  recordModelResponse,
  type BudgetLedger,
  type StageExecution,
  type StageOutput,
  type StageRunner,
  type ModelPricing,
} from "./stage-runner.js";
import {
  RESTARTABLE_STAGES,
  reusePolicyFor,
  standKey as standKeyOf,
  stageOrderIndex,
  type PipelineSnapshot,
} from "./snapshot.js";
import {
  createDbBudgetLedger,
  createTenantDailyPageBudget,
  tenantDailyBudgetFailureMessage,
  type TenantDailyPageBudget,
} from "./budget.js";
import {
  classifyRenderedPage,
  resolvePageSizePt,
  type Classification,
  type PageClass,
} from "./page-classifier.js";
import { planTiles, shouldTilePage } from "../pipeline/tiling.js";
import { mergeTileTranscriptions, type TileContribution } from "../pipeline/tile-merge.js";
import {
  buildTextFastPathBlocks,
  checkFastPathCoverage,
  checkFastPathFidelity,
  detectFastPathCandidates,
  fastPathEligibility,
  fastPathMarkdown,
} from "../pipeline/text-fast-path.js";
import {
  MARKDOWN_BLOCKS_VERSION,
  headingDisplayText,
  parseMarkdownBlocks,
  tableHeaderText,
} from "../pipeline/markdown-blocks.js";
import type { PrevPageContext } from "../vision/prompts.js";
import { SUMMARY_PROMPT_VERSION } from "../summary/prompts.js";
import { TransientSummaryFailure } from "../summary/client.js";
import { createDedupRegistry, renderHash, type DedupRegistry } from "./page-dedup.js";
import type { PreparedAnalyzer } from "./page-analyzer.js";
import type { PageAnalysis } from "../pipeline/bbox-layout.js";
import type { FigureKind } from "@atf/extract-contract/v2";
import type { PreparedSource, PageImage, RenderedPageInput } from "./page-renderer.js";
import type { AssetLoader } from "./emitter.js";
import type { AssetBody } from "../revision-client.js";
import {
  createDocumentPass,
  parseDocpassState,
  type DocpassState,
} from "./docpass/document-pass.js";
import type { SummaryClient } from "../summary/client.js";
import { createSummaryGenerator, type SummaryGenerator } from "../summary/generator.js";
import type { EmitOutcome } from "./emitter.js";
import type {
  JobRunnerDeps,
} from "./job-runner-config.js";
import {
  OCR_FALLBACK_WARNING,
  TRUNCATION_WARNING,
  buildPageRecord,
  computeTableBboxes,
  emptyRecord,
  errMessage,
  figureOrdinalOf,
  filenameOf,
  isCroppable,
  pageAssetId,
  parsedOfRow,
  pass2Gate,
  refineFigures,
  reparseable,
} from "./job-runner-pages.js";
import { createStaging } from "./job-runner-staging.js";
import { createFigures } from "./job-runner-figures.js";
import { createSupport } from "./job-runner-support.js";
import { createIdentity, type IdentifyStep } from "./job-runner-identity.js";
import type { RunnerEnv } from "./job-runner-env.js";
import {
  pricingOf,
  RENDER_STAGE,
  ANALYZED_STAGE,
  VISION1_STAGE,
  CROPS_STAGE,
  FIGURE2_STAGE,
  TILED_STAGE,
  DOCPASS_STAGE,
  EMITTED_STAGE,
  CURSOR_STAGE,
  RENDER_LOOKAHEAD_PAGES,
  REPARSE_FLAG,
  REPARSE_APPLIED_FLAG,
  RESTART_APPLIED_MARKER,
  isModelStage,
  defaultSleep,
  stageMetricLabel,
  PIPELINE_REVISION,
  type RunScope,
  type VisionStageParsed,
} from "./job-runner-stages.js";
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

    let prepared: PreparedSource;
    try {
      prepared = await renderer.prepare({
        sourceSha256: job.source_sha256,
        filename: filenameOf(job),
        reference: job.reference,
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

    // ── native path: BPMN / chart-free XLSX (no model) ────────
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

  /**
   * Drive the emitting phase. Transitions the job to `emitting`, then (when an
   * emitter is configured) streams the staged outbox to Search. The AssetLoader
   * re-renders each crop deterministically from the prepared source — the crop
   * bytes were never persisted, only their checksum was, so re-rendering from
   * the one durable source keeps storage flat and the resume byte-identical.
   */
  async function runEmit(args: {
    job: JobRow;
    prepared: PreparedSource;
    lease: JobRunContext["lease"];
  }): Promise<JobRunOutcome> {
    const { job, prepared, lease } = args;
    await store.setJobStatus(job.id, "emitting", null, lease.fence);
    if (emitter === null) return { status: "completed" };
    const loader = createCropLoader({ job, prepared });
    return emitWithRecovery(job.id, lease, loader);
  }

  /**
   * Run the emitter until it commits, recovering in place where that is safe:
   *
   *   - `transient` / `incomplete` (Search unreachable, commit still missing
   *     parts): retry with backoff inside JOB_MAX_TRANSIENT_WAIT, then pause on
   *     dependency — the outbox is intact, the auto-resume reconciles.
   *   - `conflict` (a batch digest clashes with the revision, e.g. its content
   *     was rebuilt): start ONE new emit generation — a fresh revision under a
   *     new Idempotency-Key — and emit again; a second conflict fails the job
   *     with a clear message instead of pausing forever.
   */
  async function emitWithRecovery(
    jobId: string,
    lease: JobRunContext["lease"],
    loader: AssetLoader,
  ): Promise<JobRunOutcome> {
    if (emitter === null) return { status: "completed" };
    const signal = scope().signal;
    let regenerated = false;
    let attempt = 0;
    const stall = { since: null as number | null };
    for (;;) {
      assertLive();
      const fresh = await store.getJob(jobId);
      if (fresh === null)
        return { status: "failed", error: `job ${jobId} vanished` };
      const outcome: EmitOutcome = await emitter.emit(fresh, lease, loader);
      if (outcome.status === "committed") return { status: "completed" };
      if (outcome.status === "conflict") {
        if (!regenerated) {
          regenerated = true;
          logger.warn(
            { jobId, reason: outcome.reason },
            "Emit conflict; starting a new emit generation",
          );
          await store.resetEmitGeneration(jobId, lease.fence);
          continue;
        }
        return {
          status: "failed",
          error: `Search rejected the revision content with 409 even after a new emit generation: ${outcome.reason}`,
        };
      }
      attempt += 1;
      logger.warn(
        { jobId, status: outcome.status, reason: outcome.reason, attempt },
        "Emit not committed",
      );
      const retryAt = new Date(
        clock().getTime() + backoffMs(attempt, DEFAULT_BACKOFF),
      );
      const paused = await waitOrPause(stall, retryAt, signal, false);
      if (paused !== null) return paused;
    }
  }

  /**
   * Drive a natively-parsed source (BPMN, chart-free XLSX): no vision, no
   * rendering, no document pass. The contract records were already
   * built during `prepare`. This stages one emit-outbox row per record and one
   * asset-outbox row per referenced asset (in page order, all fenced), then runs
   * the emitting phase directly. `native:` asset bytes (the original `.bpmn`
   * XML) are held in memory for this run and served verbatim by the loader.
   */
  async function runNativeSource(args: {
    job: JobRow;
    native: NonNullable<PreparedSource["native"]>;
    stageRunner: StageRunner;
    lease: JobRunContext["lease"];
    cfg: Record<string, unknown>;
  }): Promise<JobRunOutcome> {
    const { job, native, stageRunner, lease, cfg } = args;
    const { fence } = scope();
    const pageCount = native.records.length;
    // A native source (BPMN, a chart-free XLSX) is staged whole: a record is a
    // sheet or a diagram, not a page of a page range. `pages` does not apply.
    if (hasPageSelection(job)) {
      logger.info(
        { jobId: job.id, pages: job.config.pages },
        "The pages selection is ignored for a native source; every record is staged",
      );
    }
    // MAX_PAGES: the same ceiling as the vision path, so a
    // native source (a many-sheet XLSX, a large BPMN set) cannot stage an
    // unbounded emit outbox either. A native record is one page here.
    if (
      config.maxPages !== undefined &&
      config.maxPages > 0 &&
      pageCount > config.maxPages
    ) {
      logger.warn(
        { jobId: job.id, pageCount, maxPages: config.maxPages },
        "Job refused: the pages to process exceed MAX_PAGES",
      );
      return {
        status: "failed",
        error: `The job covers ${pageCount} pages; the configured limit is ${config.maxPages} (MAX_PAGES)`,
      };
    }
    await store.setJobPageCount(job.id, pageCount, fence);
    events.publish({ type: "prepared", jobId: job.id, pageCount });
    await store.setJobStatus(job.id, "processing", null, fence);

    const nativeBytes = new Map(native.nativeAssets.map((a) => [a.assetId, a]));

    const records = await withUnknownQuotedHistory(job, native);
    for (const record of records) {
      assertLive();
      const page = record.page;
      const emitted = await store.getStage("page", {
        job_id: job.id,
        page,
        stage: EMITTED_STAGE,
      });
      const emittedHash = stageHash(["native-emit", job.source_sha256, page]);
      if (emitted?.status === "done") continue; // staged on a previous run
      // Stage every asset the record references (page image, figure, native).
      for (const asset of record.assets) {
        await store.stageAsset(
          {
            job_id: job.id,
            asset_id: asset.assetId,
            page,
            ...(asset.checksum !== undefined
              ? { checksum: asset.checksum }
              : {}),
            variant:
              asset.kind === "native"
                ? "native"
                : asset.kind === "page"
                  ? "page"
                  : null,
            mime_type: asset.mimeType ?? "image/png",
          },
          fence,
        );
        events.publish({
          type: "asset",
          jobId: job.id,
          page,
          assetId: asset.assetId,
          kind: asset.kind === "figure" ? "figure" : "page",
        });
      }
      await stageEmitRow(job, page, record);
      // Advance the emitted cursor so a resume does not re-stage the page.
      await stageRunner.runStage<{ page: number }, null>({
        unit: "page",
        key: { job_id: job.id, page, stage: EMITTED_STAGE },
        inputHash: emittedHash,
        fn: async () => ({ raw: null, parsed: { page } }),
      });
      events.publish({
        type: "page",
        jobId: job.id,
        page,
        pageCount,
        record,
        assetIds: record.assets.map((a) => a.assetId),
        usage: {
          requests: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
        },
      });
    }

    // An e-mail's attachments become jobs of their own (before the e-mail is
    // emitted, so a crash in between re-creates none twice: ids are stable).
    if (native.attachments !== undefined && native.attachments.length > 0) {
      await spawnAttachmentJobs(
        job,
        cfg,
        native.attachments,
        native.email?.date,
        native.childConfig,
      );
    }

    await store.setJobStatus(job.id, "emitting", null, fence);
    if (emitter !== null) {
      const outcome = await emitWithRecovery(
        job.id,
        lease,
        createNativeAssetLoader(nativeBytes),
      );
      if (outcome.status !== "completed") return outcome;
    }
    events.publish({ type: "done", jobId: job.id, status: "completed" });
    return { status: "completed" };
  }

  /**
   * An e-mail's records with its quoted history kept when the corpus does not
   * hold the message it replies to. The history was removed so a thread
   * indexes every message's words once; that is only right when the quoted
   * message is indexed itself. A lone exported reply, or a reply whose parent
   * was never ingested, keeps the history as a "Zitierter Verlauf" section.
   * A page already emitted on an earlier run is skipped by the caller, so a
   * parent arriving between two runs cannot change emitted content.
   */
  async function withUnknownQuotedHistory(
    job: JobRow,
    native: NonNullable<PreparedSource["native"]>,
  ): Promise<PageRecord[]> {
    const quoted = native.quotedHistory;
    if (
      native.email === undefined ||
      quoted === undefined ||
      quoted.trim() === ""
    )
      return native.records;
    const parent = quotedParentOf(native.email);
    // A message of an mbox export: its siblings are ingested with it, so a
    // parent in the same export counts as known whichever child runs first.
    const siblings = (job.config as { mboxMessageIds?: unknown })
      .mboxMessageIds;
    if (
      parent !== undefined &&
      Array.isArray(siblings) &&
      siblings.includes(parent)
    )
      return native.records;
    const known =
      parent !== undefined
        ? await store.knownEmailMessageIds(job.collection, [parent])
        : new Set<string>();
    if (parent !== undefined && known.has(parent)) return native.records;
    logger.info(
      { jobId: job.id, parent: parent ?? null },
      "Quoted history kept: the message it quotes is not in the corpus",
    );
    return native.records.map((r, i) =>
      i === 0 ? withQuotedHistory(r, quoted) : r,
    );
  }

  /**
   * Store each attachment in the source store and create a queued job for it,
   * under `<e-mail reference>/<file name>`, with the e-mail as its parent (so
   * Search groups it into the e-mail's thread) and the e-mail's date as its
   * version fallback. The job id is derived from the parent job and the
   * attachment's position, so a resumed parent never creates a second child.
   * An attachment in a format Extract cannot read is listed in the e-mail's
   * text only.
   */
  async function spawnAttachmentJobs(
    job: JobRow,
    cfg: Record<string, unknown>,
    attachments: ReadonlyArray<{
      filename: string;
      mimeType: string;
      content: Uint8Array;
    }>,
    emailDate: string | undefined,
    childConfig: Record<string, unknown> = {},
  ): Promise<void> {
    if (sourceStore === null) {
      logger.info(
        { jobId: job.id, count: attachments.length },
        "No source store; e-mail attachments are not ingested",
      );
      return;
    }
    const taken = new Set<string>();
    for (const [index, attachment] of attachments.entries()) {
      assertLive();
      const reference = attachmentReference(
        job.reference,
        attachment.filename,
        taken,
      );
      const childId = childJobId(job.id, index);
      if ((await store.getJob(childId)) !== null) continue;
      const resolved = resolveFormat({
        buffer: attachment.content,
        filename: attachment.filename,
        declaredMimeType: attachment.mimeType,
      });
      if (!resolved.ok) {
        const warning = `Attachment "${attachment.filename}" not ingested: ${resolved.reason}`;
        if (!job.warnings.includes(warning))
          await store.appendJobWarning(job.id, warning, scope().fence);
        continue;
      }
      const stored = await sourceStore.putStream(
        Readable.from(Buffer.from(attachment.content)),
        {
          maxBytes: attachment.content.length,
        },
      );
      // An attachment carries its e-mail's tags, metadata and source label, so
      // a tag filter finds the attachment where it finds the e-mail.
      const inherited = [
        "collection",
        "snapshot",
        "acl",
        "dedup",
        "pages",
        ...INHERITED_ATTRIBUTE_KEYS,
      ] as const;
      await store.createJob({
        id: childId,
        reference,
        source_sha256: stored.sha256,
        status: "queued",
        collection: job.collection,
        config: {
          ...Object.fromEntries(
            inherited
              .filter((k) => cfg[k] !== undefined)
              .map((k) => [k, cfg[k]]),
          ),
          source: {
            filename: attachment.filename,
            mimeType: resolved.format.mimeType,
            bytes: stored.size,
          },
          parent: { reference: job.reference, jobId: job.id },
          ...(emailDate !== undefined ? { sourceModifiedAt: emailDate } : {}),
          ...childConfig,
        },
        pipeline_hash: job.pipeline_hash,
        prompt_hash: job.prompt_hash,
        visibility: job.visibility,
        priority: job.priority,
        ...(job.token_budget !== null
          ? { token_budget: job.token_budget }
          : {}),
        ...(job.callback_url !== null
          ? { callback_url: job.callback_url }
          : {}),
      });
      logger.info(
        { jobId: job.id, childJobId: childId, reference },
        "Attachment / embedded file queued as its own job",
      );
    }
  }

  /**
   * An {@link AssetLoader} for a native source. A `native:` asset resolves to
   * its held bytes (the original `.bpmn` XML); any other asset (a native page
   * placeholder) has no bytes and is skipped, exactly as the emitter tolerates a
   * missing crop.
   */
  function createNativeAssetLoader(
    bytes: Map<
      string,
      {
        assetId: string;
        localId?: string;
        buffer: Uint8Array;
        mimeType: string;
      }
    >,
  ): AssetLoader {
    return {
      async load(row: AssetOutboxRow): Promise<AssetBody | null> {
        const entry = bytes.get(row.asset_id);
        if (entry === undefined) return null;
        return {
          assetId: entry.assetId,
          buffer: entry.buffer,
          mimeType: entry.mimeType,
          checksum: sha256Hex(entry.buffer),
          kind: "native",
          ...(entry.localId !== undefined ? { localId: entry.localId } : {}),
        };
      },
    };
  }

  /**
   * An {@link AssetLoader} that resolves an asset-outbox row to its bytes by
   * re-rendering the crop from the prepared source. The page comes from the
   * outbox row's `page` column and the bbox from THAT page's staged record — a
   * single-row lookup, cached for a handful of pages — so the loader never
   * loads every page payload. Only a legacy row without a
   * page falls back to a one-time index over the staged records.
   */
  function createCropLoader(deps: {
    job: JobRow;
    prepared: PreparedSource;
  }): AssetLoader {
    const { job, prepared } = deps;
    interface CropEntry {
      page: number;
      bbox: BBox | undefined;
      kind: string;
      localId: string;
    }
    const PAGE_CACHE = 16;
    const byPage = new Map<number, Map<string, CropEntry>>();
    let legacyIndex: Map<string, CropEntry> | null = null;

    function entriesOf(record: PageRecord): Map<string, CropEntry> {
      const map = new Map<string, CropEntry>();
      for (const asset of record.assets) {
        map.set(asset.assetId, {
          page: asset.page ?? record.page,
          bbox: asset.bbox,
          kind: asset.kind,
          localId: asset.localId,
        });
      }
      return map;
    }

    async function pageEntries(page: number): Promise<Map<string, CropEntry>> {
      const cached = byPage.get(page);
      if (cached !== undefined) return cached;
      const row = await store.getEmitBatch(job.id, page);
      const record = (row?.payload as { record?: PageRecord } | null)?.record;
      const entries =
        record !== undefined ? entriesOf(record) : new Map<string, CropEntry>();
      byPage.set(page, entries);
      if (byPage.size > PAGE_CACHE) {
        const oldest = byPage.keys().next().value;
        if (oldest !== undefined) byPage.delete(oldest);
      }
      return entries;
    }

    async function legacyEntry(
      assetId: string,
    ): Promise<CropEntry | undefined> {
      if (legacyIndex === null) {
        const built = new Map<string, CropEntry>();
        const meta = await store.listEmitBatchMeta(job.id);
        const window = 50;
        const last = meta.reduce((m, r) => Math.max(m, r.page_to), 0);
        for (let from = 1; from <= last; from += window) {
          for (const row of await store.emitBatchesInRange(
            job.id,
            from,
            from + window - 1,
          )) {
            const record = (row.payload as { record?: PageRecord } | null)
              ?.record;
            if (record === undefined) continue;
            for (const [id, entry] of entriesOf(record)) built.set(id, entry);
          }
        }
        legacyIndex = built;
      }
      return legacyIndex.get(assetId);
    }

    return {
      async load(row: AssetOutboxRow): Promise<AssetBody | null> {
        const entry =
          row.page !== undefined && row.page !== null
            ? (await pageEntries(Number(row.page))).get(row.asset_id)
            : await legacyEntry(row.asset_id);
        if (entry === undefined) return null;
        try {
          // A figure crop OR a tile: both are a bbox region re-rendered from the
          // source (tile bytes are not stored, they reproduce on demand exactly
          // like a figure crop).
          if (
            (entry.kind === "figure" || entry.kind === "tile") &&
            entry.bbox !== undefined &&
            isValidBoundingBox(entry.bbox)
          ) {
            const pageImage = await prepared.render(entry.page);
            const crop = await prepared.renderFigureCrop(
              entry.page,
              entry.bbox as unknown as BoundingBox,
              pageImage.image,
            );
            return {
              assetId: row.asset_id,
              buffer: crop.buffer,
              mimeType: crop.mimeType,
              checksum: sha256Hex(crop.buffer),
              kind: entry.kind,
              localId: entry.localId,
              page: entry.page,
              bbox: entry.bbox,
            };
          }
          // A page image (or a figure without a usable bbox): the full page.
          const rendered = await prepared.render(entry.page);
          return {
            assetId: row.asset_id,
            buffer: rendered.image.buffer,
            mimeType: rendered.image.mimeType,
            checksum: sha256Hex(rendered.image.buffer),
            kind: "page",
            localId: entry.localId,
            page: entry.page,
          };
        } catch (err) {
          logger.warn(
            { jobId: job.id, assetId: row.asset_id, err },
            "Crop re-render failed",
          );
          return null;
        }
      },
    };
  }

  /**
   * The reparse pass: walk the document in page windows and
   * re-apply the current parsers to every persisted raw response — Pass 1
   * (`vision1`, re-snapping figure bboxes deterministically from a re-render),
   * Pass 2 (`figure2`) and tiles (`tiled`) — WITHOUT any model call. Units that
   * failed permanently but kept their raw response (a parse/post-processing
   * failure) are repaired too. Returns how many checkpoints were rewritten.
   */
  async function reparseCheckpoints(args: {
    job: JobRow;
    /** First page of the job's `pages` window (1 without one). */
    firstPage: number;
    pageCount: number;
    prepared: PreparedSource;
    analyzer: PreparedAnalyzer | null;
    stageRunner: StageRunner;
  }): Promise<number> {
    const { job, firstPage, pageCount, prepared, stageRunner } = args;
    const WINDOW = 100;
    const threshold = config.labelCoverageMin / 100;
    let count = 0;
    for (let from = firstPage; from <= pageCount; from += WINDOW) {
      assertLive();
      const to = Math.min(pageCount, from + WINDOW - 1);
      const figuresByPage = new Map<number, VisionStageParsed["figures"]>();

      for (const row of await store.listStagesWindow(
        "page",
        job.id,
        VISION1_STAGE,
        from,
        to,
      )) {
        let parsed =
          row.status === "done"
            ? parsedOfRow<VisionStageParsed>(row)
            : undefined;
        if (reparseable(row)) {
          const result = await stageRunner.reparseRow<
            VisionStageParsed,
            string
          >("page", row, (raw, existing) =>
            rebuildVisionFromRaw(existing, raw, prepared, args.analyzer),
          );
          if (result !== null) {
            parsed = result.parsed;
            count += 1;
          }
        }
        if (parsed !== undefined) figuresByPage.set(row.page, parsed.figures);
      }

      for (const row of await store.listStagesWindow(
        "figure",
        job.id,
        FIGURE2_STAGE,
        from,
        to,
      )) {
        if (!reparseable(row)) continue;
        const figure = figuresByPage
          .get(row.page)
          ?.find((f) => f.id === row.figure_id);
        if (figure === undefined) continue; // the figure no longer exists after Pass-1 reparse
        const kind = figure.kind ?? "other";
        const labels = figure.labels ?? [];
        const result = await stageRunner.reparseRow(
          "figure",
          row,
          (raw: string) => {
            const reparsed = parseTranscription(kind, raw);
            if (reparsed === null) return undefined;
            const coverage = labelCoverage(labels, reparsed.transcription);
            const warnings = [...reparsed.warnings];
            if (labels.length > 0 && coverage < threshold) {
              warnings.push(
                `Pass 2 für Abbildung ${figure.id}: Label-Coverage ${(coverage * 100).toFixed(0)} % unter ${config.labelCoverageMin} % (reparse).`,
              );
            }
            return {
              transcription: reparsed.transcription,
              coverage,
              warnings,
            };
          },
        );
        if (result !== null) count += 1;
      }

      for (const row of await store.listStagesWindow(
        "tile",
        job.id,
        TILED_STAGE,
        from,
        to,
      )) {
        if (!reparseable(row)) continue;
        const result = await stageRunner.reparseRow(
          "tile",
          row,
          (raw: string) => {
            const reparsed = parseTranscription("technical_drawing", raw);
            if (reparsed === null) return undefined;
            return {
              transcription: reparsed.transcription,
              warnings: reparsed.warnings,
            };
          },
        );
        if (result !== null) count += 1;
      }
    }
    return count;
  }

  /**
   * Rebuild a page's Pass-1 stage result from its persisted raw response: the
   * tolerant parser, then the deterministic S4 refinement (re-rendering the page
   * only when a figure has a croppable bbox). Fields that do not come from the
   * response (render geometry, page class, render hash, usage) are kept from
   * the previous result, or re-derived deterministically for a unit that failed
   * before it ever had one. Returns undefined when the page cannot be rendered.
   */
  async function rebuildVisionFromRaw(
    existing: PageStageRow,
    raw: string,
    prepared: PreparedSource,
    preparedAnalyzer: PreparedAnalyzer | null,
  ): Promise<VisionStageParsed | undefined> {
    const page = existing.page;
    const prev =
      existing.status === "done"
        ? parsedOfRow<VisionStageParsed>(existing)
        : undefined;
    if (prev?.fastPath === true) return undefined;
    const stored = isStageOutput(existing.output)
      ? (existing.output as StageOutput)
      : undefined;
    const response = stored?.response;
    const parsedPage = parseVisionPage(raw, page);
    const croppable = parsedPage.figures.some((f) => isCroppable(f.bbox));

    let rendered: Awaited<ReturnType<PreparedSource["render"]>> | null = null;
    if (prev === undefined || croppable) {
      try {
        rendered = await prepared.render(page);
      } catch (err) {
        logger.warn(
          { jobId: existing.job_id, page, err },
          "Reparse: page could not be re-rendered",
        );
        return undefined;
      }
    }
    const analysis =
      croppable || prev === undefined
        ? await runPageAnalysis(preparedAnalyzer, page)
        : null;
    const image: PageImage = rendered?.image ?? {
      buffer: new Uint8Array(0),
      mimeType: "image/png",
      width: 1,
      height: 1,
    };
    const figures = await refineFigures(parsedPage.figures, image, analysis);
    // Geometry and class are kept from the previous result (a reparse must not
    // change the tile grid, which would require new model calls); a unit that
    // never had a result derives them deterministically from the re-render.
    const sizePt =
      prev?.size !== undefined
        ? { widthPt: prev.size.wPt, heightPt: prev.size.hPt }
        : resolvePageSizePt(rendered ?? { image }, analysis, config.renderDpi);
    const pageClass: PageClass =
      prev?.pageClass ??
      (rendered !== null
        ? (
            await classifyRenderedPage({
              imageBuffer: rendered.image.buffer,
              rawText: rendered.rawText,
              usedOcr: rendered.usedOcr,
              sizePt,
              analysis,
            })
          ).class
        : "text");
    // Re-locate the table regions when the reparse re-ran the S2 analysis;
    // otherwise keep the previously located boxes (a reparse must not lose
    // geometry it already had).
    const tableBboxes =
      analysis !== null
        ? computeTableBboxes(parsedPage.markdown, page, analysis)
        : prev?.tableBboxes;
    const truncated = prev?.truncated ?? response?.truncated ?? false;
    const hash =
      prev?.renderHash !== undefined
        ? prev.renderHash
        : rendered !== null
          ? await renderHash(rendered.image.buffer)
          : null;
    return {
      summary: parsedPage.summary,
      markdown: parsedPage.markdown,
      figures,
      tables: parsedPage.tables.map((t) => ({
        index: t.index,
        continues: t.continues,
        continuationOf: t.continuationOf,
      })),
      ...(tableBboxes !== undefined ? { tableBboxes } : {}),
      warnings: [
        ...parsedPage.warnings,
        ...(truncated ? [TRUNCATION_WARNING] : []),
      ],
      usedOcr: prev?.usedOcr ?? rendered?.usedOcr ?? false,
      usage: prev?.usage ?? {
        requests: response?.requests ?? 0,
        promptTokens: response?.promptTokens ?? 0,
        completionTokens: response?.completionTokens ?? 0,
        totalTokens: response?.totalTokens ?? 0,
      },
      truncated,
      size: { wPt: sizePt.widthPt, hPt: sizePt.heightPt },
      imageWidth: prev?.imageWidth ?? image.width,
      imageHeight: prev?.imageHeight ?? image.height,
      pageClass,
      renderHash: hash,
      // Not derived from the response: carried over unchanged.
      ...(prev?.prevPageContext !== undefined
        ? { prevPageContext: prev.prevPageContext }
        : {}),
      ...(prev?.prevPageContextHash !== undefined
        ? { prevPageContextHash: prev.prevPageContextHash }
        : {}),
      ...(prev?.dedupOf !== undefined ? { dedupOf: prev.dedupOf } : {}),
    };
  }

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
      args.headingLevelHints !== null
        ? { headingLevelHints: args.headingLevelHints }
        : {},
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
   * Map a summary-stage failure to a job pause outcome, or `null` when it is not
   * a pause-worthy failure (the caller rethrows). A budget exhaustion pauses on
   * `budget`; a transient text-LLM outage pauses on `dependency` with the
   * checkpoint's retry instant, so the auto-resume picks it up once it is due.
   */
  function summaryPauseOutcome(
    err: unknown,
    jobId: string,
    page: number,
  ): JobRunOutcome | null {
    if (err instanceof BudgetExhaustedError) {
      logger.info({ jobId, page }, "Summary paused: token budget exhausted");
      return { status: "paused", reason: "budget" };
    }
    if (err instanceof StageNotDueError) {
      return { status: "paused", reason: "dependency", retryAt: err.retryAt };
    }
    if (err instanceof TransientStageError) {
      logger.warn(
        { jobId, page, err: err.message },
        "Summary paused: text-LLM unreachable",
      );
      return { status: "paused", reason: "dependency" };
    }
    return null;
  }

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

  /** Result of running one page through its stages. */
  interface PageResult {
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
      `fastPath:${fastPathEnabled ? fastPathMaxInkRatio : "off"}`,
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
          let response: VisionPageResult;
          // Set when the Tesseract fallback produced this page's text;
          // drives the warning and `usedOcr` on the checkpoint.
          let ocrFallback = false;
          try {
            response = await vision.analyzePage({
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
              throw error;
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
              throw error;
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
          const parsed = parseVisionPage(response.raw, page);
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
              ...parsed.warnings,
              ...(response.truncated ? [TRUNCATION_WARNING] : []),
              ...(ocrFallback ? [OCR_FALLBACK_WARNING] : []),
            ],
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

  /**
   * Reuse an already-processed identical page's vision result (task 2.2,
   * ). Loads the source page's `vision1` checkpoint; when it is
   * `done` with a persisted raw response, returns a stage result that carries
   * the source's raw + parsed but re-anchored to this page's size/image
   * dimensions (so crops and the record use this page's own geometry, which is
   * identical anyway). Returns `null` when the source checkpoint is not ready —
   * the caller then falls back to a fresh vision call.
   */
  async function reuseVisionFromPage(
    job: JobRow,
    sourcePage: number,
    page: number,
    rendered: Awaited<ReturnType<PreparedSource["render"]>>,
  ): Promise<{ raw: string | null; parsed: VisionStageParsed } | null> {
    const sourceRow = await store.getStage("page", {
      job_id: job.id,
      page: sourcePage,
      stage: VISION1_STAGE,
    });
    if (sourceRow === null || sourceRow.status !== "done") return null;
    const output = sourceRow.output as { raw?: unknown; parsed?: VisionStageParsed } | null;
    const sourceParsed = output?.parsed;
    if (sourceParsed === undefined) return null;

    logger.debug(
      { jobId: job.id, page, sourcePage },
      "Identical render hash; reusing the source page's vision result (no model call)",
    );
    // Figure ids are page-scoped (`p<page>-f<n>`) and must be document-unique,
    // so the copy re-ids them for this page — exactly the ids a re-parse of the
    // copied raw response as this page yields — and rewrites the body
    // placeholders in lockstep.
    let markdown = sourceParsed.markdown;
    const figures = sourceParsed.figures.map((figure, index) => {
      const id = buildFigureId(page, index + 1);
      markdown = markdown.split(buildFigurePlaceholder(figure.id)).join(buildFigurePlaceholder(id));
      const { transcription: _transcription, ...rest } = figure;
      return { ...rest, id };
    });
    // A fast-path source carries page-stamped blocks; re-stamp them likewise.
    const fastPathBlocks = sourceParsed.fastPathBlocks?.map((block) => ({
      ...block,
      id: block.id.replace(/^p\d+-/, `p${page}-`),
      page,
    }));
    const parsed: VisionStageParsed = {
      ...sourceParsed,
      markdown,
      figures,
      ...(fastPathBlocks !== undefined ? { fastPathBlocks } : {}),
      // Re-anchor to this page's own (identical) rendered geometry. Size and
      // class are the source's: the render is byte-identical.
      usedOcr: rendered.usedOcr,
      imageWidth: rendered.image.width,
      imageHeight: rendered.image.height,
      // The reused copy costs no tokens.
      usage: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      // Pass 2 / tiling copy the source page's results (no model call).
      dedupOf: sourceParsed.dedupOf ?? sourcePage,
      // The copy was not produced from any context of its own.
      prevPageContext: null,
      prevPageContextHash: null,
    };
    const raw = typeof output?.raw === "string" ? output.raw : null;
    return { raw, parsed };
  }

  /**
   * Attempt the deterministic text fast-path for a page (task 2.9, requirements
   * 7.5, 18.1). Returns a fully-formed {@link VisionStageParsed} when the page
   * qualifies — built from the S2 geometry with NO model call, all-zero usage —
   * or `null` when the eligibility gate says the page must go through vision.
   *
   * The gate (every step conservative — any doubt → `null`, vision runs):
   *   1. {@link fastPathEligibility} on the page's classification (computed by
   *      the caller WITH the ink-outside-blocks ratio): text class, usable
   *      geometry, ink at or below the ceiling;
   *   2. no table/figure candidate in the geometry or the text layer
   *      ({@link detectFastPathCandidates}: column-aligned lines, captions);
   *   3. the built blocks cover the text layer's words
   *      ({@link checkFastPathCoverage});
   * 4. the fidelity check does not flag — a flagged check
   *      falls back to vision instead of emitting a divergent page.
   *
   * Records the fidelity outcome and, on success, the fast-path route. Never
   * throws: any failure degrades to `null` so the page safely uses vision.
   */
  async function tryFastPath(
    page: number,
    rendered: RenderedPageInput,
    analysis: PageAnalysis,
    classification: Classification,
    sizePt: { widthPt: number; heightPt: number },
  ): Promise<VisionStageParsed | null> {
    try {
      const decision = fastPathEligibility({
        enabled: fastPathEnabled,
        classification,
        analysis,
        maxInkRatio: fastPathMaxInkRatio,
      });
      if (!decision.eligible) {
        logger.debug({ page, reason: decision.reason }, "Text fast-path declined; using vision");
        return null;
      }

      const candidates = detectFastPathCandidates(analysis, rendered.rawText);
      if (candidates.table || candidates.figure) {
        logger.debug({ page, candidates }, "Text fast-path declined: table/figure candidate; using vision");
        return null;
      }

      const blocks = buildTextFastPathBlocks(analysis, page);
      if (blocks.length === 0) {
        // No blocks could be built despite passing the gate (all-empty text):
        // let vision handle it rather than emit an empty page.
        return null;
      }

      // The blocks must reproduce the text layer: a word the geometry lost
      // (text outside every block, a dropped run) means the page is not what
      // the text layer says, so vision handles it.
      const coverage = checkFastPathCoverage(rendered.rawText, blocks);
      if (!coverage.complete) {
        logger.debug({ page, coverage: coverage.ratio }, "Text fast-path declined: incomplete token coverage");
        return null;
      }

      // The fidelity check stays active and is binding: a
      // flagged divergence between blocks and text layer falls back to vision.
      const fidelity = checkFastPathFidelity(rendered.rawText, blocks);
      metrics?.recordTextFidelity({ flagged: fidelity.flagged, missingTokens: fidelity.missing.length });
      if (fidelity.flagged) {
        logger.info(
          { page, missing: fidelity.missing.length },
          "Text fast-path declined: fidelity check flagged a divergence; using vision",
        );
        return null;
      }
      metrics?.recordFastPath("fast-path");

      logger.debug({ page, blocks: blocks.length }, "Text fast-path: blocks built from S2, no vision call");

      const parsed: VisionStageParsed = {
        summary: undefined,
        // No Pass-1 summary on the fast path (no vision call); the separate,
        // checkpointed `summary:page` stage fills it over the text-LLM when one
        // is configured. The page markdown is left empty because the blocks
        // below are authoritative.
        markdown: "",
        figures: [],
        tables: [],
        warnings: [],
        usedOcr: false,
        usage: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        truncated: false,
        size: { wPt: sizePt.widthPt, hPt: sizePt.heightPt },
        imageWidth: rendered.image.width,
        imageHeight: rendered.image.height,
        pageClass: "text",
        renderHash: await renderHash(rendered.image.buffer),
        fastPath: true,
        fastPathBlocks: blocks,
      };
      return parsed;
    } catch (err) {
      logger.warn({ page, err }, "Text fast-path failed; falling back to vision");
      return null;
    }
  }

  /**
   * Run the deterministic S2 analysis for a page, returning `null` when there
   * is no analyzer bound. Never throws — the analyzer degrades to an empty
   * analysis on any per-page failure — so a hint that cannot be produced simply
   * is not produced, and the page falls through to vision unhinted.
   */
  async function runPageAnalysis(
    preparedAnalyzer: PreparedAnalyzer | null,
    page: number,
  ): Promise<PageAnalysis | null> {
    if (preparedAnalyzer === null) return null;
    const started = Date.now();
    try {
      const analysis = await preparedAnalyzer.analyze(page, scope().signal);
      metrics?.recordStage?.({ stage: "analyzed", outcome: "done", durationMs: Date.now() - started });
      return analysis;
    } catch (err) {
      assertLive();
      metrics?.recordStage?.({ stage: "analyzed", outcome: "failed_transient", durationMs: Date.now() - started });
      logger.warn({ page, err }, "S2 page analysis failed; continuing without heading hints");
      return null;
    }
  }

  /**
   * The previous-page context for page N's Pass-1 prompt (≤ tokens): the
   * headings of page N−1 (from its blocks) and the header row of a table page
   * N−1 left open (`continues`).
   *
   * ## Why this is resume-idempotent without being in the input hash
   *
   * Pages run concurrently, so whether page N−1 is finished when page N starts
   * depends on scheduling. The context is therefore used ONLY when page N−1's
   * `vision1` checkpoint is already `done`; otherwise page N runs without it —
   * never waiting on N−1, so there is no ordering deadlock. The context is NOT
   * folded into the `vision1` input hash: a resume would otherwise see N−1 done
   * (where the first run did not), compute a different hash and pay for a
   * second model call for an already finished page. Instead the context that
   * was actually used, and its hash, are persisted on page N's checkpoint; a
   * resume reuses that checkpoint verbatim (same input hash), so the result is
   * identical and no model is called twice. The full heading chain from pages
   * 1..N−1 is the ordered document pass's state and is not available here;
   * page N−1's own headings are the bounded stand-in the design allows.
   */
  async function prevPageContextFor(
    job: JobRow,
    page: number,
  ): Promise<{ context: PrevPageContext | null; hash: string | null }> {
    const none = { context: null, hash: null };
    if (page <= 1) return none;
    const row = await store.getStage("page", { job_id: job.id, page: page - 1, stage: VISION1_STAGE });
    if (row === null || row.status !== "done") return none;
    const prevParsed = parsedOfRow<VisionStageParsed>(row);
    if (prevParsed === undefined) return none;
    const blocks =
      prevParsed.fastPath === true && prevParsed.fastPathBlocks !== undefined
        ? prevParsed.fastPathBlocks
        : parseMarkdownBlocks(prevParsed.markdown, { page: page - 1, source: "vision" }).items.flatMap((i) =>
            i.kind === "block" ? [i.block] : [],
          );
    const headingChain = blocks.flatMap((b) => (b.type === "heading" ? [headingDisplayText(b)] : []));
    let lastTableHeader: string | undefined;
    for (const block of blocks) {
      if (block.type === "table" && block.continues === true) lastTableHeader = tableHeaderText(block);
    }
    if (headingChain.length === 0 && lastTableHeader === undefined) return none;
    const context: PrevPageContext = {
      headingChain,
      ...(lastTableHeader !== undefined ? { lastTableHeader } : {}),
    };
    return { context, hash: sha256Hex(JSON.stringify(context)) };
  }

  /**
   * The page summary of a fast-path page: a fast-path page
   * made no vision call and so has no Pass-1 summary. When the text-LLM is
   * configured it is produced as its own checkpointed, budget-gated stage
   * `summary:page` over the page's block text; a resume reuses the checkpoint
   * with no model call. Without a summary client (or on a vision page) this is
   * a no-op. A text-LLM outage surfaces as a transient stage failure, so the
   * page backs off and the job pauses on dependency like a vision outage.
   */
  async function runFastPathSummary(args: {
    job: JobRow;
    page: number;
    stageRunner: StageRunner;
    budget: BudgetLedger;
    visionParsed: VisionStageParsed;
  }): Promise<void> {
    const { job, page, stageRunner, budget, visionParsed } = args;
    if (summaryClient === null || visionParsed.fastPath !== true || visionParsed.summary !== undefined) return;
    const content = fastPathMarkdown(visionParsed.fastPathBlocks ?? []);
    if (content.trim() === "") return;
    // A render-hash duplicate copies the source page's summary (no call).
    let sourceCopy: { raw: string | null; parsed: { summary: string } } | null = null;
    if (visionParsed.dedupOf !== undefined) {
      const row = await store.getStage("page", { job_id: job.id, page: visionParsed.dedupOf, stage: "summary:page" });
      const copied = row?.status === "done" ? parsedOfRow<{ summary: string }>(row) : undefined;
      if (copied !== undefined && typeof copied.summary === "string") {
        sourceCopy = { raw: copied.summary, parsed: copied };
      }
    }
    const result = await stageRunner.runStage<{ summary: string } | undefined, string>({
      unit: "page",
      key: { job_id: job.id, page, stage: "summary:page" },
      inputHash: stageHash([
        "summary:page",
        job.source_sha256,
        page,
        SUMMARY_PROMPT_VERSION,
        config.summaryModel ?? "",
        sha256Hex(content),
      ]),
      ...(sourceCopy !== null
        ? {}
        : { budget: { ledger: budget, estimatedTokens: config.summaryTokenEstimate ?? 512, ...pricingOf(config.summaryPricing) } }),
      fn: async () => {
        if (sourceCopy !== null) return { raw: sourceCopy.raw, parsed: sourceCopy.parsed, tokensUsed: 0 };
        try {
          const res = await summaryClient.summarize({ scope: "page", content });
          return { raw: res.text, parsed: { summary: res.text }, tokensUsed: res.usage.totalTokens };
        } catch (err) {
          if (err instanceof TransientSummaryFailure) throw new TransientStageError(err.message, err);
          throw err;
        }
      },
    });
    const summary = result.parsed?.summary?.trim();
    if (summary !== undefined && summary !== "") visionParsed.summary = summary;
  }

  const env: RunnerEnv = { assertLive, clock, config, deps, events, identifier, logger, maxTransientWaitMs, scope, sleep, stageHash, store, vision };
  const staging = createStaging(env);
  const { stageCrops, lease_guardStageAsset, lease_guardStageTileAsset, stageEmitRow } = staging;
  const { runFigurePass2, runTilePass } = createFigures(env, staging);
  const support = createSupport(env);
  const { waitOrPause } = support;
  const { identifySourcePhase, identifyContentPhase, saveIdentity, consumeTokens, firstPageText, finishDuplicate } =
    createIdentity(env, support);

  return { run };
}

export type { PageRenderer } from "./page-renderer.js";
export type { ParsedVisionPage };
