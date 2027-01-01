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
 */

import type { Block, PageRecord } from "@atf/extract-contract/v2";
import { conversionFailed } from "../../errors.js";
import { headingDisplayText, markdownToBlocks } from "../markdown-blocks.js";

/** Target size of one page, roughly two printed pages of prose. */
export const PAGE_TARGET_CHARS = 6_000;

/** The native records of one Markdown file. */
export interface MarkdownRecords {
  records: PageRecord[];
  nativeAssets: [];
  warnings: string[];
  /** Frontmatter `title`, else the leading level-1 heading. */
  title?: string;
}

/** Build the page records of a Markdown file (UTF-8, optionally with a BOM). */
export function buildMarkdownRecords(buffer: Uint8Array): MarkdownRecords {
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw conversionFailed("The Markdown file is not valid UTF-8 text");
  }
  const { frontmatter, body } = splitFrontmatter(source.replace(/\r\n?/g, "\n"));

  const blocks = markdownToBlocks(body, { page: 1, source: "native", figurePlaceholders: false });
  const first = blocks[0];
  const title =
    frontmatterTitle(frontmatter) ??
    (first?.type === "heading" && first.level === 1 ? headingDisplayText(first) : undefined);
  // Kept as it was written: its keys are often what a reader searches for.
  if (frontmatter !== "") {
    blocks.unshift({ id: "p1-b0", page: 1, source: "native", type: "code", text: frontmatter });
  }

  const warnings = blocks.length === 0 ? ["The Markdown file has no content"] : [];
  const records = paginate(blocks).map((pageBlocks, index): PageRecord => {
    const page = index + 1;
    return {
      type: "page",
      page,
      size: { wPt: 595, hPt: 842 },
      class: "text",
      blocks: pageBlocks.map((block, i) => placeOn(page, i + 1, block)),
      assets: [],
      warnings: page === 1 ? warnings : [],
    };
  });
  return { records, nativeAssets: [], warnings, ...(title !== undefined ? { title } : {}) };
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
      return 0;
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
