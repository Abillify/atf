// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Per-document title, tags, metadata and version, and the per-source duplicate
 * detection: how they are combined, sent and tracked in the Sync_State.
 */

import { describe, expect, it } from "vitest";
import { jobRequestSchema } from "@atf/extract-contract/v2";
import {
  buildIngestHeaders,
  effectiveAttributes,
  itemAttributesDigest,
  planAfterHash,
  planItem,
  reduce,
  sourceConfigSchema,
  toJobRequest,
  type ItemState,
} from "../../src/index.js";
import { outpostConfigSchema, type SourceConfig } from "../../src/config/schema.js";
import type { SourceItem } from "../../src/sources/types.js";
import type { HarnessItem } from "../fakes/fake-adapter.js";
import { makeHarness, type HarnessOptions } from "../fakes/run-harness.js";

const cfg = outpostConfigSchema.parse({ extractUrl: "https://extract.example.com", collection: "main" });
const source = (extra: Record<string, unknown> = {}): SourceConfig =>
  sourceConfigSchema.parse({ type: "local", id: "s1", path: "/src", ...extra });
const item = (extra: Partial<SourceItem> = {}): SourceItem => ({
  quellId: "a",
  name: "a.md",
  size: 3,
  modified: new Date("2026-01-01T00:00:00Z"),
  marker: "m",
  ...extra,
});

describe("effective attributes", () => {
  it("combines item and source: tags added, metadata overlaid, title replaces the name", () => {
    expect(
      effectiveAttributes(
        item({ title: "Über uns", tags: ["b", "c"], metadata: { team: "x", page: "1" }, version: "7" }),
        source({ tags: ["a", "b"], metadata: { team: "y", origin: "wiki" } }),
      ),
    ).toEqual({
      title: "Über uns",
      tags: ["a", "b", "c"],
      metadata: { team: "x", origin: "wiki", page: "1" },
      version: "7",
    });
  });

  it("falls back to the file name and omits a blank version", () => {
    expect(effectiveAttributes(item({ title: "  ", version: " " }), source())).toEqual({
      title: "a.md",
      tags: [],
      metadata: {},
    });
  });

  it("keeps a tag with a comma one tag on both upload paths", () => {
    const withComma = item({ tags: ["Planung, intern"] });
    expect(buildIngestHeaders(withComma, source(), cfg)["x-tags"]).toBe("Planung intern");
    expect(toJobRequest(withComma, source(), cfg, "a".repeat(64)).tags).toEqual(["Planung intern"]);
  });

  it("stays within the contract's limits", () => {
    const body = toJobRequest(
      item({
        title: "t".repeat(900),
        version: "9".repeat(900),
        tags: Array.from({ length: 300 }, (_, i) => `${i}-${"x".repeat(300)}`),
      }),
      source(),
      cfg,
      "a".repeat(64),
    );
    expect(jobRequestSchema.safeParse(body).success).toBe(true);
  });

  it("keeps the file name for the format when the title differs", () => {
    const body = toJobRequest(item({ title: "Über uns" }), source(), cfg, "a".repeat(64));
    expect(body).toMatchObject({ filename: "a.md", title: "Über uns" });
  });
});

describe("dedup per source", () => {
  it("defaults to auto, takes the configured mode, rejects others", () => {
    expect(buildIngestHeaders(item(), source(), cfg)["x-dedup"]).toBe("auto");
    for (const dedup of ["auto", "exact", "off"] as const) {
      expect(buildIngestHeaders(item(), source({ dedup }), cfg)["x-dedup"]).toBe(dedup);
      expect(toJobRequest(item(), source({ dedup }), cfg, "a".repeat(64)).dedup).toBe(dedup);
    }
    expect(() => source({ dedup: "never" })).toThrow();
  });
});

describe("attributes digest", () => {
  it("is undefined when the adapter supplies nothing", () => {
    expect(itemAttributesDigest(item())).toBeUndefined();
  });

  it("is undefined for a link alone, so existing adapters are not re-sent", () => {
    expect(itemAttributesDigest(item({ link: "https://files.example.com/a" }))).toBeUndefined();
  });

  it("ignores tag and key order, and reacts to every field", () => {
    const base = { title: "T", tags: ["a", "b"], metadata: { x: "1", y: "2" }, version: "1", link: "https://wiki.example.com/a" };
    const digest = itemAttributesDigest(item(base));
    expect(itemAttributesDigest(item({ ...base, tags: ["b", "a"], metadata: { y: "2", x: "1" } }))).toBe(digest);
    for (const change of [
      { title: "U" },
      { tags: ["a"] },
      { metadata: { x: "1" } },
      { version: "2" },
      { link: "https://docs.example.com/a" },
    ]) {
      expect(itemAttributesDigest(item({ ...base, ...change }))).not.toBe(digest);
    }
  });

  it("plans an upload on a change and nothing for an unknown digest", () => {
    const state = (attributesDigest?: string): ItemState => ({
      reference: "r",
      marker: "m",
      sha256: "a".repeat(64),
      size: 3,
      status: "synced",
      ...(attributesDigest !== undefined ? { attributesDigest } : {}),
    });
    const limits = { resumableThresholdBytes: 1000, maxUploadBytes: 5000 };
    expect(planItem(item(), state("d1"), undefined, "d1").kind).toBe("skip");
    expect(planItem(item(), state(), undefined, "d1").kind).toBe("skip");
    expect(planItem(item(), state("d1"), undefined, "d2").kind).toBe("hash");
    expect(planAfterHash(item(), state("d1"), "a".repeat(64), limits, undefined, "d1").kind).toBe("update-marker");
    expect(planAfterHash(item(), state("d1"), "a".repeat(64), limits, undefined, "d2").kind).toBe("upload");
  });

  it("moves only when the job completes, so a failed re-send stays due", () => {
    const sent = { sha256: "a".repeat(64), marker: "m" };
    const before: ItemState = { reference: "r", ...sent, size: 3, status: "synced", attributesDigest: "old" };
    const pending = reduce(before, "r", { kind: "accepted", jobId: "j", ...sent });
    expect(pending?.attributesDigest).toBe("old");
    const final = { kind: "job-final" as const, ...sent, attributesDigest: "new" };
    expect(reduce(pending ?? undefined, "r", { ...final, jobStatus: "failed" })?.attributesDigest).toBe("old");
    expect(reduce(pending ?? undefined, "r", { ...final, jobStatus: "completed" })?.attributesDigest).toBe("new");
  });
});

describe("run integration", () => {
  const page = (attributes?: HarnessItem["attributes"]): HarnessItem => ({
    quellId: "wiki/a.md",
    content: new TextEncoder().encode("# A\n"),
    ...(attributes !== undefined ? { attributes } : {}),
  });

  /** Run the same source once per options, sharing state dir and server. */
  async function runs(...steps: Array<Partial<HarnessOptions> & { items: HarnessItem[] }>) {
    const first = await makeHarness(steps[0] as HarnessOptions);
    const reports = [await first.run()];
    await first.close();
    for (const step of steps.slice(1)) {
      const next = await makeHarness({ ...step, dir: first.dir, fake: first.fake });
      reports.push(await next.run());
      await next.close();
    }
    return { fake: first.fake, reports };
  }

  it("re-sends unchanged content once when its tags change, with detection off", async () => {
    const before = page({ title: "A", tags: ["alt"] });
    const after = page({ title: "A", tags: ["neu"] });
    const { fake } = await runs({ items: [before] }, { items: [before] }, { items: [after] }, { items: [after] });
    expect(fake.ingests.map((i) => [i.headers["x-tags"], i.headers["x-dedup"]])).toEqual([
      ["alt", "auto"],
      ["neu", "off"],
    ]);
  });

  it("does the same on the resumable path", async () => {
    const limits = { resumableThresholdBytes: 1 };
    const { fake } = await runs(
      { items: [page({ version: "1" })], limits },
      { items: [page({ version: "2" })], limits },
    );
    expect(fake.jobRequests.map((r) => [r.body.version, r.body.dedup])).toEqual([
      ["1", "auto"],
      ["2", "off"],
    ]);
  });

  it("does not re-send a source whose configured tags were edited", async () => {
    const { fake } = await runs(
      { items: [page()], source: { tags: ["alt"] } },
      { items: [page()], source: { tags: ["neu"] } },
    );
    expect(fake.ingests).toHaveLength(1);
  });
});
