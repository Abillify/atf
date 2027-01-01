// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * pipeline/native/markdown.ts
 *
 * An authored Markdown file → v2 page records, without rendering and without a
 * model. The blocks come from the same mapping the vision path uses
 * (`markdown-blocks.ts`); here the source is the author's file, so the heading
 * levels are authoritative and the document pass builds the outline from them.
 *
 * Markdown has no pages. The contract does, and Search chunks, windows and
 * cites by page, so the blocks are packed into pages of about
 * {@link PAGE_TARGET_CHARS} characters. A page is always cut between two blocks:
 * a table, list or code block is never split, however long. The cut depends on
 * the content alone, so a resume sees the same pages.
 *
 * Images the file carries in itself become figure blocks with an asset; the job
 * runner has them described. Images behind an address stay links in the text.
 */

import { buildAssetId, figureLocalId, sha256Hex } from "@atf/extract-contract";
import { buildFigureId } from "@atf/extract-contract/v1";
import type { AssetRef, Block, PageRecord } from "@atf/extract-contract/v2";
import { conversionFailed } from "../../errors.js";
import { headingDisplayText, parseMarkdownBlocks } from "../markdown-blocks.js";
import { extractEmbeddedImages, type EmbeddedImage } from "./markdown-images.js";

/** Target size of one page, roughly two printed pages of prose. */
export const PAGE_TARGET_CHARS = 6_000;
/** What a figure counts towards a page: about the length of its description. */
const FIGURE_LENGTH = 400;

/** What a figure says until a model described it, and if none could. */
export const UNDESCRIBED_FIGURE = "Abbildung";

/** An embedded image with the place its figure block got. */
export interface MarkdownImage {
  page: number;
  figureId: string;
  assetId: string;
  localId: string;
  buffer: Uint8Array;
  mimeType: string;
  /** SHA-256 of the bytes. */
  checksum: string;
}

/** The native records of one Markdown file. */
export interface MarkdownRecords {
  records: PageRecord[];
  images: MarkdownImage[];
  warnings: string[];
  /** Frontmatter `title`, else the leading level-1 heading. */
  title?: string;
}

/** Build the page records of a Markdown file (UTF-8, optionally with a BOM). */
export function buildMarkdownRecords(reference: string, buffer: Uint8Array): MarkdownRecords {
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw conversionFailed("The Markdown file is not valid UTF-8 text");
  }
  const { frontmatter, body } = splitFrontmatter(source.replace(/\r\n?/g, "\n"));

  const embedded = extractEmbeddedImages(body);
  const byPlaceholder = new Map(embedded.images.map((image) => [image.placeholder, image]));
  const items = parseMarkdownBlocks(embedded.text, {
    page: 1,
    source: "native",
    figurePlaceholders: byPlaceholder.size > 0 ? new Set(byPlaceholder.keys()) : false,
  }).items;
  const blocks = items.map((item): Block => {
    if (item.kind === "block") return item.block;
    const alt = byPlaceholder.get(item.figureId)?.alt ?? "";
    return {
      id: item.figureId,
      page: 1,
      source: "native",
      type: "figure",
      figureId: item.figureId,
      kind: "other",
      description: alt !== "" ? alt : UNDESCRIBED_FIGURE,
      ...(alt !== "" ? { caption: alt } : {}),
    };
  });
  const first = blocks[0];
  const title =
    frontmatterTitle(frontmatter) ??
    (first?.type === "heading" && first.level === 1 ? headingDisplayText(first) : undefined);
  // Kept as it was written: its keys are often what a reader searches for.
  if (frontmatter !== "") {
    blocks.unshift({ id: "p1-b0", page: 1, source: "native", type: "code", text: frontmatter });
  }

  const warnings = blocks.length === 0 ? ["The Markdown file has no content"] : [];
  if (embedded.skipped > 0) {
    warnings.push(`${embedded.skipped} embedded image(s) could not be read and were left out`);
  }
  const images: MarkdownImage[] = [];
  const records = paginate(blocks).map((pageBlocks, index): PageRecord => {
    const page = index + 1;
    const placed = pageBlocks.map((block, i) => placeOn(page, i + 1, block));
    const assets = placeFigures(reference, page, placed, byPlaceholder, images);
    return {
      type: "page",
      page,
      size: { wPt: 595, hPt: 842 },
      class: "text",
      blocks: placed,
      assets,
      warnings: page === 1 ? warnings : [],
    };
  });
  return { records, images, warnings, ...(title !== undefined ? { title } : {}) };
}

/**
 * Give the page's figures their final ids and assets, in reading order. Adds
 * the images to `images` and returns the page's asset references.
 */
function placeFigures(
  reference: string,
  page: number,
  blocks: Block[],
  byPlaceholder: ReadonlyMap<string, EmbeddedImage>,
  images: MarkdownImage[],
): AssetRef[] {
  const assets: AssetRef[] = [];
  for (const block of blocks) {
    if (block.type !== "figure") continue;
    const image = byPlaceholder.get(block.figureId);
    if (image === undefined) continue;
    const figureId = buildFigureId(page, assets.length + 1);
    const localId = figureLocalId(figureId);
    const assetId = buildAssetId(reference, localId);
    const checksum = sha256Hex(image.buffer);
    block.figureId = figureId;
    block.assetId = assetId;
    assets.push({ assetId, kind: "figure", localId, page, mimeType: image.mimeType, checksum });
    images.push({ page, figureId, assetId, localId, buffer: image.buffer, mimeType: image.mimeType, checksum });
  }
  return assets;
}

/** Give a block its page and its id there. */
function placeOn(page: number, ordinal: number, block: Block): Block {
  const placed: Block = { ...block, page, id: `p${page}-b${ordinal}` };
  if (placed.type === "table") {
    // A file's table is complete in itself; a `data-continues` copied in from
    // elsewhere must not merge it with the next one.
    delete placed.continues;
    delete placed.continuationOf;
    placed.tableId = `p${page}-t${ordinal}`;
  }
  return placed;
}

/**
 * Cut the blocks into pages. When a page is full, the cut goes before the last
 * chapter heading (level 1–2) in its second half if there is one, so a chapter
 * stays together; otherwise before the block that did not fit. A heading is
 * never left alone at the foot of a page. Always returns at least one page.
 */
function paginate(blocks: readonly Block[]): Block[][] {
  const pages: Block[][] = [];
  let current: Block[] = [];
  let size = 0;
  for (const block of blocks) {
    const length = blockLength(block);
    if (current.length > 0 && size + length > PAGE_TARGET_CHARS) {
      const cut = cutIndex(current);
      pages.push(current.slice(0, cut));
      current = current.slice(cut);
      size = current.reduce((sum, b) => sum + blockLength(b), 0);
    }
    current.push(block);
    size += length;
  }
  if (current.length > 0 || pages.length === 0) pages.push(current);
  return pages;
}

function cutIndex(blocks: readonly Block[]): number {
  let before = 0;
  let chapter = -1;
  blocks.forEach((block, i) => {
    if (i > 0 && block.type === "heading" && block.level <= 2 && before >= PAGE_TARGET_CHARS / 2) chapter = i;
    before += blockLength(block);
  });
  if (chapter > 0) return chapter;
  let end = blocks.length;
  while (end > 0 && blocks[end - 1]?.type === "heading") end--;
  return end > 0 ? end : blocks.length;
}

function blockLength(block: Block): number {
  switch (block.type) {
    case "list":
      return block.items.reduce((sum, item) => sum + item.length + 1, 0);
    case "table":
      return [...block.headerRows, ...block.rows]
        .flat()
        .reduce((sum, cell) => sum + (typeof cell === "string" ? cell : cell.text).length + 1, 0);
    case "figure":
      return FIGURE_LENGTH;
    default:
      return block.text.length;
  }
}

/**
 * YAML frontmatter: a `---` on the very first line, closed by `---` or `...`,
 * with only key, list, indented or comment lines between. Anything else that
 * starts with `---` is a thematic break and stays in the body.
 */
function splitFrontmatter(text: string): { frontmatter: string; body: string } {
  const none = { frontmatter: "", body: text };
  const lines = text.split("\n");
  if (lines[0]?.trimEnd() !== "---") return none;
  const end = lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
  if (end < 0) return none;
  const inner = lines.slice(1, end);
  const isYaml = inner.every((line) => line.trim() === "" || /^(?:[\w.-]+\s*:(?:\s|$)|\s+\S|-\s|#)/.test(line));
  if (!isYaml || !inner.some((line) => /^[\w.-]+\s*:/.test(line))) return none;
  return { frontmatter: inner.join("\n").trim(), body: lines.slice(end + 1).join("\n") };
}

/** A plain one-line `title:` value; block scalars are not interpreted. */
function frontmatterTitle(frontmatter: string): string | undefined {
  const raw = /^title\s*:[ \t]*(.*)$/im.exec(frontmatter)?.[1]?.trim() ?? "";
  const quoted = /^(["'])(.*)\1$/.exec(raw);
  const value = (quoted?.[2] ?? raw).trim();
  return value === "" || /^[|>][+-]?$/.test(value) ? undefined : value;
}
