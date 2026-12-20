// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the reflective (GEPA-style) optimizer strategy (T6.1) —
 * `strategy: "reflective"` in `src/graph/flow-optimizer.ts` plus
 * `generateReflectiveVariants` / `renderFailedCases` in
 * `src/graph/prompt-variant-generator.ts`.
 *
 * All external I/O is faked (ReplayStore, FlowStore, executor, judge,
 * generator LanguageModel, DebugTraceStore). The default strategy's
 * behaviour is covered by flow-optimizer.test.ts — these tests only pin the
 * additive reflective path and that the default run gains no reflective
 * fields.
 */

import { describe, test, expect } from "bun:test";
import { acceptCandidates, stagedCandidate } from "./optimizer-release-helpers.js";
import type { LanguageModel } from "ai";
import {
  computeParetoFront,
  createFlowOptimizer,
  type OptimizerCaseResult,
  type VariantEvalResult,
} from "../flow-optimizer.js";
import {
  renderFailedCases,
  type ReflectiveFailedCase,
} from "../prompt-variant-generator.js";
import { InMemoryFlowStore } from "../flow-store.js";
import type { ReplayStore, ExecutionSnapshot } from "../replay.js";
import type { FlowExecutor, Judge } from "../../eval/eval-runner.js";
import type { DebugTraceStore } from "../../monitoring/debug-trace-store.js";
import type { DebugTrace } from "../../types/debug-trace.js";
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

/** Baseline answers score low (fail); variant answers score high (pass). */
const failingJudge: Judge = async ({ response }) =>
  response.includes("improved")
    ? { score: 0.9, reasoning: "better" }
    : { score: 0.2, reasoning: "worse" };

/**
 * Executor that answers differently for variant flows (id contains
 * `@variant/`) than for the baseline, so reflective candidates pass while the
 * baseline fails.
 */
const variantAwareExecutor: FlowExecutor = async (flowId) => ({
  text: flowId.includes("@variant/")
    ? "An improved answer."
    : "The answer is 42.",
  cost: 0.0001,
});

/** Fake generator model returning a canned object; records every prompt sent. */
function makeModel(obj: unknown): {
  model: LanguageModel;
  prompts: string[];
} {
  const prompts: string[] = [];
  const model = {
    specificationVersion: "v3",
    provider: "fake",
    modelId: "fake-reflective",
    doGenerate: async (options: { prompt?: unknown }) => {
      prompts.push(JSON.stringify(options.prompt ?? ""));
      return {
        content: [{ type: "text" as const, text: JSON.stringify(obj) }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: { inputTokens: { total: 10 }, outputTokens: { total: 50 } },
        warnings: [],
      };
    },
    doStream: async () => {
      throw new Error("not used");
    },
  } as unknown as LanguageModel;
  return { model, prompts };
}

const REFLECTIVE_RESPONSE = {
  diagnosis: "The prompt never asks the assistant to state its sources.",
  variants: [
    {
      label: "cite-sources",
      systemPrompt:
        "Answer the question and always cite the source of every claim.",
      reasoning: "Failed answers were ungrounded; requiring citations fixes it.",
    },
    {
      label: "verify-first",
      systemPrompt:
        "Before answering, restate the question's constraints, then answer improved and precisely.",
      reasoning: "Failed answers ignored constraints.",
    },
  ],
};

async function makeStore(): Promise<InMemoryFlowStore> {
  const flowStore = new InMemoryFlowStore();
  await flowStore.saveDraft("test-flow", BASE_FLOW, "test");
  await flowStore.publish("test-flow", "test");
  return flowStore;
}

function minimalTrace(executionId: string): DebugTrace {
  return {
    execution_id: executionId,
    flow_id: "test-flow",
    status: "completed",
    started_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    input_messages: [],
    nodes: [
      {
        node_id: "responder",
        node_type: "llm",
        status: "ok",
        full_response: "The answer is 42.",
      },
    ],
    usage: {},
    errors: [],
  } as unknown as DebugTrace;
}

function makeTraceStore(executionIds: readonly string[]): DebugTraceStore {
  const traces = new Map(executionIds.map((id) => [id, minimalTrace(id)]));
  return {
    startTrace: () => {},
    upsertNode: () => {},
    annotateContext: () => {},
    upsertEdgeFlow: () => {},
    finishTrace: () => {},
    getTrace: (id) => traces.get(id),
    listRecent: () => [],
  };
}

const snapshots = Array.from({ length: 6 }, (_, i) => makeSnapshot(i));

describe("FlowOptimizer — reflective strategy (T6.1)", () => {
  test("a reflective run records the diagnosis, evaluates candidates on all cases, and computes the Pareto front", async () => {
    const flowStore = await makeStore();
    const { model } = makeModel(REFLECTIVE_RESPONSE);
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: variantAwareExecutor,
      judge: failingJudge,
      generatorModel: model,
    });

    const run = await optimizer.run({
      flowId: "test-flow",
      strategy: "reflective",
      minSamples: 5,
      variantCount: 2,
    });

    expect(run.status).toBe("done");
    // The baseline failed every case (judge 0.2 < threshold 0.7).
    expect(run.baselineCases?.every((c) => !c.passed)).toBe(true);
    // Diagnosis from the reflection is recorded on the run.
    expect(run.reflectiveDiagnosis).toBe(
      "The prompt never asks the assistant to state its sources.",
    );
    // Both candidates were evaluated on ALL cases and passed.
    expect(run.variants).toHaveLength(2);
    for (const v of run.variants) {
      expect(v.cases).toHaveLength(6);
      expect(v.avgScore).toBeCloseTo(0.9);
    }
    // Per-case Pareto front: every case's best score is the candidates' 0.9,
    // so both candidates are on every case's front (the baseline is not).
    const front = run.reflectivePareto;
    if (front === undefined) throw new Error("expected reflectivePareto");
    expect(Object.keys(front)).toHaveLength(6);
    for (const members of Object.values(front)) {
      expect(members).toEqual(["cite-sources", "verify-first"]);
    }
    // Tie on front count → tie-break by avg score → first candidate.
    expect(run.reflectiveParetoWinner).toBe("cite-sources");
    expect(run.variants[0]?.paretoCases).toHaveLength(6);
    // Without autoPromote nothing is published — the flow stays as it was.
    const record = await flowStore.get("test-flow");
    expect(record?.published?.nodes[0]?.systemPrompt).toBe(
      "Answer the question.",
    );
  });

  test("the reflection prompt contains the failed cases and trace digests when a trace store is wired", async () => {
    const flowStore = await makeStore();
    const { model, prompts } = makeModel(REFLECTIVE_RESPONSE);
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: variantAwareExecutor,
      judge: failingJudge,
      generatorModel: model,
      debugTraceStore: makeTraceStore(snapshots.map((s) => s.executionId)),
    });

    const run = await optimizer.run({
      flowId: "test-flow",
      strategy: "reflective",
      minSamples: 5,
      variantCount: 1,
    });
    expect(run.status).toBe("done");

    // Exactly one generation call; it carries the failed-case block.
    expect(prompts).toHaveLength(1);
    const sent = prompts[0] ?? "";
    expect(sent).toContain("Failed cases from production evaluation");
    expect(sent).toContain("Question 0");
    expect(sent).toContain("The answer is 42.");
    expect(sent).toContain("Trace digest");
    expect(sent).toContain("responder");
  });

  test("a failed reflection falls back to the default generator instead of failing the run", async () => {
    const flowStore = await makeStore();
    // Missing `diagnosis` → the reflective schema rejects it; the classic
    // variants schema (variants only) still parses.
    const { model } = makeModel({
      variants: [
        {
          label: "classic-fallback",
          systemPrompt: "An improved classic fallback prompt for answers.",
          reasoning: "fallback",
        },
      ],
    });
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: variantAwareExecutor,
      judge: failingJudge,
      generatorModel: model,
    });

    const run = await optimizer.run({
      flowId: "test-flow",
      strategy: "reflective",
      minSamples: 5,
      variantCount: 1,
    });

    expect(run.status).toBe("done");
    expect(run.reflectiveDiagnosis).toBeUndefined();
    expect(run.variants).toHaveLength(1);
    expect(run.variants[0]?.label).toBe("classic-fallback");
    // The Pareto pass still ran over the fallback candidates.
    expect(run.reflectivePareto).toBeDefined();
  });

  test("a default run gains no reflective fields (behaviour unchanged)", async () => {
    const flowStore = await makeStore();
    const { model } = makeModel({
      variants: [
        {
          label: "plain",
          systemPrompt: "A plain improved prompt without reflection.",
          reasoning: "default path",
        },
      ],
    });
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: variantAwareExecutor,
      judge: failingJudge,
      generatorModel: model,
    });

    const run = await optimizer.run({
      flowId: "test-flow",
      minSamples: 5,
      variantCount: 1,
    });

    expect(run.status).toBe("done");
    expect(run.reflectiveDiagnosis).toBeUndefined();
    expect(run.reflectivePareto).toBeUndefined();
    expect(run.reflectiveParetoWinner).toBeUndefined();
    expect(run.variants[0]?.paretoCases).toBeUndefined();
  });

  test("reflective + autoPromote still goes through the existing promotion path", async () => {
    const flowStore = await makeStore();
    const { model } = makeModel(REFLECTIVE_RESPONSE);
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: variantAwareExecutor,
      judge: failingJudge,
      generatorModel: model,
    });

    acceptCandidates(optimizer);
    const run = await optimizer.run({
      flowId: "test-flow",
      strategy: "reflective",
      minSamples: 5,
      variantCount: 2,
      autoPromote: true,
      minScoreImprovement: 0.05,
    });

    expect(run.status).toBe("done");
    expect(run.candidateVariant).toBeDefined();
    const promoted = run.variants.find(
      (v) => v.label === run.candidateVariant,
    );
    if (promoted === undefined) throw new Error("promoted variant missing");
    const staged = await stagedCandidate(flowStore, run);
    expect(staged.nodes[0]?.systemPrompt).toBe(promoted.systemPrompt);
  });
});

describe("computeParetoFront (T6.1, pure)", () => {
  const bc = (
    caseId: string,
    score: number | undefined,
  ): OptimizerCaseResult => ({
    caseId,
    userPrompt: `q ${caseId}`,
    responseText: "base",
    ...(score !== undefined ? { score } : {}),
    passed: (score ?? 0) >= 0.7,
  });
  const vr = (
    label: string,
    scores: Record<string, number>,
  ): VariantEvalResult => ({
    label,
    systemPrompt: `p ${label}`,
    avgScore:
      Object.values(scores).reduce((a, b) => a + b, 0) /
      Math.max(1, Object.keys(scores).length),
    passRate: 1,
    avgLatencyMs: 1,
    totalCost: 0,
    cases: Object.entries(scores).map(([caseId, score]) => ({
      caseId,
      userPrompt: `q ${caseId}`,
      responseText: label,
      score,
      passed: score >= 0.7,
    })),
  });

  test("no single candidate dominates: the front is per case", () => {
    const baseline = [bc("c1", 0.5), bc("c2", 0.5)];
    const variants = [
      vr("a", { c1: 0.9, c2: 0.4 }),
      vr("b", { c1: 0.4, c2: 0.9 }),
    ];
    const { front, byVariant, winner } = computeParetoFront(baseline, variants);
    expect(front["c1"]).toEqual(["a"]);
    expect(front["c2"]).toEqual(["b"]);
    expect(byVariant.get("a")).toEqual(["c1"]);
    expect(byVariant.get("b")).toEqual(["c2"]);
    // Tie on front count → avg-score tie-break → equal here → first inserted.
    expect(winner === "a" || winner === "b").toBe(true);
  });

  test("ties include every participant, including the baseline", () => {
    const baseline = [bc("c1", 0.8)];
    const variants = [vr("a", { c1: 0.8 })];
    const { front } = computeParetoFront(baseline, variants);
    expect(front["c1"]).toEqual(["baseline", "a"]);
  });

  test("cases nobody scored are omitted; errored variants are excluded", () => {
    const baseline = [bc("c1", undefined), bc("c2", 0.3), bc("c3", 0.2)];
    const errored: VariantEvalResult = {
      ...vr("broken", { c2: 1 }),
      error: "boom",
    };
    const { front, winner } = computeParetoFront(baseline, [
      vr("a", { c1: 0.6, c3: 0.6 }),
      errored,
    ]);
    // c1 has no baseline score but variant a scored it → it is on the front.
    expect(front["c1"]).toEqual(["a"]);
    // c2: only the errored variant scored it → excluded, baseline 0.3 stands.
    expect(front["c2"]).toEqual(["baseline"]);
    expect(front["c3"]).toEqual(["a"]);
    expect(winner).toBe("a");
  });
});

describe("renderFailedCases (T6.1, pure)", () => {
  test("renders user prompt, answer, error, and trace digest; caps the list", () => {
    const cases: ReflectiveFailedCase[] = [
      {
        userPrompt: "Was kostet das?",
        responseText: "Keine Angabe",
        error: "judge error: timeout",
        traceDigest: "### Node 1: responder [llm] — ok",
      },
    ];
    for (let i = 0; i < 10; i++)
      cases.push({ userPrompt: `q${i}`, responseText: `a${i}` });
    const out = renderFailedCases(cases, 8);
    expect(out).toContain("Was kostet das?");
    expect(out).toContain("judge error: timeout");
    expect(out).toContain("Trace digest:");
    expect(out).toContain("3 more failed cases omitted");
    expect(out).not.toContain("q9");
  });

  test("an empty failure list still produces usable reflection input", () => {
    expect(renderFailedCases([], 8)).toContain("no failed cases available");
  });
});
