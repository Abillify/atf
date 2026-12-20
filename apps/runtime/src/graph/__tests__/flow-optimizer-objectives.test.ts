// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for multi-objective selection in the optimizer (WS-26, ADR-0012
 * amendment) — the `objectives` / `qualityTolerance` options in
 * `src/graph/flow-optimizer.ts`.
 *
 * Pins both sides of the contract:
 *  - default (`objectives` omitted or `["quality"]`): no front/winner is
 *    recorded and the classic scalar promotion gate is untouched;
 *  - `["quality","cost","latency"]`: the run records the Pareto front over
 *    baseline + candidates and the canary candidate is the objective winner
 *    even with zero score improvement (the cheap variant dominates on
 *    cost/latency at equal quality).
 *
 * All I/O faked; the executor returns per-flow cost/latency so the vectors
 * differ deterministically.
 */

import { AlertDispatcher, setAlertDispatcher } from "../../alerting/alert-dispatcher.js";
import { describe, test, expect } from "bun:test";
import { acceptCandidates, stagedCandidate } from "./optimizer-release-helpers.js";
import type { LanguageModel } from "ai";
import { createFlowOptimizer, type FlowOptimizer } from "../flow-optimizer.js";
import { InMemoryFlowStore } from "../flow-store.js";
import type { ReplayStore, ExecutionSnapshot } from "../replay.js";
import type { FlowExecutor, Judge } from "../../eval/eval-runner.js";
import type { FlowDefinition } from "../../types/flow.js";

const BASE_FLOW: FlowDefinition = {
  id: "test-flow",
  name: "Test Flow",
  nodes: [
    {
      id: "responder",
      type: "llm",
      label: "Responder",
      systemPrompt: "Answer the question.",
    },
  ],
  edges: [],
};

function makeSnapshot(i: number): ExecutionSnapshot {
  return {
    executionId: `exec-${i}`,
    flowId: "test-flow",
    messages: [{ role: "user", content: `Question ${i}` }],
    responseText: "The answer is 42.",
    createdAt: new Date(Date.now() - i * 1000).toISOString(),
  };
}

function makeReplayStore(snapshots: ExecutionSnapshot[]): ReplayStore {
  return {
    save: async () => {},
    get: async (id) => snapshots.find((s) => s.executionId === id),
    list: async (limit = 500, filter = {}) =>
      snapshots
        .filter((s) => filter.flowId === undefined || s.flowId === filter.flowId)
        .slice(0, limit),
    purgeOlderThan: async () => 0,
    eraseSubject: async () => 0,
  };
}

/**
 * Executor with deterministic per-flow cost/latency: the baseline is
 * expensive and slow, `cheap` dominates it, `expensive` is dominated by it.
 * Quality is identical everywhere (constant judge score), so only the
 * cost/latency objectives can separate the candidates.
 */
const costLatencyExecutor: FlowExecutor = async (flowId) => {
  if (flowId.includes("@variant/cheap")) {
    return { text: "The answer is 42.", cost: 0.001, latencyMs: 100 };
  }
  if (flowId.includes("@variant/expensive")) {
    return { text: "The answer is 42.", cost: 0.05, latencyMs: 5000 };
  }
  return { text: "The answer is 42.", cost: 0.01, latencyMs: 1000 };
};

const constantJudge: Judge = async () => ({ score: 0.9, reasoning: "fine" });

function makeGeneratorModel(
  variants: Array<{ label: string; systemPrompt: string }>,
): LanguageModel {
  const obj = {
    variants: variants.map((v) => ({ ...v, reasoning: "Improvement" })),
  };
  return {
    specificationVersion: "v3",
    provider: "fake",
    modelId: "fake-generator",
    doGenerate: async () => ({
      content: [{ type: "text" as const, text: JSON.stringify(obj) }],
      finishReason: { unified: "stop" as const, raw: "stop" },
      usage: { inputTokens: { total: 10 }, outputTokens: { total: 50 } },
      warnings: [],
    }),
    doStream: async () => {
      throw new Error("not used");
    },
  } as unknown as LanguageModel;
}

const VARIANTS = [
  { label: "cheap", systemPrompt: "Answer the question briefly." },
  { label: "expensive", systemPrompt: "Answer the question at length." },
];

async function makeOptimizer(): Promise<{
  optimizer: FlowOptimizer;
  flowStore: InMemoryFlowStore;
}> {
  const flowStore = new InMemoryFlowStore();
  await flowStore.saveDraft("test-flow", BASE_FLOW, "test");
  await flowStore.publish("test-flow", "test");
  const optimizer = createFlowOptimizer({
    replayStore: makeReplayStore(Array.from({ length: 6 }, (_, i) => makeSnapshot(i))),
    flowStore,
    executor: costLatencyExecutor,
    judge: constantJudge,
    generatorModel: makeGeneratorModel(VARIANTS),
  });
  return { optimizer, flowStore };
}

describe("FlowOptimizer — multi-objective selection (WS-26)", () => {
  test("default objectives: no front recorded, classic gate untouched (no promotion at equal scores)", async () => {
    const { optimizer, flowStore } = await makeOptimizer();
    const run = await optimizer.run({
      flowId: "test-flow",
      minSamples: 5,
      autoPromote: true,
    });
    expect(run.status).toBe("done");
    expect(run.objectiveFront).toBeUndefined();
    expect(run.objectiveWinner).toBeUndefined();
    // Constant judge score → no minScoreImprovement → classic path promotes nothing.
    expect(run.candidateVariant).toBeUndefined();
    const record = await flowStore.get("test-flow");
    expect(record?.published?.nodes[0]?.systemPrompt).toBe("Answer the question.");
  });

  test('objectives: ["quality"] alone behaves exactly like the default', async () => {
    const { optimizer } = await makeOptimizer();
    const run = await optimizer.run({
      flowId: "test-flow",
      minSamples: 5,
      autoPromote: true,
      objectives: ["quality"],
    });
    expect(run.status).toBe("done");
    expect(run.objectiveFront).toBeUndefined();
    expect(run.objectiveWinner).toBeUndefined();
    expect(run.candidateVariant).toBeUndefined();
  });

  test("quality+cost+latency: front recorded, winner promoted despite zero score gain", async () => {
    const { optimizer, flowStore } = await makeOptimizer();
    acceptCandidates(optimizer);
    const run = await optimizer.run({
      flowId: "test-flow",
      minSamples: 5,
      autoPromote: true,
      objectives: ["quality", "cost", "latency"],
    });
    expect(run.status).toBe("done");
    // Vectors recorded on the run and per variant.
    expect(run.baselineVector).toEqual({ quality: 0.9, cost: 0.01, latencyP95: 1000 });
    expect(run.variants.find((v) => v.label === "cheap")?.vector).toEqual({
      quality: 0.9,
      cost: 0.001,
      latencyP95: 100,
    });
    // Front: cheap only — it ties on quality and beats the baseline on both
    // cost and latency, so it dominates the baseline; expensive is dominated.
    expect(run.objectiveFront?.map((f) => f.label)).toEqual(["cheap"]);
    expect(run.objectiveWinner).toBe("cheap");
    // Result table (T09): baseline first, then both candidates, each with
    // its vector and its dominated flag — front rows are dominated=false.
    expect(run.paretoTable?.map((r) => r.candidate)).toEqual([
      "baseline",
      "cheap",
      "expensive",
    ]);
    expect(run.paretoTable?.map((r) => r.dominated)).toEqual([true, false, true]);
    expect(run.paretoTable?.[1]).toEqual({
      candidate: "cheap",
      quality: 0.9,
      cost: 0.001,
      latencyP95: 100,
      dominated: false,
    });
    // The winner is proposed even though the score gain is 0.
    expect(run.candidateVariant).toBe("cheap");
    const staged = await stagedCandidate(flowStore, run);
    expect(staged.nodes[0]?.systemPrompt).toBe("Answer the question briefly.");
  });

  test("recommends the winner by alert, with and without autoPromote, and publishes nothing", async () => {
    const sent: { type: string; fields: Record<string, unknown> }[] = [];
    setAlertDispatcher(
      new AlertDispatcher({
        sinks: [{ type: "webhook", url: "https://alerts.example.test" }],
        fetchFn: async (_url, init) => {
          sent.push(JSON.parse(init.body));
          return { ok: true };
        },
      }),
    );
    try {
      for (const autoPromote of [false, true]) {
        const { optimizer, flowStore } = await makeOptimizer();
        acceptCandidates(optimizer);
        const objectives = ["quality", "cost", "latency"] as const;
        const run = await optimizer.run({
          flowId: "test-flow",
          minSamples: 5,
          autoPromote,
          objectives: [...objectives],
        });
        expect(run.recommendedVariant).toBe("cheap");
        expect(run.candidateVariant).toBe(autoPromote ? "cheap" : undefined);
        expect((await flowStore.get("test-flow"))?.published?.nodes[0]?.systemPrompt).toBe(
          "Answer the question.",
        );
        // No winner, no message.
        const quiet = await optimizer.run({ flowId: "test-flow", minSamples: 5, autoPromote });
        expect(quiet.recommendedVariant).toBeUndefined();
      }
      expect(sent.map((s) => s.type)).toEqual([
        "optimizer_recommendation",
        "optimizer_recommendation",
      ]);
      expect(sent.map((s) => s.fields.canary)).toEqual(["not requested", "running"]);
      expect(JSON.stringify(sent)).not.toContain("Answer the question");
    } finally {
      setAlertDispatcher(undefined);
    }
  });

  test("quality regression below tolerance: candidate rejected, baseline wins, nothing promoted", async () => {
    // Judge scores the cheap variant's answer lower than the baseline's.
    const qualityJudge: Judge = async ({ response }) =>
      response.includes("cheap")
        ? { score: 0.4, reasoning: "too terse" }
        : { score: 0.9, reasoning: "fine" };
    const flowStore = new InMemoryFlowStore();
    await flowStore.saveDraft("test-flow", BASE_FLOW, "test");
    await flowStore.publish("test-flow", "test");
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(Array.from({ length: 6 }, (_, i) => makeSnapshot(i))),
      flowStore,
      executor: async (flowId) =>
        flowId.includes("@variant/cheap")
          ? { text: "cheap answer", cost: 0.001, latencyMs: 100 }
          : { text: "The answer is 42.", cost: 0.01, latencyMs: 1000 },
      judge: qualityJudge,
      generatorModel: makeGeneratorModel(VARIANTS),
    });
    const run = await optimizer.run({
      flowId: "test-flow",
      minSamples: 5,
      autoPromote: true,
      objectives: ["quality", "cost", "latency"],
      qualityTolerance: 0,
    });
    expect(run.status).toBe("done");
    // The cheap candidate loses quality → rejected by the tolerance filter.
    // "expensive" runs the baseline answer with the baseline cost/latency, so
    // it ties the baseline vector (ties dominate nothing) and both stay on the
    // front — with zero savings the baseline wins, nothing promotes.
    expect(run.objectiveWinner).toBe("baseline");
    expect(run.objectiveFront?.map((f) => f.label)).toEqual([
      "baseline",
      "expensive",
    ]);
    expect(run.candidateVariant).toBeUndefined();
    const record = await flowStore.get("test-flow");
    expect(record?.published?.nodes[0]?.systemPrompt).toBe("Answer the question.");
  });

  test("same quality regression passes with a generous qualityTolerance", async () => {
    const qualityJudge: Judge = async ({ response }) =>
      response.includes("cheap")
        ? { score: 0.4, reasoning: "too terse" }
        : { score: 0.9, reasoning: "fine" };
    const flowStore = new InMemoryFlowStore();
    await flowStore.saveDraft("test-flow", BASE_FLOW, "test");
    await flowStore.publish("test-flow", "test");
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(Array.from({ length: 6 }, (_, i) => makeSnapshot(i))),
      flowStore,
      executor: async (flowId) =>
        flowId.includes("@variant/cheap")
          ? { text: "cheap answer", cost: 0.001, latencyMs: 100 }
          : { text: "The answer is 42.", cost: 0.01, latencyMs: 1000 },
      judge: qualityJudge,
      generatorModel: makeGeneratorModel(VARIANTS),
    });
    const run = await optimizer.run({
      flowId: "test-flow",
      minSamples: 5,
      autoPromote: true,
      objectives: ["quality", "cost", "latency"],
      qualityTolerance: 0.6,
    });
    expect(run.status).toBe("done");
    // 0.9 − 0.4 = 0.5 ≤ 0.6 tolerance → cheap competes and wins on savings.
    expect(run.objectiveWinner).toBe("cheap");
    expect(run.candidateVariant).toBe("cheap");
  });
});
