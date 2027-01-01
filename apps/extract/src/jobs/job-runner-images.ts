// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * jobs/job-runner-images.ts
 *
 * Describes the images a native source carries in itself (Markdown). Each image
 * is one vision call with the page prompt: the model says what it shows and
 * transcribes the text in it, and both become searchable on the figure block.
 *
 * An edited document is a new job, mostly with the same images. Their
 * descriptions are taken over from an earlier job of the same document, so only
 * new images cost a call.
 */

import type { FigureBlock, FigureKind, PageRecord } from "@atf/extract-contract/v2";
import type { JobRow } from "../persistence/types.js";
import type { StageKey } from "../persistence/extract-queries.js";
import type { MarkdownImage } from "../pipeline/native/markdown.js";
import { imageForModel } from "../pipeline/raster.js";
import { parseVisionPage } from "../vision/response.js";
import type { RunnerEnv } from "./job-runner-env.js";
import { IMAGE_STAGE, pricingOf } from "./job-runner-stages.js";
import { PermanentStageError, isStageOutput, type BudgetLedger, type StageRunner } from "./stage-runner.js";

export type Images = ReturnType<typeof createImages>;

interface ImageDescription {
  kind: FigureKind;
  description: string;
  /** The text visible in the image, as Markdown. */
  text: string;
}

/** A page answer about a picture that is the whole page. */
function toDescription(raw: string, page: number): ImageDescription | null {
  const parsed = parseVisionPage(raw, page);
  const figures = parsed.figures.map((f) => f.description.trim()).filter((d) => d !== "");
  const text = parsed.markdown.replace(/!\[figure_[^\]]*\](?:\([^)]*\))?/g, "").trim();
  const description = (figures.length > 0 ? figures.join(" ") : (parsed.summary ?? "")).trim();
  if (description === "" && text === "") return null;
  return { kind: parsed.figures[0]?.kind ?? "other", description, text };
}

export function createImages(env: RunnerEnv) {
  const { assertLive, config, logger, stageHash, store, vision } = env;

  async function describeOne(
    job: JobRow,
    image: MarkdownImage,
    stageRunner: StageRunner,
    budget: BudgetLedger,
  ): Promise<ImageDescription | undefined> {
    const key: StageKey = { job_id: job.id, page: image.page, figure_id: image.figureId, stage: IMAGE_STAGE };
    // The bytes alone decide the answer, so the same image keeps its hash when
    // it moves inside the document or the document is edited.
    const inputHash = stageHash(["image", image.checksum, config.visionModel]);
    const own = await store.getStage("figure", key);
    const earlier =
      own?.status === "done" && own.input_hash === inputHash
        ? null
        : await store.findFigureStageOfReference(job.id, IMAGE_STAGE, inputHash);
    const copy = earlier !== null && isStageOutput(earlier.output) && earlier.output.parsed ? earlier.output : null;

    const result = await stageRunner.runStage<ImageDescription | undefined, string>({
      unit: "figure",
      key,
      inputHash,
      ...(copy !== null
        ? {}
        : { budget: { ledger: budget, estimatedTokens: config.visionTokenEstimate, ...pricingOf(config.visionPricing) } }),
      fn: async () => {
        if (copy !== null) {
          return { raw: copy.raw as string | null, parsed: copy.parsed as ImageDescription, tokensUsed: 0 };
        }
        const response = await vision.analyzePage({
          page: image.page,
          pageCount: 1,
          rawText: "",
          image: await imageForModel(image.buffer),
        });
        const parsed = toDescription(response.raw, image.page);
        if (parsed === null) {
          throw new PermanentStageError(
            `no description for image ${image.figureId}`,
            `Die Abbildung ${image.figureId} konnte nicht beschrieben werden; sie ist ohne Beschreibung gespeichert.`,
            response.raw,
          );
        }
        return { raw: response.raw, parsed, tokensUsed: response.usage.totalTokens };
      },
    });
    return result.parsed ?? undefined;
  }

  /**
   * Fill the figure blocks of one page record. Works on a copy, so a resume
   * starts from the same record. Errors that pause the job (budget, vision
   * outage) are thrown after every image in flight has settled.
   */
  async function describeImages(args: {
    job: JobRow;
    record: PageRecord;
    images: readonly MarkdownImage[];
    stageRunner: StageRunner;
    budget: BudgetLedger;
  }): Promise<PageRecord> {
    const { job, record, images, stageRunner, budget } = args;
    if (images.length === 0) return record;

    // The same picture twice on a page is one call.
    const unique = [...new Map(images.map((image) => [image.checksum, image])).values()];
    const described = new Map<string, ImageDescription>();
    const failures: unknown[] = [];
    let next = 0;
    const worker = async (): Promise<void> => {
      while (failures.length === 0) {
        const image = unique[next++];
        if (image === undefined) return;
        try {
          assertLive();
          const description = await describeOne(job, image, stageRunner, budget);
          if (description !== undefined) described.set(image.checksum, description);
        } catch (error) {
          failures.push(error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(Math.max(1, config.pageConcurrency), unique.length) }, worker));
    if (failures.length > 0) throw failures[0];
    logger.debug({ jobId: job.id, page: record.page, images: unique.length }, "Embedded images described");

    const checksums = new Map(images.map((image) => [image.figureId, image.checksum]));
    return {
      ...record,
      blocks: record.blocks.map((block) => {
        if (block.type !== "figure") return block;
        const found = described.get(checksums.get(block.figureId) ?? "");
        if (found === undefined) return block;
        const figure: FigureBlock = { ...block, kind: found.kind };
        if (found.description !== "") figure.description = found.description;
        if (found.text !== "") figure.transcription = { format: "markdown", text: found.text };
        return figure;
      }),
    };
  }

  return { describeImages };
}
