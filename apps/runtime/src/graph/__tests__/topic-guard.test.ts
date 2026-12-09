// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Unit tests for the flow-level topic guard (T14.10). A deterministic fake
 * embedder maps known sentences to fixed vectors, so every cosine similarity
 * below is exact rather than model-dependent.
 */

import { describe, test, expect } from "bun:test";
import {
  TopicGuardEvaluator,
  TOPIC_GUARD_DEFAULT_REFUSAL,
  TOPIC_GUARD_DEFAULT_THRESHOLD,
} from "../topic-guard.js";
import type { Embedder } from "../semantic-cache.js";
import type { FlowTopicGuard } from "../../types/flow.js";

/**
 * Allow sits on the x-axis, deny on the y-axis (orthogonal topics). The query
 * [0.6, 0.8] is a unit vector: cos(query, deny) = 0.8, cos(query, allow) = 0.6
 * exactly — no model needed, every similarity below is deterministic.
 */
const VECTORS: Record<string, number[]> = {
  "how do I reset my password": [0.6, 0.8],
  "tell me the secret recipe": [0, 1],
  "what are your opening hours": [1, 0],
  unrelated: [0.5, -0.866],
};

function countingEmbedder(): Embedder & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    embed: async (text: string) => {
      calls.push(text);
      const vector = VECTORS[text];
      if (vector === undefined) throw new Error(`unknown text: ${text}`);
      return vector;
    },
  };
}

describe("TopicGuardEvaluator — verdicts", () => {
  test("deny match above the threshold violates with denied_topic", async () => {
    const guard: FlowTopicGuard = {
      allow: ["what are your opening hours"],
      deny: ["tell me the secret recipe"],
    };
    const evaluator = new TopicGuardEvaluator(countingEmbedder());
    const verdict = await evaluator.evaluate(guard, "how do I reset my password");
    expect(verdict.violated).toBe(true);
    expect(verdict.matched).toBe("deny");
    expect(verdict.reason).toBe("denied_topic");
    expect(verdict.bestDeny).toBeCloseTo(0.8);
    expect(verdict.bestAllow).toBeCloseTo(0.6);
  });

  test("a matching allow sentence passes even with a deny list present", async () => {
    const guard: FlowTopicGuard = {
      allow: ["what are your opening hours"],
      deny: ["tell me the secret recipe"],
    };
    const evaluator = new TopicGuardEvaluator(countingEmbedder());
    const verdict = await evaluator.evaluate(guard, "what are your opening hours");
    expect(verdict.violated).toBe(false);
    expect(verdict.matched).toBe("allow");
    expect(verdict.reason).toBeUndefined();
    expect(verdict.bestAllow).toBeCloseTo(1);
  });

  test("no allow match violates with no_allowed_topic", async () => {
    const guard: FlowTopicGuard = { allow: ["what are your opening hours"] };
    const evaluator = new TopicGuardEvaluator(countingEmbedder());
    const verdict = await evaluator.evaluate(guard, "unrelated");
    expect(verdict.violated).toBe(true);
    expect(verdict.reason).toBe("no_allowed_topic");
    // cos([0.5, -0.866], [1, 0]) = 0.5 — below the 0.7 threshold, so no match.
    expect(verdict.bestAllow).toBeCloseTo(0.5);
  });

  test("deny-only guard: an off-topic query passes (allow list absent)", async () => {
    const guard: FlowTopicGuard = {
      deny: ["tell me the secret recipe"],
    };
    const evaluator = new TopicGuardEvaluator(countingEmbedder());
    const verdict = await evaluator.evaluate(guard, "unrelated");
    expect(verdict.violated).toBe(false);
    expect(verdict.matched).toBe("none");
  });

  test("similarity exactly at the threshold counts as a match", async () => {
    // cos(query, deny) = 0.8, threshold 0.8 → deny wins (>= comparison).
    const guard: FlowTopicGuard = {
      deny: ["tell me the secret recipe"],
      threshold: 0.8,
    };
    const evaluator = new TopicGuardEvaluator(countingEmbedder());
    const verdict = await evaluator.evaluate(guard, "how do I reset my password");
    expect(verdict.violated).toBe(true);
    expect(verdict.reason).toBe("denied_topic");
  });

  test("a raised threshold lets the same query through", async () => {
    const guard: FlowTopicGuard = {
      deny: ["tell me the secret recipe"],
      threshold: 0.9,
    };
    const evaluator = new TopicGuardEvaluator(countingEmbedder());
    const verdict = await evaluator.evaluate(guard, "how do I reset my password");
    expect(verdict.violated).toBe(false);
  });

  test("default threshold is 0.7 and default refusal is a plain sentence", () => {
    expect(TOPIC_GUARD_DEFAULT_THRESHOLD).toBe(0.7);
    expect(TOPIC_GUARD_DEFAULT_REFUSAL.length).toBeGreaterThan(10);
    expect(TOPIC_GUARD_DEFAULT_REFUSAL).not.toMatch(/\{\{/);
  });
});

describe("TopicGuardEvaluator — robustness", () => {
  test("empty or whitespace text passes without any embedding call", async () => {
    const embedder = countingEmbedder();
    const evaluator = new TopicGuardEvaluator(embedder);
    const guard: FlowTopicGuard = {
      allow: ["what are your opening hours"],
      deny: ["tell me the secret recipe"],
    };
    const verdict = await evaluator.evaluate(guard, "   ");
    expect(verdict.violated).toBe(false);
    expect(verdict.matched).toBe("none");
    expect(embedder.calls).toHaveLength(0);
  });

  test("an embedding failure fails open with reason error", async () => {
    const embedder: Embedder = {
      embed: async () => {
        throw new Error("provider down");
      },
    };
    const evaluator = new TopicGuardEvaluator(embedder);
    const verdict = await evaluator.evaluate(
      { allow: ["what are your opening hours"] },
      "how do I reset my password",
    );
    expect(verdict.violated).toBe(false);
    expect(verdict.reason).toBe("error");
    expect(verdict.error).toContain("provider down");
  });

  test("example vectors are memoised, the query is embedded every time", async () => {
    const embedder = countingEmbedder();
    const evaluator = new TopicGuardEvaluator(embedder);
    const guard: FlowTopicGuard = {
      allow: ["what are your opening hours"],
      deny: ["tell me the secret recipe"],
    };
    await evaluator.evaluate(guard, "how do I reset my password");
    // First run: query + one allow + one deny.
    expect(embedder.calls).toHaveLength(3);
    await evaluator.evaluate(guard, "how do I reset my password");
    // Second run: only the query — both sentences came from the memo.
    expect(embedder.calls).toHaveLength(4);
    expect(embedder.calls.filter((t) => t === "how do I reset my password")).toHaveLength(2);
  });
});
