// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** Preparing a Markdown source with embedded images: what stays and what the fingerprint sees. */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPageRenderer } from "../src/jobs/page-renderer.js";
import { testLogger } from "./helpers.js";

type Deps = Parameters<typeof createPageRenderer>[0];

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "atf-md-prepare-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const png = (width: number, height: number, background: string): Promise<Buffer> =>
  sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
const embed = (bytes: Buffer): string => `![](data:image/png;base64,${bytes.toString("base64")})`;

async function prepare(text: string) {
  const path = join(dir, "source");
  await writeFile(path, text);
  const renderer = createPageRenderer({
    config: { tempDir: dir } as Deps["config"],
    sourceStore: { locate: async () => path } as unknown as Deps["sourceStore"],
    logger: testLogger,
  });
  return renderer.prepare({ sourceSha256: "a".repeat(64), filename: "seite.md", reference: "wiki/seite" });
}

describe("Markdown source with embedded images", () => {
  it("drops icons and damaged images with their block and asset", async () => {
    const good = await png(64, 64, "red");
    const truncated = good.subarray(0, good.length - 30);
    const { native } = await prepare(
      ["Text", embed(await png(16, 16, "blue")), embed(truncated), embed(good)].join("\n\n"),
    );
    expect(native?.images).toHaveLength(1);
    const record = native?.records[0];
    expect(record?.blocks.map((b) => b.type)).toEqual(["paragraph", "figure"]);
    expect(record?.assets.map((a) => a.assetId)).toEqual([native?.images?.[0]?.assetId]);
    expect(native?.warnings.join()).toMatch(/1 embedded image\(s\) are damaged/);
  });

  it("gives a changed image a different text for duplicate detection", async () => {
    const textOf = async (color: string) =>
      (await prepare(`Gleicher Text\n\n${embed(await png(64, 64, color))}`)).readText?.(5);
    expect(await textOf("red")).toEqual(await textOf("red"));
    expect(await textOf("red")).not.toEqual(await textOf("blue"));
  });
});
