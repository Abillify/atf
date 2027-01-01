// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * summary/extractive.ts
 *
 * The model-free {@link SummaryGenerator} for natively read sources with an
 * authored structure (Markdown). A section's summary is the beginning of its
 * own text, cut at a sentence end; a section that only groups others lists their
 * titles. Search builds its `section` and `document` units from these summaries,
 * so such a source has them on a deployment without `SUMMARY_URL` too. With
 * `SUMMARY_URL` the job uses the model's summaries, as for every other format.
 *
 * No `chapter` summaries: they would carry the same section id as the section
 * summary and say nothing more.
 */

import type { OutlineNode } from "@atf/extract-contract/v2";
import type { ClosedOutlineNode } from "../jobs/docpass/outline.js";
import type { DocumentPass } from "../jobs/docpass/document-pass.js";
import type { SummaryGenerator } from "./generator.js";

/** Upper bound of one summary. */
export const EXTRACTIVE_SUMMARY_CHARS = 600;

export function createExtractiveSummaryGenerator(): SummaryGenerator {
  function summariseSection(section: ClosedOutlineNode | OutlineNode, pass: DocumentPass, lastPage: number): void {
    const id = section.sectionId;
    if (pass.hasSummary("section", id)) return;
    const pageEnd = section.pageEnd ?? lastPage;
    // The section's first accumulated text is its own heading.
    const input = pass.sectionInput(id, section.pageStart, pageEnd);
    const own = input.startsWith(section.title) ? input.slice(section.title.length) : input;
    const summary = leadingText(own) || childTitles(pass.outline(lastPage), id).join("; ").slice(0, EXTRACTIVE_SUMMARY_CHARS);
    pass.releaseSection(id);
    if (summary === "") return;
    pass.addSummary({ scope: "section", id, summary, pageStart: section.pageStart, pageEnd });
  }

  return {
    async onSectionsClosed(closed, pass) {
      for (const section of closed) summariseSection(section, pass, section.pageEnd ?? section.pageStart);
    },
    async finalize(pass, outline, lastPage) {
      for (const section of pass.openSectionsAtEnd(lastPage)) summariseSection(section, pass, lastPage);
      if (pass.hasSummary("document", "document")) return;
      const sections = new Map(pass.summaries().map((s) => [s.id, s.summary]));
      const first = outline.map((node) => sections.get(node.sectionId)).find((s) => s !== undefined);
      if (first === undefined) return;
      pass.addSummary({ scope: "document", id: "document", summary: first, pageStart: 1, pageEnd: lastPage });
    },
  };
}

/** The beginning of a text, ending at a sentence end or, failing that, a word. */
function leadingText(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= EXTRACTIVE_SUMMARY_CHARS) return flat;
  const head = flat.slice(0, EXTRACTIVE_SUMMARY_CHARS);
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  if (sentence >= EXTRACTIVE_SUMMARY_CHARS / 2) return head.slice(0, sentence + 1);
  const word = head.lastIndexOf(" ");
  return `${head.slice(0, word > 0 ? word : EXTRACTIVE_SUMMARY_CHARS - 1)}…`;
}

/** Titles of the sections directly below `id`, in document order. */
function childTitles(outline: readonly OutlineNode[], id: string): string[] {
  const start = outline.findIndex((node) => node.sectionId === id);
  const parent = outline[start];
  if (parent === undefined) return [];
  const titles: string[] = [];
  let childLevel = Number.POSITIVE_INFINITY;
  for (const node of outline.slice(start + 1)) {
    if (node.level <= parent.level) break;
    if (node.level <= childLevel) {
      childLevel = node.level;
      titles.push(node.numbering !== undefined ? `${node.numbering} ${node.title}` : node.title);
    }
  }
  return titles;
}
