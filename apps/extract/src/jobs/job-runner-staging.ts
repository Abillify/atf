// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * jobs/job-runner-staging.ts
 *
 * Outbox staging: asset and emit-outbox rows, fenced on the lease.
 *
 * Moved out of `job-runner.ts` unchanged: the functions close over the runner's
 * environment ({@link RunnerEnv}) exactly as they closed over `createJobRunner`.
 */

import { buildAssetId, figureLocalId, sha256Hex } from "@atf/extract-contract";
import type { BoundingBox } from "@atf/extract-contract/v1";
import type { PageRecord } from "@atf/extract-contract/v2";
import type { JobRow } from "../persistence/types.js";
import type { FigureCrop } from "../pipeline/raster.js";
import { isStageOutput, type StageOutput } from "./stage-runner.js";
import type { PreparedSource, PageImage } from "./page-renderer.js";
import type { AssetLoader } from "./emitter.js";
import { isCroppable } from "./job-runner-pages.js";
import { VISION1_STAGE, type VisionStageParsed } from "./job-runner-stages.js";
import type { RunnerEnv } from "./job-runner-env.js";

export type Staging = ReturnType<typeof createStaging>;

export function createStaging(env: RunnerEnv) {
  const { events, scope, store } = env;

  /** Cut and stage each croppable figure; return the asset ids in figure order. */
  async function stageCrops(args: {
    job: JobRow;
    page: number;
    prepared: PreparedSource;
    pageImage: PageImage | null;
    figures: VisionStageParsed["figures"];
  }): Promise<string[]> {
    const { job, page, prepared, pageImage, figures } = args;
    const ids: string[] = [];
    for (const figure of figures) {
      const assetId = buildAssetId(job.reference, figureLocalId(figure.id));
      let crop: FigureCrop | null = null;
      if (pageImage !== null) {
        // Prefer the S4-snapped bbox so the crop reflects the refined
        // region; fall back to the raw Pass-1 bbox, then the full page.
        const snapped = isCroppable(figure.snappedBbox) ? figure.snappedBbox : undefined;
        const bbox = snapped ?? (isCroppable(figure.bbox) ? figure.bbox : ([0, 0, 1, 1] as BoundingBox));
        crop = await prepared.renderFigureCrop(page, bbox, pageImage).catch(() => null);
      }
      await lease_guardStageAsset(
        job,
        page,
        assetId,
        "figure",
        crop !== null ? sha256Hex(crop.buffer) : undefined,
      );
      ids.push(assetId);
      events.publish({ type: "asset", jobId: job.id, page, assetId, kind: "figure" });
    }
    return ids;
  }

  /**
   * Stage an asset-outbox row (idempotent), fenced on the lease in SQL: a
   * zombie worker cannot stage assets into a job it no longer owns. The owning
   * page is recorded so the emitter resolves the asset without a payload scan.
   */
  async function lease_guardStageAsset(
    job: JobRow,
    page: number,
    assetId: string,
    kind: "figure" | "page",
    checksum?: string,
  ): Promise<void> {
    await store.stageAsset(
      {
        job_id: job.id,
        asset_id: assetId,
        page,
        ...(checksum !== undefined ? { checksum } : {}),
        variant: kind === "page" ? "page" : null,
        mime_type: "image/png",
      },
      scope().fence,
    );
  }

  /**
   * Stage a `tile` asset-outbox row (idempotent), fenced on the lease. A tile
   * carries no checksum here — its bytes reproduce deterministically from the
   * content-addressed source on demand (the {@link AssetLoader} re-renders the
   * tile bbox), exactly like a figure crop, so nothing is stored eagerly.
   */
  async function lease_guardStageTileAsset(
    job: JobRow,
    page: number,
    assetId: string,
  ): Promise<void> {
    await store.stageAsset(
      {
        job_id: job.id,
        asset_id: assetId,
        page,
        variant: null,
        mime_type: "image/png",
      },
      scope().fence,
    );
  }

  /**
   * Stage the page's emit-outbox row (fenced; one page per row, the emitter
   * batches). The payload records the pipeline/prompt stand the page's Pass-1
   * result came from: under `resume_policy=continue` a
   * document mixes stands, and this is where each page's stand is auditable.
   * The staged record is the page's BASE record; the document pass enriches it.
   */
  async function stageEmitRow(job: JobRow, page: number, record: PageRecord): Promise<void> {
    const current = scope();
    const visionRow = await store.getStage("page", { job_id: job.id, page, stage: VISION1_STAGE });
    const recorded = isStageOutput(visionRow?.output) ? (visionRow.output as StageOutput).stand : undefined;
    const stand = recorded ?? current.stand;
    const payload = { type: "page", page, record, stand };
    await store.stageEmitBatch(
      {
        job_id: job.id,
        seq: page,
        digest: sha256Hex(JSON.stringify(payload)),
        page_from: page,
        page_to: page,
        payload,
      },
      current.fence,
    );
  }

  return { stageCrops, lease_guardStageAsset, lease_guardStageTileAsset, stageEmitRow };
}
