// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * jobs/job-runner-page-steps.ts
 *
 * Per-page steps of the vision stage: analysis, previous-page context, the text fast path and render-hash reuse.
 *
 * Moved out of `job-runner.ts` unchanged: the functions close over the runner's
 * environment ({@link RunnerEnv}) exactly as they closed over `createJobRunner`.
 */

import { sha256Hex } from "@atf/extract-contract";
import { buildFigureId, buildFigurePlaceholder } from "@atf/extract-contract/v1";
import type { JobRow } from "../persistence/types.js";
import { TransientStageError, type BudgetLedger, type StageRunner } from "./stage-runner.js";
import type { Classification } from "./page-classifier.js";
import { buildTextFastPathBlocks, checkFastPathCoverage, checkFastPathFidelity, detectFastPathCandidates, fastPathEligibility, fastPathMarkdown } from "../pipeline/text-fast-path.js";
import { headingDisplayText, parseMarkdownBlocks, tableHeaderText } from "../pipeline/markdown-blocks.js";
import type { PrevPageContext } from "../vision/prompts.js";
import { SUMMARY_PROMPT_VERSION } from "../summary/prompts.js";
import { TransientSummaryFailure } from "../summary/client.js";
import { renderHash } from "./page-dedup.js";
import type { PreparedAnalyzer } from "./page-analyzer.js";
import type { PageAnalysis } from "../pipeline/bbox-layout.js";
import type { PreparedSource, RenderedPageInput } from "./page-renderer.js";
import { parsedOfRow } from "./job-runner-pages.js";
import { pricingOf, VISION1_STAGE, type VisionStageParsed } from "./job-runner-stages.js";
import type { RunnerEnv } from "./job-runner-env.js";

export type PageSteps = ReturnType<typeof createPageSteps>;

export function createPageSteps(env: RunnerEnv) {
  const { assertLive, config, fastPathEnabled, fastPathMaxInkRatio, logger, metrics, scope, stageHash, store, summaryClient } = env;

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

  return { runPageAnalysis, prevPageContextFor, runFastPathSummary, tryFastPath, reuseVisionFromPage };
}
