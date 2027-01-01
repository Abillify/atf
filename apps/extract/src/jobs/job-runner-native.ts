// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * jobs/job-runner-native.ts
 *
 * Native (non-rendered) sources: mail and structured formats, quoted history and attachment jobs.
 *
 * Moved out of `job-runner.ts` unchanged: the functions close over the runner's
 * environment ({@link RunnerEnv}) exactly as they closed over `createJobRunner`.
 */

import type { PageRecord } from "@atf/extract-contract/v2";
import { Readable } from "node:stream";
import { resolveFormat } from "../formats.js";
import { quotedParentOf, withQuotedHistory } from "../pipeline/native/index.js";
import { hasPageSelection } from "./page-window.js";
import { INHERITED_ATTRIBUTE_KEYS, attachmentReference, childJobId } from "./identity.js";
import type { JobRow } from "../persistence/types.js";
import type { JobRunContext, JobRunOutcome } from "./worker.js";
import type { BudgetLedger, StageRunner } from "./stage-runner.js";
import type { PreparedSource } from "./page-renderer.js";
import { EMITTED_STAGE } from "./job-runner-stages.js";
import type { RunnerEnv } from "./job-runner-env.js";
import type { Emit } from "./job-runner-emit.js";
import type { Staging } from "./job-runner-staging.js";
import type { Docpass } from "./job-runner-docpass.js";
import type { Images } from "./job-runner-images.js";
import { createExtractiveSummaryGenerator } from "../summary/extractive.js";
import type { SummaryGenerator } from "../summary/generator.js";

export type Native = ReturnType<typeof createNative>;

export function createNative(env: RunnerEnv, staging:Staging, emit:Emit, docpass: Docpass, images: Images) {
  const { createNativeAssetLoader, emitWithRecovery } = emit;
  const { stageEmitRow } = staging;
  const { assertLive, config, emitter, events, logger, scope, sourceStore, stageHash, store } = env;

  /**
   * Drive a natively-parsed source (BPMN, chart-free XLSX): no vision, no
   * rendering and, unless the source asks for it (`documentPass`, Markdown), no
   * document pass. The contract records were already
   * built during `prepare`. This stages one emit-outbox row per record and one
   * asset-outbox row per referenced asset (in page order, all fenced), then runs
   * the emitting phase directly. `native:` asset bytes (the original `.bpmn`
   * XML) are held in memory for this run and served verbatim by the loader.
   * Embedded images (Markdown) are described before their page is staged.
   */
  async function runNativeSource(args: {
    job: JobRow;
    native: NonNullable<PreparedSource["native"]>;
    stageRunner: StageRunner;
    lease: JobRunContext["lease"];
    cfg: Record<string, unknown>;
    budget: BudgetLedger;
    /** The configured text model's generator, or null without `SUMMARY_URL`. */
    summaryGenerator: SummaryGenerator | null;
  }): Promise<JobRunOutcome> {
    const { job, native, stageRunner, lease, cfg, budget, summaryGenerator } = args;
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

    const nativeBytes = new Map(
      [
        ...native.nativeAssets.map((a) => ({ ...a, kind: "native" as const })),
        ...(native.images ?? []).map((i) => ({ ...i, kind: "figure" as const })),
      ].map((a) => [a.assetId, a]),
    );

    const records = await withUnknownQuotedHistory(job, native);
    for (const built of records) {
      assertLive();
      const page = built.page;
      const emitted = await store.getStage("page", {
        job_id: job.id,
        page,
        stage: EMITTED_STAGE,
      });
      const emittedHash = stageHash(["native-emit", job.source_sha256, page]);
      if (emitted?.status === "done") continue; // staged on a previous run
      let record = built;
      try {
        record = await images.describeImages({
          job,
          record: built,
          images: (native.images ?? []).filter((image) => image.page === page),
          stageRunner,
          budget,
        });
      } catch (err) {
        const outcome = docpass.pauseOutcomeOf(err, job.id, page);
        if (outcome !== null) return outcome;
        throw err;
      }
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

    // A source with an authored heading structure gets its outline, section
    // paths, identifiers and section summaries from the same ordered pass as a
    // rendered document; it takes the staged records, so a resume is exact.
    if (native.documentPass === true) {
      const outcome = await docpass.runDocumentPass({
        job,
        firstPage: 1,
        pageCount,
        analyzer: null,
        stageRunner,
        budget,
        summaryGenerator: summaryGenerator ?? createExtractiveSummaryGenerator(),
        headingLevelHints: null,
        authoredStructure: true,
      });
      if (outcome.status !== "completed") return outcome;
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

  return { runNativeSource, spawnAttachmentJobs };
}
