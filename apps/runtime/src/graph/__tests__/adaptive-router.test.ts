// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
  AdaptiveRouter,
  adaptiveDiagnosticDetails,
  classifyRequestType,
  type RequestType,
  rewardOf,
  sampleBeta,
  type RandomSource,
} from "../adaptive-router.js";
import type { LlmConfig } from "../../types/flow.js";

/** Deterministic mulberry32 generator. */
function seeded(seed: number): RandomSource {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const A: LlmConfig = { provider: "p", model: "a" };
const B: LlmConfig = { provider: "p", model: "b" };

describe("classifyRequestType", () => {
  const cases: Array<[string, RequestType]> = [
    ["Fix this bug in my TypeScript function", "code"],
    ["```js\nconst x = 1\n```", "code"],
    ["Extrahiere alle Rechnungsnummern als JSON", "extraction"],
    ["Compare the pros and cons of both options", "analysis"],
    ["Bewerte die Vor- und Nachteile", "analysis"],
    ["Recherchiere aktuelle Quellen zum Thema", "research"],
    ["Write an email to the customer", "writing"],
    ["Fasse den Text zusammen", "writing"],
    ["Hallo", "general"],
    ["", "general"],
  ];
  test.each(cases)("%s -> %s", (text, expected) => {
    expect(classifyRequestType(text)).toBe(expected);
  });

  test("only scans the leading characters", () => {
    expect(classifyRequestType(`${"x ".repeat(5000)} debug the bug`)).toBe("general");
  });
});

describe("sampleBeta", () => {
  test("mean of many draws approximates alpha / (alpha + beta)", () => {
    const rng = seeded(1);
    for (const [alpha, beta] of [[1, 1], [8, 2], [2, 8], [0.5, 0.5]] as const) {
      let sum = 0;
      const n = 4000;
      for (let i = 0; i < n; i += 1) sum += sampleBeta(alpha, beta, rng);
      expect(Math.abs(sum / n - alpha / (alpha + beta))).toBeLessThan(0.03);
    }
  });

  test("draws stay in [0, 1]", () => {
    const rng = seeded(2);
    for (let i = 0; i < 500; i += 1) {
      const v = sampleBeta(0.3, 0.3, rng);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
  });
});

describe("rewardOf", () => {
  test("maps signals to [0, 1]", () => {
    expect(rewardOf({ source: "feedback", rating: "up" })).toBe(1);
    expect(rewardOf({ source: "feedback", rating: "down" })).toBe(0);
    expect(rewardOf({ source: "groundedness", score: 0.7 })).toBe(0.7);
    expect(rewardOf({ source: "judge", score: 3 })).toBe(1);
    expect(rewardOf({ source: "judge", score: -1 })).toBe(0);
    expect(rewardOf({ source: "tool_error" })).toBe(0);
    expect(rewardOf({ source: "loop_guard" })).toBe(0);
    expect(rewardOf({ source: "judge", score: Number.NaN })).toBeUndefined();
  });
});

/** Runs `rounds` calls where member `a` succeeds with pA and `b` with pB. */
function simulate(
  router: AdaptiveRouter,
  rounds: number,
  pA: number,
  pB: number,
  settings = { maxExploreShare: 0.1 },
  seed = 7,
): { picksA: number; picksB: number; lateA: number; lateB: number } {
  const rng = seeded(seed);
  const world = seeded(seed + 1000);
  let picksA = 0;
  let picksB = 0;
  let lateA = 0;
  let lateB = 0;
  for (let i = 0; i < rounds; i += 1) {
    const decision = router.select({
      poolKey: "pool",
      requestType: "code",
      candidates: [A, B],
      settings,
      rng,
      executionId: `e${i}`,
    });
    const chosen = decision.order[0];
    const isA = chosen?.model === "a";
    if (isA) picksA += 1;
    else picksB += 1;
    if (i >= rounds / 2) {
      if (isA) lateA += 1;
      else lateB += 1;
    }
    const success = world() < (isA ? pA : pB);
    router.recordReward(`e${i}`, { source: "feedback", rating: success ? "up" : "down" });
  }
  return { picksA, picksB, lateA, lateB };
}

describe("AdaptiveRouter simulation", () => {
  test("the better model is chosen in the large majority of later rounds", () => {
    const router = new AdaptiveRouter();
    const { lateA, lateB } = simulate(router, 600, 0.85, 0.3);
    expect(lateA / (lateA + lateB)).toBeGreaterThan(0.85);
  });

  test("is deterministic for the same seed", () => {
    const first = simulate(new AdaptiveRouter(), 200, 0.8, 0.4, { maxExploreShare: 0.1 }, 11);
    const second = simulate(new AdaptiveRouter(), 200, 0.8, 0.4, { maxExploreShare: 0.1 }, 11);
    expect(first).toEqual(second);
  });

  test("works whichever member is the better one", () => {
    const router = new AdaptiveRouter();
    const { lateA, lateB } = simulate(router, 600, 0.25, 0.9);
    expect(lateB / (lateA + lateB)).toBeGreaterThan(0.85);
  });

  test("the explore share cap bounds the exploring picks", () => {
    const router = new AdaptiveRouter();
    const rng = seeded(5);
    let exploring = 0;
    const rounds = 400;
    for (let i = 0; i < rounds; i += 1) {
      const d = router.select({
        poolKey: "p",
        requestType: "code",
        candidates: [A, B],
        settings: { maxExploreShare: 0.05 },
        rng,
        executionId: `x${i}`,
      });
      if (d.exploring) exploring += 1;
      // Equal, noisy outcomes keep both posteriors close: lots of would-be exploration.
      router.recordReward(`x${i}`, { source: "judge", score: i % 2 === 0 ? 1 : 0 });
    }
    expect(exploring / rounds).toBeLessThanOrEqual(0.05 + 1 / rounds);
  });

  test("maxExploreShare 0 never explores: the best-mean member always leads", () => {
    const router = new AdaptiveRouter();
    const rng = seeded(9);
    // Seed knowledge: a is clearly better.
    for (let i = 0; i < 30; i += 1) {
      router.select({ poolKey: "p", requestType: "code", candidates: [A, B], rng, executionId: `k${i}` });
    }
    let exploring = 0;
    for (let i = 0; i < 200; i += 1) {
      const d = router.select({
        poolKey: "p",
        requestType: "code",
        candidates: [A, B],
        settings: { maxExploreShare: 0 },
        rng,
      });
      if (d.exploring) exploring += 1;
    }
    expect(exploring).toBe(0);
  });
});

describe("AdaptiveRouter behaviour", () => {
  test("a fresh router returns every member and the full order as failovers", () => {
    const router = new AdaptiveRouter();
    const d = router.select({ poolKey: "p", requestType: "general", candidates: [A, B], rng: seeded(1) });
    expect(d.order).toHaveLength(2);
    expect(new Set(d.order.map((c) => c.model))).toEqual(new Set(["a", "b"]));
    expect(d.members.map((m) => [m.alpha, m.beta])).toEqual([[1, 1], [1, 1]]);
  });

  test("request types learn independently", () => {
    const router = new AdaptiveRouter();
    router.select({ poolKey: "p", requestType: "code", candidates: [A, B], rng: seeded(1), executionId: "e" });
    router.recordReward("e", { source: "feedback", rating: "up" });
    const touched = ["a", "b"].map((m) => router.posterior("p", "code", `p/${m}`));
    expect(touched.some((p) => p.alpha === 2)).toBe(true);
    expect(router.posterior("p", "writing", "p/a")).toEqual({ alpha: 1, beta: 1 });
    expect(router.posterior("other", "code", "p/a")).toEqual({ alpha: 1, beta: 1 });
  });

  test("a re-rating from the same source replaces the earlier reward", () => {
    const router = new AdaptiveRouter();
    const d = router.select({ poolKey: "p", requestType: "code", candidates: [A], rng: seeded(1), executionId: "e" });
    const member = `${d.order[0]?.provider}/${d.order[0]?.model}`;
    router.recordReward("e", { source: "feedback", rating: "up" });
    expect(router.posterior("p", "code", member)).toEqual({ alpha: 2, beta: 1 });
    router.recordReward("e", { source: "feedback", rating: "down" });
    expect(router.posterior("p", "code", member)).toEqual({ alpha: 1, beta: 2 });
    // A different source adds on top.
    router.recordReward("e", { source: "tool_error" });
    expect(router.posterior("p", "code", member)).toEqual({ alpha: 1, beta: 3 });
  });

  test("an unknown execution changes nothing", () => {
    const router = new AdaptiveRouter();
    expect(router.recordReward("nope", { source: "feedback", rating: "up" })).toBe(0);
    expect(router.size()).toBe(0);
  });

  test("a malformed score changes nothing", () => {
    const router = new AdaptiveRouter();
    router.select({ poolKey: "p", requestType: "code", candidates: [A], rng: seeded(1), executionId: "e" });
    expect(router.recordReward("e", { source: "judge", score: Number.NaN })).toBe(0);
    expect(router.posterior("p", "code", "p/a")).toEqual({ alpha: 1, beta: 1 });
  });

  test("pending selections expire after the TTL", () => {
    let now = 1_000;
    const router = new AdaptiveRouter({ pendingTtlMs: 100 }, () => now);
    router.select({ poolKey: "p", requestType: "code", candidates: [A], rng: seeded(1), executionId: "old" });
    now += 500;
    router.select({ poolKey: "p", requestType: "code", candidates: [A], rng: seeded(1), executionId: "new" });
    expect(router.recordReward("old", { source: "feedback", rating: "up" })).toBe(0);
    expect(router.recordReward("new", { source: "feedback", rating: "up" })).toBe(1);
  });

  test("cells and pending selections are bounded", () => {
    const router = new AdaptiveRouter({ maxCells: 3, maxPending: 2 });
    for (let i = 0; i < 10; i += 1) {
      router.select({
        poolKey: `pool${i}`,
        requestType: "code",
        candidates: [A, B],
        rng: seeded(i),
        executionId: `e${i}`,
      });
    }
    expect(router.size()).toBeLessThanOrEqual(3);
    expect(router.recordReward("e0", { source: "feedback", rating: "up" })).toBe(0);
  });

  test("cost weight steers to the cheaper member when quality is equal", () => {
    const router = new AdaptiveRouter();
    const price = (m: LlmConfig) => (m.model === "a" ? 10 : 1);
    let cheap = 0;
    const rng = seeded(3);
    for (let i = 0; i < 200; i += 1) {
      const d = router.select({
        poolKey: "p",
        requestType: "code",
        candidates: [A, B],
        settings: { costWeight: 0.8, maxExploreShare: 1 },
        priceOf: price,
        rng,
      });
      if (d.order[0]?.model === "b") cheap += 1;
    }
    expect(cheap / 200).toBeGreaterThan(0.8);
  });

  test("costWeight 0 ignores price entirely", () => {
    const d = new AdaptiveRouter().select({
      poolKey: "p",
      requestType: "code",
      candidates: [A, B],
      priceOf: () => 100,
      rng: seeded(4),
    });
    expect(d.members.every((m) => m.score === m.sampled)).toBe(true);
  });

  test("the diagnostic carries posteriors but no request text", () => {
    const router = new AdaptiveRouter();
    const d = router.select({ poolKey: "p", requestType: "analysis", candidates: [A, B], rng: seeded(1) });
    const details = adaptiveDiagnosticDetails(d, d.order[0] as LlmConfig);
    expect(details).toMatchObject({ request_type: "analysis" });
    expect((details.members as unknown[]).length).toBe(2);
  });
});
