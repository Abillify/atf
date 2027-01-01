// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * jobs/job-runner-emit.ts
 *
 * Emit phase: asset loaders for the emitter and the send with recovery.
 *
 * Moved out of `job-runner.ts` unchanged: the functions close over the runner's
 * environment ({@link RunnerEnv}) exactly as they closed over `createJobRunner`.
 */

import { sha256Hex } from "@atf/extract-contract";
import { isValidBoundingBox, type BoundingBox } from "@atf/extract-contract/v1";
import type { BBox, PageRecord } from "@atf/extract-contract/v2";
import type { JobRow, AssetOutboxRow } from "../persistence/types.js";
import type { JobRunContext, JobRunOutcome } from "./worker.js";
import { DEFAULT_BACKOFF, backoffMs } from "./stage-runner.js";
import type { PreparedSource } from "./page-renderer.js";
import type { AssetLoader } from "./emitter.js";
import type { AssetBody } from "../revision-client.js";
import type { EmitOutcome } from "./emitter.js";
import type { RunnerEnv } from "./job-runner-env.js";
import type { Support } from "./job-runner-support.js";

export type Emit = ReturnType<typeof createEmit>;

export function createEmit(env: RunnerEnv, support:Support) {
  const { waitOrPause } = support;
  const { assertLive, clock, emitter, logger, scope, store } = env;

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
        kind: "native" | "figure";
        page?: number;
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
          kind: entry.kind,
          ...(entry.localId !== undefined ? { localId: entry.localId } : {}),
          ...(entry.page !== undefined ? { page: entry.page } : {}),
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

  return { createNativeAssetLoader, runEmit, emitWithRecovery };
}
