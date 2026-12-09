// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * jobs/job-runner-reparse.ts
 *
 * Reparse of stored vision responses: re-derives page checkpoints without a model call.
 *
 * Moved out of `job-runner.ts` unchanged: the functions close over the runner's
 * environment ({@link RunnerEnv}) exactly as they closed over `createJobRunner`.
 */

import type { JobRow, PageStageRow } from "../persistence/types.js";
import { parseVisionPage, parseTranscription, labelCoverage } from "../vision/response.js";
import { isStageOutput, type StageOutput, type StageRunner } from "./stage-runner.js";
import { classifyRenderedPage, resolvePageSizePt, type PageClass } from "./page-classifier.js";
import { renderHash } from "./page-dedup.js";
import type { PreparedAnalyzer } from "./page-analyzer.js";
import type { PreparedSource, PageImage } from "./page-renderer.js";
import { TRUNCATION_WARNING, computeTableBboxes, isCroppable, parsedOfRow, refineFigures, reparseable } from "./job-runner-pages.js";
import { VISION1_STAGE, FIGURE2_STAGE, TILED_STAGE, type VisionStageParsed } from "./job-runner-stages.js";
import type { RunnerEnv } from "./job-runner-env.js";
import type { PageSteps } from "./job-runner-page-steps.js";

export function createReparse(env: RunnerEnv, pageSteps: PageSteps) {
  const { runPageAnalysis } = pageSteps;
  const { assertLive, config, logger, store } = env;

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

  return { reparseCheckpoints };
}
