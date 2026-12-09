// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the `complexity` pool strategy (T14.3): the member with the lowest
 * quality tier that still reaches the tier a request asks for becomes the
 * primary; the rest follow as failovers (stronger ascending, then weaker
 * strongest-first). See `model-pool.ts` and `complexity-classifier.ts`.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import {
  buildPoolCandidateChain,
  complexityDiagnosticDetails,
  memberQualityTier,
  poolComplexitySettings,
  poolUsesComplexity,
  resetPoolCursors,
} from "../model-pool.js";
import {
  classifyComplexity,
  type ComplexityClassification,
} from "../complexity-classifier.js";
import type { ComplexityLevel, LlmConfig, LlmPoolConfig } from "../../types/flow.js";

const SMALL: LlmConfig = { provider: "local", model: "small", qualityTier: 1 };
const MID: LlmConfig = { provider: "local", model: "mid", qualityTier: 2 };
const BIG: LlmConfig = { provider: "cloud", model: "big", qualityTier: 3 };
const TOP: LlmConfig = { provider: "cloud", model: "top", qualityTier: 4 };

function pool(
  candidates: LlmConfig[],
  extra: Partial<LlmPoolConfig> = {},
): LlmConfig {
  const first = candidates[0] as LlmConfig;
  return {
    provider: first.provider,
    model: first.model,
    pool: { strategy: "complexity", candidates, ...extra },
  };
}

/** A classification at a fixed level, without running the rules. */
function rated(level: ComplexityLevel): ComplexityClassification {
  return {
    level,
    score: 0,
    signals: {
      chars: 0,
      code: false,
      questions: 0,
      analysis: [],
      reasoning: [],
      tools: false,
      images: false,
    },
  };
}

const names = (chain: LlmConfig[]): string[] => chain.map((c) => c.model);
const pick = (config: LlmConfig, level: ComplexityLevel, extra = {}): string[] =>
  names(buildPoolCandidateChain(config, "k", { complexity: rated(level), ...extra }));

beforeEach(() => {
  resetPoolCursors();
});

describe("selection by level", () => {
  const four = pool([SMALL, MID, BIG, TOP]);

  test("each level picks the member of the tier it asks for", () => {
    expect(pick(four, "simple")[0]).toBe("small");
    expect(pick(four, "medium")[0]).toBe("mid");
    expect(pick(four, "complex")[0]).toBe("big");
    expect(pick(four, "reasoning")[0]).toBe("top");
  });

  test("the cheapest SUFFICIENT member leads, not the best one", () => {
    // Only tiers 1 and 3 exist: a medium request (tier 2) lands on 3, not on 1.
    expect(pick(pool([SMALL, BIG]), "medium")[0]).toBe("big");
  });

  test("failovers: stronger members ascending, then weaker ones strongest first", () => {
    expect(pick(four, "medium")).toEqual(["mid", "big", "top", "small"]);
    expect(pick(four, "complex")).toEqual(["big", "top", "mid", "small"]);
    expect(pick(four, "simple")).toEqual(["small", "mid", "big", "top"]);
  });

  test("when no member is strong enough the strongest leads (a degrade beats an error)", () => {
    expect(pick(pool([SMALL, MID]), "reasoning")).toEqual(["mid", "small"]);
  });

  test("equal tiers keep the configured order", () => {
    const a: LlmConfig = { provider: "p", model: "a", qualityTier: 2 };
    const b: LlmConfig = { provider: "p", model: "b", qualityTier: 2 };
    expect(pick(pool([b, a, SMALL]), "medium")).toEqual(["b", "a", "small"]);
  });

  test("the chain is not reordered across calls (no rotation state)", () => {
    const config = pool([SMALL, BIG]);
    for (let i = 0; i < 5; i += 1) {
      expect(pick(config, "simple")).toEqual(["small", "big"]);
    }
  });
});

describe("tier table override", () => {
  test("`tiers` remaps a level to another tier", () => {
    const config = pool([SMALL, MID, BIG, TOP], {
      complexity: { tiers: { simple: 2, reasoning: 3 } },
    });
    expect(pick(config, "simple")[0]).toBe("mid");
    expect(pick(config, "reasoning")[0]).toBe("big");
    // Untouched levels keep their defaults.
    expect(pick(config, "complex")[0]).toBe("big");
  });
});

describe("unrated members and fallbacks to configured order", () => {
  const PLAIN: LlmConfig = { provider: "p", model: "plain" };

  test("unrated members trail the rated ones in configured order", () => {
    expect(pick(pool([PLAIN, BIG, SMALL]), "simple")).toEqual(["small", "big", "plain"]);
  });

  test("a pool with no rated member keeps the configured order", () => {
    expect(pick(pool([PLAIN, { ...PLAIN, model: "plain2" }]), "reasoning")).toEqual([
      "plain",
      "plain2",
    ]);
  });

  test("without a classification the configured order is kept", () => {
    const config = pool([BIG, SMALL]);
    expect(names(buildPoolCandidateChain(config, "k"))).toEqual(["big", "small"]);
  });
});

describe("nested pools", () => {
  test("a sub-pool counts as the highest tier among its leaves unless it has its own", () => {
    const inner: LlmConfig = {
      provider: "local",
      model: "small",
      pool: { strategy: "fallback", candidates: [SMALL, TOP] },
    };
    expect(memberQualityTier(inner)).toBe(4);
    expect(memberQualityTier({ ...inner, qualityTier: 2 })).toBe(2);
    expect(memberQualityTier({ provider: "p", model: "m" })).toBeUndefined();
  });

  test("the sub-pool expands by its own strategy at the position the outer pool picked", () => {
    const strongPair: LlmConfig = {
      provider: "cloud",
      model: "big",
      qualityTier: 3,
      pool: { strategy: "fallback", candidates: [BIG, TOP] },
    };
    const outer = pool([SMALL, strongPair]);
    expect(pick(outer, "complex")).toEqual(["big", "top", "small"]);
    expect(pick(outer, "simple")).toEqual(["small", "big", "top"]);
  });

  test("a complexity pool inside another strategy sees the same classification", () => {
    const inner = pool([SMALL, BIG]);
    const outer: LlmConfig = {
      provider: "x",
      model: "x",
      pool: { strategy: "fallback", candidates: [inner, MID] },
    };
    expect(pick(outer, "complex")).toEqual(["big", "small", "mid"]);
  });
});

describe("interaction with load and the other strategies", () => {
  test("a busy primary moves behind the free members (existing busy rule)", () => {
    const config = pool([SMALL, MID, BIG]);
    const chain = pick(config, "simple", {
      isBusy: (c: LlmConfig) => c.model === "small",
    });
    expect(chain).toEqual(["mid", "big", "small"]);
  });

  test("an unavailable member is dropped before selection", () => {
    const config = pool([SMALL, MID, BIG]);
    expect(
      pick(config, "simple", { isAvailable: (c: LlmConfig) => c.model !== "small" }),
    ).toEqual(["mid", "big"]);
  });

  test("other strategies ignore a classification (regression)", () => {
    const fallback: LlmConfig = {
      provider: "p",
      model: "a",
      pool: { strategy: "fallback", candidates: [BIG, SMALL] },
    };
    expect(pick(fallback, "simple")).toEqual(["big", "small"]);
  });
});

describe("helpers", () => {
  test("poolUsesComplexity finds the strategy at any depth", () => {
    expect(poolUsesComplexity(pool([SMALL]))).toBe(true);
    expect(
      poolUsesComplexity({
        provider: "x",
        model: "x",
        pool: { strategy: "fallback", candidates: [pool([SMALL])] },
      }),
    ).toBe(true);
    expect(poolUsesComplexity({ provider: "x", model: "x" })).toBe(false);
    expect(
      poolUsesComplexity({
        provider: "x",
        model: "x",
        pool: { strategy: "round-robin", candidates: [SMALL] },
      }),
    ).toBe(false);
  });

  test("poolComplexitySettings returns the outermost complexity pool's settings", () => {
    const settings = { keywords: { complex: ["vertrag"] } };
    expect(poolComplexitySettings(pool([SMALL], { complexity: settings }))).toEqual(settings);
    expect(poolComplexitySettings(pool([SMALL]))).toEqual({});
    expect(poolComplexitySettings({ provider: "x", model: "x" })).toBeUndefined();
    const wrapped: LlmConfig = {
      provider: "x",
      model: "x",
      pool: {
        strategy: "fallback",
        candidates: [pool([SMALL], { complexity: settings })],
      },
    };
    expect(poolComplexitySettings(wrapped)).toEqual(settings);
  });

  test("the diagnostic details carry the decision but no request text", () => {
    const classification = classifyComplexity({ text: "Analysiere Kundennummer 4711" });
    const details = complexityDiagnosticDetails(classification, undefined, BIG);
    // One analysis word is worth 2 points: "medium", which asks for tier 2.
    expect(details).toMatchObject({
      level: "medium",
      score: 2,
      target_tier: 2,
      selected: "cloud/big",
      selected_tier: 3,
    });
    expect(JSON.stringify(details)).not.toContain("4711");
  });
});
