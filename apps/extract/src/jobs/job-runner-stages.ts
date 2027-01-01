// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * jobs/job-runner-stages.ts
 *
 * Stage names, the per-run scope and the small pure helpers of the job runner.
 * Split out of `job-runner.ts` so the runner's parts can share them without
 * importing each other; `job-runner.ts` re-exports the public names.
 */

import type { BoundingBox } from "@atf/extract-contract/v1";
import type { Block, BBox, TileRef, Transcription } from "@atf/extract-contract/v2";
import type { Fence } from "../persistence/types.js";
import type { ModelPricing } from "./stage-runner.js";
import type { PipelineSnapshot } from "./snapshot.js";
import type { PageClass } from "./page-classifier.js";
import type { PrevPageContext } from "../vision/prompts.js";
import type { FigureKind } from "@atf/extract-contract/v2";


/** Spread helper: attach a model's prices to a stage budget when configured. */
export function pricingOf(pricing: ModelPricing | undefined): { pricing?: ModelPricing } {
  return pricing !== undefined ? { pricing } : {};
}

export const RENDER_STAGE = "render";
/** S2 layout analysis, checkpointed per page before the vision stage. */
export const ANALYZED_STAGE = "analyzed";
export const VISION1_STAGE = "vision1";
export const CROPS_STAGE = "crops";
/** The per-figure Pass-2 stage; keyed per figure. */
export const FIGURE2_STAGE = "figure2";

/** The description of an image embedded in a native source; keyed per figure. */
export const IMAGE_STAGE = "image";

/** The per-tile transcription stage; keyed per tile. */
export const TILED_STAGE = "tiled";
/**
 * The strictly-ordered streaming document pass.
 * Runs AFTER the concurrent per-page stages, walking pages 1..N in order and
 * carrying the running state persisted in `docpass_state`.
 */
export const DOCPASS_STAGE = "docpass";
export const EMITTED_STAGE = "emitted";

/**
 * The stage whose `done` checkpoint marks a page fully processed by the
 * concurrent scheduler. The document pass (S7) runs after every page reaches
 * this cursor, so it is deliberately the pre-docpass cursor: the concurrent
 * window drives pages to `emitted` (base record staged), then the ordered
 * document pass enriches each in page order.
 */
export const CURSOR_STAGE = EMITTED_STAGE;
/**
 * Pages past the free page slots whose model-resolution render is warmed in the
 * same window (`PreparedSource.prefetch`). Bounds the pre-rendered PNGs held in
 * memory to about this many beyond the pages in flight.
 */
export const RENDER_LOOKAHEAD_PAGES = 8;

/**
 * Per-run context carried through async continuations (the concurrent page
 * window included), so the lease fence and the run's stand reach every write
 * and every input hash without threading them through each helper.
 */
export interface RunScope {
  fence: Fence;
  signal: AbortSignal;
  stand: PipelineSnapshot;
  standKey: string;
}

/** Config keys the runner keeps on the job row. */
export const REPARSE_FLAG = "reparse";
export const REPARSE_APPLIED_FLAG = "reparseApplied";
export const RESTART_APPLIED_MARKER = "restartApplied";

/** Model-calling stages, reused regardless of hash while a reparse is applied. */
export function isModelStage(stage: string): boolean {
  return (
    stage === VISION1_STAGE ||
    stage === FIGURE2_STAGE ||
    stage === IMAGE_STAGE ||
    stage === TILED_STAGE ||
    stage.startsWith("summary:")
  );
}

/** Default sleep: a timer that resolves early (without throwing) on abort. */
export function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted || ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * The Prometheus stage label of a checkpoint stage. Summary stages carry the
 * section id in their stage string (`summary:section:<id>`); they collapse onto
 * one bounded `summary` label.
 */
export function stageMetricLabel(stage: string): string {
  return stage.startsWith("summary:") ? "summary" : stage;
}

/**
 * Version of the per-page pipeline behaviour this runner implements (S2
 * analyzer wiring, typed Markdown blocks, previous-page context, real page
 * sizes, fast-path fallback, dedup reuse of Pass 2/tiles). Folded into the
 * pipeline snapshot (`index.ts`), so a deployment that changes it trips a
 * pinned job's `resume_policy` instead of silently mixing two behaviours.
 */
export const PIPELINE_REVISION = "2.2.0";

/** The persisted parsed shape of the vision stage, enough to rebuild a page. */
export interface VisionStageParsed {
  summary: string | undefined;
  markdown: string;
  figures: Array<{
    id: string;
    description: string;
    /**
     * The model-supplied figure kind. Optional so a checkpoint
     * written before this field existed still loads; `buildPageRecord` falls
     * back to `"other"`.
     */
    kind?: FigureKind | undefined;
    caption?: string | undefined;
    bbox: BoundingBox | undefined;
    /**
     * The deterministically snapped figure bbox (task 2.4, S4): the Pass-1
     * bbox expanded 3 %, trimmed to the ink and aligned to the adjacent text
     * blocks. Used for the crop and the emitted block so both reflect the
     * refined region. Optional so a checkpoint written before S4 existed still
     * loads; `buildPageRecord`/crops then fall back to the raw `bbox`.
     */
    snappedBbox?: BoundingBox | undefined;
    /**
     * The verbatim words of the text layer inside the snapped bbox (task 2.4,
     * ). Undefined for a scan or a container without
     * `-bbox-layout` geometry.
     */
    regionText?: string | undefined;
    /** `regionText` deduplicated and normalised. */
    labels?: string[] | undefined;
    /**
     * The structured Pass-2 transcription (task 2.5, S5). Filled by the
     * per-figure `figure2` stage for a gated kind; absent for a figure that got
     * no Pass 2 (kind not in `FIGURE_PASS2_KINDS`, below the minimum area, or
     * the budget ran out). Persisted on the figure so `buildPageRecord` emits it
     * on the v2 figure block and a resume replays it with no model call.
     */
    transcription?: Transcription | undefined;
  }>;
  /**
   * Tables the model flagged as crossing a page boundary. Carried on the
   * checkpoint so the document pass can merge them. Optional so a checkpoint
   * written before this field existed still loads.
   */
  tables?: Array<{ index: number; continues: boolean; continuationOf: boolean }>;
  /**
   * The deterministically located table regions (S2 geometry, no model):
   * keyed by the table's 1-based ordinal in the page's reading order (the
   * order {@link ../pipeline/markdown-blocks.ts} stamps its `p<page>-t<n>`
   * ids), valued by {@link ../pipeline/table-bbox.locateTableBBox}. Persisted
   * on the checkpoint so `buildPageRecord` can stamp the block bbox on a
   * resume or reparse without re-running the analysis. Optional so a
   * checkpoint written before table location existed still loads; its tables
   * then carry no bbox, exactly as before.
   */
  tableBboxes?: Record<string, BBox>;
  warnings: string[];
  /** The model read the page twice and found nothing: a blank sheet, no loss. */
  blank?: boolean;
  usedOcr: boolean;
  usage: { requests: number; promptTokens: number; completionTokens: number; totalTokens: number };
  truncated: boolean;
  size: { wPt: number; hPt: number };
  imageWidth: number;
  imageHeight: number;
  /**
   * The deterministic page class. Persisted on the vision checkpoint
   * so a checkpoint reuse (resume or a render-hash duplicate) keeps the same
   * classification without re-running the classifier.
   */
  pageClass?: PageClass;
  /**
   * The page's render hash. Persisted so a later
   * identical page can reuse this page's vision result instead of calling the
   * model again. `null` when the image could not be hashed.
   */
  renderHash?: string | null;
  /**
   * True when this page took the deterministic text fast-path (task 2.9,
   * ): its blocks were built from the S2 geometry with NO vision
   * call, so `usage` is all-zero. Persisted so a resume replays the page from
   * its checkpoint with no model call, exactly like a vision page. Optional so
   * a checkpoint written before this field existed still loads.
   */
  fastPath?: boolean;
  /**
   * The deterministic blocks built from the S2 geometry on the fast path.
   * Present only when `fastPath` is true; `buildPageRecord` emits these
   * verbatim instead of deriving a paragraph from the (empty) vision markdown.
   */
  fastPathBlocks?: Block[];
  /**
   * The previous-page context actually handed to the Pass-1 prompt, and its
   * hash. `null` when the page ran without context (first page, page N−1 not
   * finished yet, fast path, or a dedup copy). Recorded on the checkpoint so
   * the input that shaped the model's answer is auditable; see
   * {@link prevPageContextFor} for why it is deliberately NOT part of the
   * vision1 input hash.
   */
  prevPageContext?: PrevPageContext | null;
  prevPageContextHash?: string | null;
  /**
   * The page this page's vision result was copied from by the render-hash
   * dedup. Set only on a duplicate; Pass 2 and tiling then
   * copy the source page's `figure2`/`tiled` results instead of calling the
   * model again.
   */
  dedupOf?: number;
  /**
   * The result of the large-format tiling stage. Present only for a page that was
   * split into overlapping tiles (`drawing` class or over-A3): it carries the
   * merged per-tile transcription and the `tile:` asset refs, which
   * `buildPageRecord` emits as a page-spanning `technical_drawing` figure block
   * with `tiles[]`. Absent for a normal (single-tile) page. Filled by
   * `runTilePass` after the figure Pass 2 stage; persisted only implicitly via the
   * per-tile `tiled` checkpoints, so a resume replays each tile with no model call
   * and re-merges deterministically.
   */
  tiled?: {
    /** The merged, overlap-deduplicated transcription of the whole plan. */
    transcription: Transcription;
    /** The rendered tiles as `tile` asset refs, in grid order. */
    tiles: TileRef[];
  };
}
