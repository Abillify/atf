// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, it } from "vitest";
import { pageRecordSchema, type Block } from "@atf/extract-contract/v2";
import { buildMarkdownRecords, PAGE_TARGET_CHARS } from "../src/pipeline/native/markdown.js";
import { createDocumentPass } from "../src/jobs/docpass/document-pass.js";
import { createExtractiveSummaryGenerator, EXTRACTIVE_SUMMARY_CHARS } from "../src/summary/extractive.js";
import { createIsolatedRunner } from "../src/pipeline/isolate.js";
import { extractEmbeddedImages } from "../src/pipeline/native/markdown-images.js";
import { testLogger } from "./helpers.js";

const build = (text: string) => buildMarkdownRecords("docs/a.md", new TextEncoder().encode(text));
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
    expect(() => buildMarkdownRecords("r", Uint8Array.from([0x47, 0x72, 0xf6]))).toThrow(/UTF-8/);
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
    const result = await runner.run({ kind: "markdown", reference: "r", buffer }, () => {
      throw new Error("must run isolated");
    });
    expect(result).toEqual(buildMarkdownRecords("r", buffer));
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

describe("embedded images", () => {
  const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const uri = (bytes: Buffer = PNG_BYTES): string => `data:image/png;base64,${bytes.toString("base64")}`;
  const shape = (text: string) => allBlocks(text).map((b) => (b.type === "figure" ? "figure" : "text" in b ? b.text : b.type));

  it("turns an image into a figure block with an asset, at its place in the text", () => {
    const { records, images } = build(`# T\n\nVorher\n\n![Maske](${uri()} "right =10x20")\n\nNachher\n`);
    const [page] = records;
    expect(pageRecordSchema.safeParse(page).success).toBe(true);
    expect(page?.blocks.map((b) => b.type)).toEqual(["heading", "paragraph", "figure", "paragraph"]);
    expect(page?.blocks[2]).toMatchObject({ figureId: "p1-f1", caption: "Maske", description: "Maske" });
    expect(images).toHaveLength(1);
    expect(images[0]).toMatchObject({ page: 1, figureId: "p1-f1", mimeType: "image/png" });
    expect(page?.assets).toMatchObject([{ kind: "figure", assetId: images[0]?.assetId, checksum: images[0]?.checksum }]);
    expect(Buffer.from(images[0]?.buffer ?? [])).toEqual(PNG_BYTES);
  });

  it("reads the reference form, and numbers figures per page", () => {
    const long = "Wort ".repeat(1500);
    const { records, images } = build(`![][image1]\n\n${long}\n\n![b][image1]\n\n[image1]: <${uri()}>\n`);
    expect(records.length).toBeGreaterThan(1);
    expect(images.map((i) => i.figureId)).toEqual(["p1-f1", `p${records.length}-f1`]);
    expect(new Set(images.map((i) => i.assetId)).size).toBe(2);
  });

  it("keeps tables, lists and headings whole and puts the figure behind them", () => {
    expect(shape(`| A | B |\n|---|---|\n| ![x](${uri()}) | 1 |\n| c | 2 |\n\nEnde`)).toEqual(["table", "figure", "Ende"]);
    expect(shape(`## Kapitel ![Logo](${uri()})\n\nText`)).toEqual(["Kapitel Logo", "figure", "Text"]);
    expect(shape(`- eins ![x](${uri()})`)).toEqual(["list", "figure"]);
  });

  it("never leaves encoded bytes in the text", () => {
    const svg = `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`;
    for (const text of [
      `Vor ![alt](${svg}) nach`,
      `Vor ![alt](data:image/png;base64,AAAA) nach`,
      `Vor ![alt](${uri()}`,
      `Vor ![alt][a]\n\n[a]: ${svg}`,
    ]) {
      const { records, images, warnings } = build(text);
      expect(images).toEqual([]);
      expect(warnings[0]).toMatch(/1 embedded image/);
      expect(JSON.stringify(records)).not.toContain("base64");
      expect(JSON.stringify(records)).toContain("Vor alt");
    }
  });

  it("leaves code, linked images and written placeholders alone", () => {
    const text = `\`\`\`\n![a](${uri()})\n\`\`\`\n\n![b](https://example.org/b.png) ![figure_embedded1](c.png)\n\n![d](${uri()})`;
    const blocks = allBlocks(text);
    expect(blocks.map((b) => b.type)).toEqual(["code", "paragraph", "figure"]);
    expect(blocks[1]).toMatchObject({ text: "![b](https://example.org/b.png) ![figure_embedded1](c.png)" });
  });

  it("handles large images and hostile input in linear time", () => {
    const big = uri(Buffer.concat([PNG_BYTES, Buffer.alloc(12 * 1024 * 1024, 7)]));
    const started = performance.now();
    expect(extractEmbeddedImages(`![a](${big}) und ![b](${big})`).images).toHaveLength(2);
    extractEmbeddedImages(`data: ${"![a](data:x,".repeat(20_000)}\n${"![".repeat(50_000)}`);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
