// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * jobs/job-runner-figures.ts
 *
 * Figure Pass 2 and the large-format tile pass of a page.
 *
 * Moved out of `job-runner.ts` unchanged: the functions close over the runner's
 * environment ({@link RunnerEnv}) exactly as they closed over `createJobRunner`.
 */

import { buildAssetId, tileLocalId } from "@atf/extract-contract";
import { buildFigureId, type BoundingBox } from "@atf/extract-contract/v1";
import type { TileRef, Transcription } from "@atf/extract-contract/v2";
import type { JobRow } from "../persistence/types.js";
import type { StageKey } from "../persistence/extract-queries.js";
import { parseTranscription, labelCoverage } from "../vision/response.js";
import {
  BudgetExhaustedError,
  PermanentStageError,
  isStageOutput,
  type BudgetLedger,
  type StageOutput,
  type StageRunner,
} from "./stage-runner.js";
import { planTiles, shouldTilePage } from "../pipeline/tiling.js";
import { mergeTileTranscriptions, type TileContribution } from "../pipeline/tile-merge.js";
import type { PreparedSource, PageImage } from "./page-renderer.js";
import { figureOrdinalOf, pass2Gate } from "./job-runner-pages.js";
import { FIGURE2_STAGE, TILED_STAGE, pricingOf, type VisionStageParsed } from "./job-runner-stages.js";
import type { RunnerEnv } from "./job-runner-env.js";
import type { Staging } from "./job-runner-staging.js";

export type Figures = ReturnType<typeof createFigures>;

export function createFigures(env: RunnerEnv, staging: Staging) {
  const { config, events, logger, stageHash, store, vision } = env;
  const { lease_guardStageTileAsset } = staging;

  /**
   * Run Pass 2 (S5) for each gated figure on a page (task 2.5, requirements
   * 8.3/8.4/8.6). For each figure it decides — via {@link pass2Gate} — whether
   * Pass 2 applies, and when it does runs a per-figure `figure2` stage that
   * calls the vision model once (twice on a low-coverage retry), parses the
   * response into a validated {@link Transcription}, and persists it on the
   * checkpoint. The transcription is written back onto the in-memory figure so
   * the page record emits it; on a resume the checkpoint is reused verbatim
   * with no model call.
   *
   * Gating and coverage:
   *  - a kind outside `FIGURE_PASS2_KINDS`, a figure below the minimum area, or
   *    a figure with no usable bbox is skipped (no stage, no model call);
   *  - after Pass 2, label coverage is measured against the figure's `labels`;
   *    below `LABEL_COVERAGE_MIN` a warning is pushed and Pass 2 is retried
   *    exactly once, then whatever coverage results is accepted (still warned).
   *
   * A budget exhaustion propagates as {@link BudgetExhaustedError} so the caller
   * pauses the job; a transcription failure never fails the page (the parser
   * degrades to a markdown transcription, and a permanent stage failure just
   * leaves the figure without a transcription and a warning on the job).
   */
  async function runFigurePass2(args: {
    job: JobRow;
    page: number;
    prepared: PreparedSource;
    stageRunner: StageRunner;
    budget: BudgetLedger;
    visionParsed: VisionStageParsed;
  }): Promise<void> {
    const { job, page, prepared, stageRunner, budget, visionParsed } = args;
    const kinds = new Set<string>(config.figurePass2Kinds);
    const pageWarnings: string[] = [];

    // Hold at most one figure-DPI page render, cut per figure and discarded
    // when the page finishes so memory does not accumulate.
    let figurePage: PageImage | null = null;

    for (const figure of visionParsed.figures) {
      const gate = pass2Gate(figure, kinds, config.figurePass2MinArea);
      if (!gate.run) continue;

      const bbox = gate.bbox;
      const figureKey: StageKey = {
        job_id: job.id,
        page,
        figure_id: figure.id,
        stage: FIGURE2_STAGE,
      };
      // The input hash pins the crop's inputs: source, page, figure, kind, DPI,
      // model and the snapped bbox. A resume with the same stand reuses the
      // checkpoint; a changed bbox (a re-run S4) recomputes.
      // The run's pipeline/prompt stand and the coverage threshold (it decides
      // the retry) are part of the input too.
      const inputHash = stageHash([
        "figure2",
        job.source_sha256,
        page,
        figure.id,
        figure.kind ?? "other",
        config.figureDpi,
        config.visionModel,
        config.labelCoverageMin,
        bbox.join(","),
      ]);

      type Figure2Parsed = { transcription: Transcription; coverage: number; warnings: string[] };

      // ── dedup: a duplicate page copies the source page's
      //    finished Pass-2 result for the same figure — no model call, no
      //    budget. Figures are re-id'd in order, so ordinal n maps to n.
      const sourceCopy =
        visionParsed.dedupOf !== undefined
          ? await dedupSourceResult<Figure2Parsed>("figure", {
              job_id: job.id,
              page: visionParsed.dedupOf,
              figure_id: buildFigureId(visionParsed.dedupOf, figureOrdinalOf(figure.id)),
              stage: FIGURE2_STAGE,
            })
          : null;

      const result = await stageRunner.runStage<Figure2Parsed | undefined, string>({
        unit: "figure",
        key: figureKey,
        inputHash,
        ...(sourceCopy !== null
          ? {}
          : { budget: { ledger: budget, estimatedTokens: config.visionTokenEstimate, ...pricingOf(config.visionPricing) } }),
        fn: async () => {
          if (sourceCopy !== null) return { raw: sourceCopy.raw, parsed: sourceCopy.parsed, tokensUsed: 0 };
          // Render the figure-DPI crop once per figure (reusing the figure-DPI
          // page render across figures on the page).
          if (figurePage === null) {
            const rendered = await prepared.render(page);
            // renderFigureCrop re-renders at figureDpi internally when it beats
            // the model resolution; pass the model page as the fallback source.
            figurePage = rendered.image;
          }
          const crop = await prepared
            .renderFigureCrop(page, bbox as unknown as BoundingBox, figurePage)
            .catch(() => null);
          if (crop === null) {
            throw new PermanentStageError(
              `figure crop failed on page ${page} figure ${figure.id}`,
              `Die Abbildung konnte für Pass 2 nicht ausgeschnitten werden.`,
            );
          }

          const kind = figure.kind ?? "other";
          const regionText = figure.regionText ?? "";
          const labels = figure.labels ?? [];

          // First Pass-2 call.
          let response = await vision.analyzeFigure({
            page,
            figureId: figure.id,
            kind,
            regionText,
            ...(figure.caption !== undefined ? { caption: figure.caption } : {}),
            image: { buffer: crop.buffer, mimeType: crop.mimeType },
          });
          let tokensUsed = response.usage.totalTokens;
          let parsed = parseTranscription(kind, response.raw);
          if (parsed === null) {
            // Defensive: the gate guarantees a parser exists for this kind.
            throw new PermanentStageError(
              `no Pass-2 parser for kind ${kind}`,
              `Für den Abbildungstyp ${kind} gibt es keine Pass-2-Transkription.`,
            );
          }
          const warnings = [...parsed.warnings];
          let coverage = labelCoverage(labels, parsed.transcription);

          // Label-coverage check with a single retry.
          const threshold = config.labelCoverageMin / 100;
          if (labels.length > 0 && coverage < threshold) {
            warnings.push(
              `Pass 2 für Abbildung ${figure.id}: Label-Coverage ${(coverage * 100).toFixed(0)} % unter ${config.labelCoverageMin} %; wird einmal wiederholt.`,
            );
            const retry = await vision.analyzeFigure({
              page,
              figureId: figure.id,
              kind,
              regionText,
              ...(figure.caption !== undefined ? { caption: figure.caption } : {}),
              image: { buffer: crop.buffer, mimeType: crop.mimeType },
            });
            tokensUsed += retry.usage.totalTokens;
            const retryParsed = parseTranscription(kind, retry.raw);
            if (retryParsed !== null) {
              const retryCoverage = labelCoverage(labels, retryParsed.transcription);
              // Keep whichever attempt covered more of the labels.
              if (retryCoverage >= coverage) {
                response = retry;
                parsed = retryParsed;
                coverage = retryCoverage;
                warnings.push(...retryParsed.warnings);
              }
            }
            if (coverage < threshold) {
              warnings.push(
                `Pass 2 für Abbildung ${figure.id}: Label-Coverage weiterhin ${(coverage * 100).toFixed(0)} % nach Wiederholung.`,
              );
            }
          }

          return {
            raw: response.raw,
            parsed: { transcription: parsed.transcription, coverage, warnings },
            tokensUsed,
          };
        },
      });

      if (result.parsed !== undefined) {
        figure.transcription = result.parsed.transcription;
        for (const warning of result.parsed.warnings) {
          if (!pageWarnings.includes(warning)) pageWarnings.push(warning);
        }
      }
      // A permanent figure failure (crop/parser) is recorded on the job by the
      // stage runner; the figure simply keeps no transcription. Do not fail the
      // page over one figure.
    }

    if (pageWarnings.length > 0) {
      visionParsed.warnings = [...visionParsed.warnings, ...pageWarnings];
    }
  }

  /**
   * Run the large-format tiling stage (S6) for a page. A page classified as
   * `drawing`, or whose long edge exceeds A3, is split into an N×M grid of
   * overlapping tiles; each tile gets its own checkpointed `tiled` stage that
   * renders the tile crop, transcribes it with the technical-drawing prompt,
   * and is stored as a `tile` asset. The per-tile transcriptions are merged
   * (overlap deduplicated) and written onto `visionParsed.tiled` so
   * `buildPageRecord` emits a page-spanning `technical_drawing` figure block
   * with `tiles[]`.
   *
   * Mirrors {@link runFigurePass2}: one checkpoint per tile keyed on
   * `(job, page, tile_id, tiled)` with an input hash that pins source, page,
   * tile bbox, DPI, model and prompt kind, so a resume replays each tile with
   * no model call and the merge re-runs deterministically. A budget exhaustion
   * propagates as {@link BudgetExhaustedError}; a per-tile transcription failure
   * never fails the page (the tile simply contributes no transcription).
   *
   * Returns the `tile` asset ids staged, in grid order (empty for a normal,
   * single-tile page — the stage is then a no-op).
   */
  async function runTilePass(args: {
    job: JobRow;
    page: number;
    prepared: PreparedSource;
    stageRunner: StageRunner;
    budget: BudgetLedger;
    visionParsed: VisionStageParsed;
  }): Promise<string[]> {
    const { job, page, prepared, stageRunner, budget, visionParsed } = args;

    const size = { widthPt: visionParsed.size.wPt, heightPt: visionParsed.size.hPt };
    if (!shouldTilePage(visionParsed.pageClass, size)) return [];

    const grid = planTiles(size, {
      tileTargetPixels: config.tileTargetPixels ?? 2000,
      overlapFraction: config.tileOverlapFraction ?? 0.1,
      maxTiles: config.tileMaxPerPage ?? 16,
      maxPixels: config.renderMaxPixels ?? 40_000_000,
    });
    // A page that fits in a single tile is not actually tiled — leave it to the
    // ordinary figure path so we do not emit a redundant whole-page "tile".
    if (grid.singleTile) return [];

    logger.debug(
      { jobId: job.id, page, cols: grid.cols, rows: grid.rows, dpi: grid.dpi },
      "Tiling large-format page into an overlapping grid (S6)",
    );

    // Hold at most one model-resolution page render, reused as the crop source
    // for every tile and discarded when the page finishes.
    let tilePage: PageImage | null = null;
    const contributions: TileContribution[] = [];
    const tileRefs: TileRef[] = [];
    const assetIds: string[] = [];
    const pageWarnings: string[] = [];

    for (const tile of grid.tiles) {
      const localId = tileLocalId(`p${page}-${tile.tileId}`);
      const assetId = buildAssetId(job.reference, localId);
      const tileKey: StageKey = {
        job_id: job.id,
        page,
        tile_id: tile.tileId,
        stage: TILED_STAGE,
      };
      // Pin the tile's inputs: source, page, tile bbox, grid DPI, model and the
      // drawing prompt kind. A resume with the same stand reuses the checkpoint;
      // a different page size (a re-render) recomputes.
      // The run's pipeline/prompt stand is folded in by stageHash (§9b.2).
      const inputHash = stageHash([
        "tiled",
        job.source_sha256,
        page,
        tile.tileId,
        grid.dpi,
        config.visionModel,
        "technical_drawing",
        tile.bbox.join(","),
      ]);

      type TileParsed = { transcription: Transcription; warnings: string[] };

      // ── dedup: a duplicate page has the identical grid;
      //    copy the source page's finished transcription of the same tile.
      const sourceCopy =
        visionParsed.dedupOf !== undefined
          ? await dedupSourceResult<TileParsed>("tile", {
              job_id: job.id,
              page: visionParsed.dedupOf,
              tile_id: tile.tileId,
              stage: TILED_STAGE,
            })
          : null;

      const result = await stageRunner.runStage<TileParsed | undefined, string>({
        unit: "tile",
        key: tileKey,
        inputHash,
        ...(sourceCopy !== null
          ? {}
          : { budget: { ledger: budget, estimatedTokens: config.visionTokenEstimate, ...pricingOf(config.visionPricing) } }),
        fn: async () => {
          if (sourceCopy !== null) return { raw: sourceCopy.raw, parsed: sourceCopy.parsed, tokensUsed: 0 };
          if (tilePage === null) {
            const rendered = await prepared.render(page);
            tilePage = rendered.image;
          }
          const crop = await prepared
            .renderFigureCrop(page, tile.bbox as unknown as BoundingBox, tilePage)
            .catch(() => null);
          if (crop === null) {
            throw new PermanentStageError(
              `tile crop failed on page ${page} tile ${tile.tileId}`,
              `Eine Kachel konnte für die Transkription nicht ausgeschnitten werden.`,
            );
          }
          // Transcribe the tile as a technical drawing; the region text is not
          // available per-tile (S4 runs per figure, not per tile), so the model
          // works from the crop alone, which is the plan-prompt case in §5 S6.
          const response = await vision.analyzeFigure({
            page,
            figureId: `${page}:${tile.tileId}`,
            kind: "technical_drawing",
            regionText: "",
            image: { buffer: crop.buffer, mimeType: crop.mimeType },
          });
          const parsed = parseTranscription("technical_drawing", response.raw);
          if (parsed === null) {
            throw new PermanentStageError(
              "no tile transcription parser",
              "Für die Kachel-Transkription gibt es keinen Parser.",
            );
          }
          return {
            raw: response.raw,
            parsed: { transcription: parsed.transcription, warnings: parsed.warnings },
            tokensUsed: response.usage.totalTokens,
          };
        },
      });

      // Every tile is an addressable `tile` asset regardless of whether its
      // transcription succeeded — the bytes reproduce on demand from the source
      // and the asset is what the research zoom serves from.
      await lease_guardStageTileAsset(job, page, assetId);
      assetIds.push(assetId);
      tileRefs.push({ tileId: `p${page}-${tile.tileId}`, assetId, bbox: tile.bbox });
      events.publish({ type: "asset", jobId: job.id, page, assetId, kind: "tile" });

      if (result.parsed !== undefined) {
        contributions.push({ tileId: tile.tileId, transcription: result.parsed.transcription });
        for (const warning of result.parsed.warnings) {
          if (!pageWarnings.includes(warning)) pageWarnings.push(warning);
        }
      } else {
        contributions.push({ tileId: tile.tileId, transcription: undefined });
      }
    }

    // Merge the per-tile transcriptions, deduplicating the overlap band, and
    // attach the result plus the tile refs to the page for `buildPageRecord`.
    const transcription = mergeTileTranscriptions(contributions);
    visionParsed.tiled = { transcription, tiles: tileRefs };
    if (pageWarnings.length > 0) {
      visionParsed.warnings = [...visionParsed.warnings, ...pageWarnings];
    }
    return assetIds;
  }


  /**
   * The finished result of a dedup source page's per-figure / per-tile stage
   * or `null` when it is not `done` yet (e.g. still in
   * flight in the same window) — the caller then runs the stage normally. The
   * raw response is carried along so a `reparse` of the copy still works.
   */
  async function dedupSourceResult<P>(
    unit: "figure" | "tile",
    key: StageKey,
  ): Promise<{ raw: string | null; parsed: P } | null> {
    const row = await store.getStage(unit, key);
    if (row === null || row.status !== "done" || !isStageOutput(row.output)) return null;
    const output = row.output as StageOutput<P | null, unknown>;
    if (output.parsed === null || output.parsed === undefined) return null;
    logger.debug(
      { jobId: key.job_id, sourcePage: key.page, stage: key.stage },
      "Duplicate page: reusing the source page's stage result (no model call)",
    );
    return { raw: typeof output.raw === "string" ? output.raw : null, parsed: output.parsed };
  }

  return { runFigurePass2, runTilePass };
}
