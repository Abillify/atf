// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, it } from "vitest";
import { pageRecordSchema, type Block } from "@atf/extract-contract/v2";
import { buildMarkdownRecords, PAGE_TARGET_CHARS } from "../src/pipeline/native/markdown.js";
import { createDocumentPass } from "../src/jobs/docpass/document-pass.js";
import { createExtractiveSummaryGenerator, EXTRACTIVE_SUMMARY_CHARS } from "../src/summary/extractive.js";
import { createIsolatedRunner } from "../src/pipeline/isolate.js";
import { testLogger } from "./helpers.js";

const build = (text: string) => buildMarkdownRecords(new TextEncoder().encode(text));
const allBlocks = (text: string): Block[] => build(text).records.flatMap((r) => r.blocks);

/** Run the records through the document pass the way the job runner does. */
async function runPass(text: string) {
  const { records } = build(text);
  const pass = createDocumentPass(undefined, { authoredStructure: true });
  const summaries = createExtractiveSummaryGenerator();
  for (const [i, record] of records.entries()) {
    const applied = pass.applyPage(record, null, records[i + 1] ?? null);
    await summaries.onSectionsClosed(applied.closedSections, pass);
  }
  const outline = pass.outline(records.length);
  await summaries.finalize(pass, outline, records.length);
  return { records, pass, outline, summaries: pass.summaries() };
}

describe("buildMarkdownRecords", () => {
  it("maps headings, lists, tables and code to typed blocks, umlauts intact", () => {
    const { records, title, warnings } = build(
      "\uFEFF# Größenübersicht\r\n\r\nEinführung für Prüfer.\r\n\r\n## 2.1 Maße\r\n\r\n- Länge\r\n- Höhe\r\n\r\n" +
        "| Maß | Wert |\n|---|---|\n| Länge | 5 |\n\n```sh\n# kein Titel\necho ß\n```\n",
    );
    expect(title).toBe("Größenübersicht");
    expect(warnings).toEqual([]);
    expect(records).toHaveLength(1);
    expect(pageRecordSchema.safeParse(records[0]).success).toBe(true);
    expect(records[0]?.blocks.map((b) => b.type)).toEqual(["heading", "paragraph", "heading", "list", "table", "code"]);
    expect(records[0]?.blocks[2]).toMatchObject({ level: 2, numbering: "2.1", text: "Maße", source: "native" });
    expect(records[0]?.blocks[3]).toMatchObject({ items: ["Länge", "Höhe"] });
    expect(records[0]?.blocks[5]).toMatchObject({ text: "# kein Titel\necho ß" });
  });

  it("gives an empty file one empty page and says so", () => {
    for (const text of ["", "\uFEFF", " \n\n"]) {
      const { records, warnings, title } = build(text);
      expect(records).toHaveLength(1);
      expect(records[0]?.blocks).toEqual([]);
      expect(pageRecordSchema.safeParse(records[0]).success).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(title).toBeUndefined();
    }
  });

  it("keeps images as text, also when the alt text looks like a figure placeholder", () => {
    expect(allBlocks("Vorher\n\n![figure_1](bild.png)\n")[1]).toMatchObject({
      type: "paragraph",
      text: "![figure_1](bild.png)",
    });
  });

  it("does not let a copied continuation flag merge tables", () => {
    const table = '<table data-continues="true" data-continuation="true"><tr><th>A</th></tr><tr><td>1</td></tr></table>';
    const block = allBlocks(table)[0];
    expect(block).toMatchObject({ type: "table" });
    expect(block).not.toHaveProperty("continues");
    expect(block).not.toHaveProperty("continuationOf");
  });

  it("reads frontmatter and prefers its title", () => {
    const { title, records } = build('---\ntitle: "Über uns"\ntags:\n  - a\n---\n# Anders\n\nText\n');
    expect(title).toBe("Über uns");
    expect(records[0]?.blocks.map((b) => b.type)).toEqual(["code", "heading", "paragraph"]);
    expect(new Set(records[0]?.blocks.map((b) => b.id)).size).toBe(3);
  });

  it("does not take a leading thematic break for frontmatter", () => {
    expect(allBlocks("---\n\nErster Absatz ohne Schlüssel.\n\n---\n\nZweiter.\n").map((b) => b.type)).toEqual([
      "paragraph",
      "paragraph",
    ]);
  });

  it("refuses bytes that are not UTF-8", () => {
    expect(() => buildMarkdownRecords(Uint8Array.from([0x47, 0x72, 0xf6]))).toThrow(/UTF-8/);
  });

  it("cuts a very long file between blocks, loses nothing and is deterministic", () => {
    const paragraphs = Array.from({ length: 400 }, (_, i) =>
      i % 20 === 0 ? `## Kapitel ${i}` : `Absatz ${i} ${"Wörter ".repeat(40)}Ende${i}`,
    );
    const text = paragraphs.join("\n\n");
    const { records } = build(text);
    expect(records.length).toBeGreaterThan(10);
    expect(records.map((r) => r.page)).toEqual(records.map((_, i) => i + 1));
    for (const record of records) {
      expect(pageRecordSchema.safeParse(record).success).toBe(true);
      const size = record.blocks.reduce((n, b) => n + ("text" in b ? b.text.length : 0), 0);
      expect(size).toBeLessThanOrEqual(PAGE_TARGET_CHARS);
      expect(record.blocks.at(-1)?.type).not.toBe("heading");
      expect(record.blocks.every((b, i) => b.page === record.page && b.id === `p${record.page}-b${i + 1}`)).toBe(true);
    }
    const ends = records.flatMap((r) => r.blocks).flatMap((b) => (b.type === "paragraph" ? [b.text.split(" ")[1]] : []));
    expect(ends).toEqual(paragraphs.flatMap((_, i) => (i % 20 === 0 ? [] : [String(i)])));
    expect(build(text)).toEqual(build(text));
  });

  it("never splits one oversized table", () => {
    const rows = Array.from({ length: 2000 }, (_, i) => `| ${i} | Wert |`).join("\n");
    const { records } = build(`Davor\n\n| A | B |\n|---|---|\n${rows}\n\nDanach\n`);
    const tables = records.flatMap((r) => r.blocks).filter((b) => b.type === "table");
    expect(tables).toHaveLength(1);
    expect(tables[0]?.type === "table" && tables[0].rows.length).toBe(2000);
  });

  it("gives the same result in the isolated parser", async () => {
    const buffer = new TextEncoder().encode("# Größe\n\nText\n");
    const runner = createIsolatedRunner({ enabled: true, maxOldGenerationSizeMb: 128, logger: testLogger });
    const result = await runner.run({ kind: "markdown", buffer }, () => {
      throw new Error("must run isolated");
    });
    expect(result).toEqual(buildMarkdownRecords(buffer));
  });
});

describe("Markdown through the document pass", () => {
  it("takes the levels from the file, also where numbering or equal titles disagree", async () => {
    const { records, outline } = await runPass(
      "# A\n\n### 1 Tief\n\nx\n\n## Beispiel\n\neins\n\n# B\n\n### Beispiel\n\nzwei\n",
    );
    expect(outline.map((n) => [n.level, n.title])).toEqual([
      [1, "A"],
      [3, "Tief"],
      [2, "Beispiel"],
      [1, "B"],
      [3, "Beispiel"],
    ]);
    const paths = records.flatMap((r) => r.blocks).flatMap((b) => (b.type === "paragraph" ? [b.sectionPath] : []));
    expect(paths).toEqual([["A", "1 Tief"], ["A", "Beispiel"], ["B", "Beispiel"]]);
  });

  it("keeps sections with the same title apart, each with its own summary", async () => {
    const { summaries } = await runPass("# A\n\n## Beispiel\n\nerstes\n\n## Beispiel\n\nzweites\n");
    const sections = summaries.filter((s) => s.scope === "section");
    expect(new Set(sections.map((s) => s.id)).size).toBe(3);
    expect(sections.map((s) => s.summary).sort()).toEqual(["Beispiel; Beispiel", "erstes", "zweites"]);
    expect(summaries.filter((s) => s.scope === "document")).toHaveLength(1);
  });

  it("does not mark a paragraph as running over the page break", async () => {
    const text = Array.from({ length: 30 }, () => `klein ${"wort ".repeat(120)}ohne Punkt`).join("\n\n");
    const { records } = await runPass(text);
    expect(records.length).toBeGreaterThan(1);
    for (const block of records.flatMap((r) => r.blocks)) {
      expect(block).not.toHaveProperty("continues");
      expect(block).not.toHaveProperty("continuationOf");
    }
  });

  it("bounds a summary and ends it at a sentence", async () => {
    const { summaries } = await runPass(`# Lang\n\n${"Das ist ein ganzer Satz. ".repeat(200)}`);
    const summary = summaries.find((s) => s.scope === "section")?.summary ?? "";
    expect(summary.length).toBeLessThanOrEqual(EXTRACTIVE_SUMMARY_CHARS);
    expect(summary.endsWith("Satz.")).toBe(true);
  });

  it("adds no summary to an empty file or to one without headings", async () => {
    expect((await runPass("")).summaries).toEqual([]);
    expect((await runPass("Nur Text.\n")).summaries).toEqual([]);
  });
});
