// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Query-side compound splitting (FTS_COMPOUND_SPLIT): the pure split
 * function, the lexicon cache lifecycle, and the query-builder wiring that
 * adds split parts to the lexical OR list only (never the AND list).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "../src/query-builder.js";
import {
  compoundPartsForQuery,
  splitCompound,
} from "../src/compound-split.js";
import {
  createFtsLexiconCache,
  LEXICON_FAILURE_COOLDOWN_MS,
  LEXICON_TTL_MS,
  loadLexicon,
} from "../src/fts-lexicon-cache.js";
import { buildFtsQuery, buildHybridQuery } from "../src/query-builder.js";

const serviceScope: AccessScope = {
  principal: {
    userId: undefined,
    userGroups: undefined,
    tenantId: "tenant-a",
    source: "service",
  },
  userId: undefined,
  userGroups: [],
  tenantId: "tenant-a",
  scopes: [],
  service: true,
};

describe("splitCompound", () => {
  const lexicon = new Set(["arbeitsplatz", "revision", "akten"]);

  it("splits a long compound into its lexicon parts", () => {
    expect(splitCompound("revisionsarbeitsplatz", lexicon)).toEqual([
      "revision",
      "arbeitsplatz",
    ]);
  });

  it("accepts a short Flexionsendung on a part", () => {
    // "arbeit" + trailing-s shortening of "arbeits"; "platz" exact.
    expect(splitCompound("arbeitsplatz", new Set(["arbeit", "platz"]))).toEqual(
      ["arbeit", "platz"],
    );
  });

  it("does not split when a side would be shorter than four characters", () => {
    // The only plausible cut leaves "revisions" / "arbeitsplat" — the
    // right side matches no lexeme within three chars of suffix.
    expect(splitCompound("revisionsarbeitsplat", lexicon)).toEqual([]);
  });

  it("does not split umlaut forms below the minimum part length", () => {
    expect(splitCompound("aktenplätze", lexicon)).toEqual([]);
  });

  it("returns no parts for a token with no lexicon anchor", () => {
    expect(splitCompound("xyzaktenplatz", new Set(["akten", "platz"]))).toEqual(
      [],
    );
  });

  it("prefers the smallest valid cut point", () => {
    // A spurious shorter anchor must not win over the real compound boundary.
    const noisy = new Set([
      "revision",
      "arbeitsplatz",
      "arbeit",
      "splatz",
    ]);
    expect(splitCompound("revisionsarbeitsplatz", noisy)).toEqual([
      "revision",
      "arbeitsplatz",
    ]);
  });

  it("ignores tokens shorter than the minimum length", () => {
    expect(splitCompound("arbeitspl", new Set(["arbeit", "platz"]))).toEqual(
      [],
    );
  });
});

describe("compoundPartsForQuery", () => {
  const lexicon = new Set(["arbeitsplatz", "revision", "akten"]);

  it("splits every long token and de-duplicates the parts", () => {
    expect(
      compoundPartsForQuery(
        "Revisionsarbeitsplatz revisionsarbeitsplatz",
        lexicon,
      ),
    ).toEqual(["revision", "arbeitsplatz"]);
  });

  it("does not repeat parts already present as query tokens", () => {
    expect(
      compoundPartsForQuery("Revisionsarbeitsplatz Revision", lexicon),
    ).toEqual(["revision", "arbeitsplatz"]);
  });

  it("returns an empty list when no token is long enough", () => {
    expect(compoundPartsForQuery("akten platz", lexicon)).toEqual([]);
  });
});

describe("loadLexicon", () => {
  it("queries ts_stat under operator scope and collects the words", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes("ts_stat")) {
        return { rows: [{ word: "arbeitsplatz" }, { word: "revision" }] };
      }
      return { rows: [] };
    });
    const release = vi.fn();
    const pool = { query, connect: async () => ({ query, release }) };
    const words = await loadLexicon(
      pool as unknown as Parameters<typeof loadLexicon>[0],
      "vc_docs",
    );
    expect(words).toEqual(new Set(["arbeitsplatz", "revision"]));
    const sql = calls.find((c) => c.sql.includes("ts_stat"))?.sql ?? "";
    expect(sql).toContain('ts_stat(\'SELECT ts_search FROM "vc_docs"\')');
    expect(sql).toContain("ndoc >= 2");
    // ts_stat reads through the RLS policy (ADR 0061): the build must run in
    // a transaction whose GUC sets operator_scope=on — without it the lexicon
    // would be empty once policies are enforced.
    const idx = calls.findIndex((c) => c.sql.includes("ts_stat"));
    const setIdx = calls.findIndex(
      (c, i) => i < idx && c.sql.includes("app.operator_scope") && c.params?.[1] === "on",
    );
    expect(setIdx).toBeGreaterThanOrEqual(0);
    expect(calls.slice(0, setIdx).some((c) => c.sql === "BEGIN")).toBe(true);
    expect(calls.slice(idx).some((c) => c.sql === "COMMIT")).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("releases the connection when the build fails", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("ts_stat")) throw new Error("boom");
      return { rows: [] };
    });
    const release = vi.fn();
    const pool = { query, connect: async () => ({ query, release }) };
    await expect(
      loadLexicon(pool as unknown as Parameters<typeof loadLexicon>[0], "vc_docs"),
    ).rejects.toThrow("boom");
    expect(release).toHaveBeenCalledTimes(1);
    // The failed transaction is rolled back, never committed.
    const sqls = query.mock.calls.map((c: unknown[]) => c[0] as string);
    expect(sqls).toContain("ROLLBACK");
    expect(sqls).not.toContain("COMMIT");
  });
});

describe("createFtsLexiconCache", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function fakePool(words: string[]) {
    const query = vi.fn(async () => ({ rows: words.map((word) => ({ word })) }));
    return { query, connect: async () => ({ query, release: vi.fn() }) };
  }

  /** Builds are transactions now — count only the lexicon query itself. */
  function lexiconCalls(pool: { query: { mock: { calls: unknown[][] } } }): number {
    return pool.query.mock.calls.filter((c) =>
      String(c[0]).includes("ts_stat"),
    ).length;
  }

  function fakeLogger() {
    return { warn: vi.fn() } as unknown as Parameters<
      typeof createFtsLexiconCache
    >[1];
  }

  it("returns undefined on a miss and builds in the background", async () => {
    vi.useFakeTimers();
    const pool = fakePool(["arbeitsplatz"]);
    const cache = createFtsLexiconCache(
      pool as unknown as Parameters<typeof createFtsLexiconCache>[0],
      fakeLogger(),
    );
    expect(cache.get("vc_docs")).toBeUndefined();
    await vi.waitFor(() => expect(lexiconCalls(pool)).toBe(1));
    await vi.waitFor(() => expect(cache.get("vc_docs")).toBeDefined());
    expect(cache.get("vc_docs")).toEqual(new Set(["arbeitsplatz"]));
    // A second get() is a cache hit and must not re-query.
    expect(lexiconCalls(pool)).toBe(1);
  });

  it("deduplicates concurrent builds for the same table", async () => {
    vi.useFakeTimers();
    const pool = fakePool(["arbeitsplatz"]);
    const cache = createFtsLexiconCache(
      pool as unknown as Parameters<typeof createFtsLexiconCache>[0],
      fakeLogger(),
    );
    expect(cache.get("vc_docs")).toBeUndefined();
    expect(cache.get("vc_docs")).toBeUndefined();
    await vi.waitFor(() => expect(lexiconCalls(pool)).toBe(1));
  });

  it("disables a table for the cooldown after a failed build", async () => {
    vi.useFakeTimers();
    const logger = fakeLogger();
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("ts_stat")) throw new Error("boom");
      return { rows: [] };
    });
    const pool = { query, connect: async () => ({ query, release: vi.fn() }) };
    const cache = createFtsLexiconCache(
      pool as unknown as Parameters<typeof createFtsLexiconCache>[0],
      logger,
    );
    expect(cache.get("vc_docs")).toBeUndefined();
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledTimes(1));
    // During the cooldown no new build starts.
    expect(cache.get("vc_docs")).toBeUndefined();
    expect(lexiconCalls(pool)).toBe(1);
    // After the cooldown the build is retried.
    vi.advanceTimersByTime(LEXICON_FAILURE_COOLDOWN_MS + 1);
    expect(cache.get("vc_docs")).toBeUndefined();
    await vi.waitFor(() => expect(lexiconCalls(pool)).toBe(2));
  });

  it("expires an entry after the TTL", async () => {
    vi.useFakeTimers();
    const pool = fakePool(["arbeitsplatz"]);
    const cache = createFtsLexiconCache(
      pool as unknown as Parameters<typeof createFtsLexiconCache>[0],
      fakeLogger(),
    );
    cache.get("vc_docs");
    await vi.waitFor(() => expect(cache.get("vc_docs")).toBeDefined());
    expect(lexiconCalls(pool)).toBe(1);
    vi.advanceTimersByTime(LEXICON_TTL_MS + 1);
    expect(cache.get("vc_docs")).toBeUndefined();
    await vi.waitFor(() => expect(lexiconCalls(pool)).toBe(2));
  });
});

describe("query-builder wiring (compoundTerms → OR list only)", () => {
  const compoundTerms = ["revision", "arbeitsplatz"];

  it("adds split parts to the FTS OR list but not the AND list", () => {
    const built = buildFtsQuery(
      "documents",
      "german",
      10,
      undefined,
      false,
      0,
      "Revisionsarbeitsplatz prüfen",
      serviceScope,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      compoundTerms,
    );
    const orParam = built.params[0] as string;
    const andParam = built.params[1] as string;
    expect(orParam).toContain("'revision'");
    expect(orParam).toContain("'arbeitsplatz'");
    // The AND list keeps the raw query tokens only.
    expect(andParam).toContain("'Revisionsarbeitsplatz'");
    expect(andParam).not.toContain("'arbeitsplatz'");
    expect(andParam).not.toContain("'revision'");
  });

  it("adds split parts to the hybrid lexical OR list", () => {
    const built = buildHybridQuery(
      "documents",
      "vector(768)",
      60,
      "german",
      10,
      undefined,
      false,
      4,
      0,
      false,
      0,
      "[0.1,0.2]",
      "Revisionsarbeitsplatz prüfen",
      undefined,
      undefined,
      2,
      serviceScope,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      compoundTerms,
    );
    const orParam = built.params[1] as string;
    const andParam = built.params[2] as string;
    expect(orParam).toContain("'revision'");
    expect(orParam).toContain("'arbeitsplatz'");
    expect(andParam).toContain("'Revisionsarbeitsplatz'");
    expect(andParam).not.toContain("'arbeitsplatz'");
  });

  it("de-duplicates a split part already present in the query", () => {
    const built = buildFtsQuery(
      "documents",
      "german",
      10,
      undefined,
      false,
      0,
      "arbeitsplatz",
      serviceScope,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ["arbeitsplatz"],
    );
    const orParam = built.params[0] as string;
    // The token appears once, not twice.
    expect(orParam.match(/'arbeitsplatz'/g)?.length).toBe(1);
  });
});
