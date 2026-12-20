// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Integration tests for the bounded field search (T6.2) inside the flow
 * optimizer — `fieldSearch: true` in `src/graph/flow-optimizer.ts`.
 *
 * The generator model is a fake that THROWS when called: a field-search run
 * must plan and evaluate candidates without any LLM call. The executor and
 * judge are fakes; the flow store is the in-memory implementation, so the
 * acceptance criterion (a run against a flow produces a valid draft while the
 * original stays unchanged) is checked against the real store semantics.
 */

import { describe, test, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { LanguageModel } from "ai";
import { createFlowOptimizer } from "../flow-optimizer.js";
import { InMemoryFlowStore } from "../flow-store.js";
import { validateFlow } from "../flow-validator.js";
import { resolveFlowFile } from "../flow-parser/loader.js";
import { InMemoryDebugTraceStore } from "../../monitoring/debug-trace-store.js";
import type { ReplayStore, ExecutionSnapshot } from "../replay.js";
import type { FlowExecutor, Judge } from "../../eval/eval-runner.js";
import type { FlowDefinition } from "../../types/flow.js";
import type {
  DebugNodeDiagnostic,
  DebugNodeTrace,
  DebugTrace,
} from "../../types/debug-trace.js";

/** Flow with two whitelisted fields SET, plus one unset field and a
 * non-whitelisted knob that must never be touched. */
const BASE_FLOW: FlowDefinition = {
  id: "tuned-flow",
  name: "Tuned Flow",
  nodes: [
    {
      id: "responder",
      type: "llm",
      label: "Responder",
      systemPrompt: "Answer the question.",
      config: { maxToolSteps: 4, temperature: 0.3 },
    },
    {
      id: "search",
      type: "retrieval",
      label: "Search",
      config: { topK: 4 },
    },
  ],
  edges: [{ source: "responder", target: "search" }],
};

function makeSnapshot(i: number): ExecutionSnapshot {
  return {
    executionId: `exec-${i}`,
    flowId: "tuned-flow",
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

/** Baseline answers score low, "improved" variant answers score high. */
const failingJudge: Judge = async ({ response }) =>
  response.includes("improved")
    ? { score: 0.9, reasoning: "better" }
    : { score: 0.2, reasoning: "worse" };

/** Executor where nothing improves — used for the no-winner test. */
const flatExecutor: FlowExecutor = async () => ({
  text: "The answer is 42.",
  cost: 0.0001,
});

/**
 * Executor for the winner tests: a variant echoes its own flow id, so the
 * judge can tell WHICH field value ran. The baseline answers plainly.
 */
const echoingExecutor: FlowExecutor = async (flowId) => ({
  text: flowId.includes("@variant/") ? flowId : "The answer is 42.",
  cost: 0.0001,
});

/**
 * Judge for the winner tests: only the candidate carrying `topK: 8` on the
 * retrieval node (label `f-search-topK-8`) clears the bar — every other grid
 * point stays below the baseline improvement threshold.
 */
function judgePicking(winnerLabel: string): Judge {
  return async ({ response }) => {
    if (response.includes(winnerLabel)) {
      return { score: 0.9, reasoning: "winning field value" };
    }
    if (response.includes("@variant/")) {
      return { score: 0.3, reasoning: "wrong field value" };
    }
    return { score: 0.2, reasoning: "baseline" };
  };
}

/** Generator model that must NEVER be called by a field-search run. */
const forbiddenModel = {
  specificationVersion: "v3",
  provider: "fake",
  modelId: "must-not-be-called",
  doGenerate: async () => {
    throw new Error("field search must not call the generator LLM");
  },
  doStream: async () => {
    throw new Error("field search must not call the generator LLM");
  },
} as unknown as LanguageModel;

async function makeStore(): Promise<InMemoryFlowStore> {
  const flowStore = new InMemoryFlowStore();
  await flowStore.saveDraft("tuned-flow", BASE_FLOW, "test");
  await flowStore.publish("tuned-flow", "test");
  return flowStore;
}

const snapshots = Array.from({ length: 6 }, (_, i) => makeSnapshot(i));

const plainSnapshots = Array.from({ length: 6 }, (_, i) => ({
  ...makeSnapshot(i),
  flowId: "plain-flow",
}));

describe("FlowOptimizer — bounded field search (T6.2)", () => {
  test("a field-search run evaluates grid candidates without any LLM call", async () => {
    const flowStore = await makeStore();
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: flatExecutor,
      judge: failingJudge,
      generatorModel: forbiddenModel,
    });

    const run = await optimizer.run({
      flowId: "tuned-flow",
      fieldSearch: true,
      fieldSearchMaxCandidates: 4,
      minSamples: 5,
    });

    expect(run.status).toBe("done");
    // Candidates come from the grid, not the LLM — labels are the field
    // search's `f-<node>-<field>-<value>` scheme.
    expect(run.variants.length).toBeGreaterThan(0);
    expect(run.variants.length).toBeLessThanOrEqual(4);
    for (const v of run.variants) {
      expect(v.label).toMatch(/^f-(responder-maxToolSteps|search-topK)-\d+$/);
      expect(v.edit?.nodes?.[0]?.configPatch).toBeDefined();
    }
    // Both optimizable fields contribute before any contributes twice
    // (round-robin budget), and each candidate changes exactly one field.
    const fields = run.variants.map((v) =>
      v.label.startsWith("f-responder-") ? "maxToolSteps" : "topK",
    );
    expect(fields).toEqual(["maxToolSteps", "topK", "maxToolSteps", "topK"]);
    for (const v of run.variants) {
      const patch = v.edit?.nodes?.[0]?.configPatch;
      if (patch === undefined) throw new Error("expected a config patch");
      expect(Object.keys(patch)).toHaveLength(1);
    }
    // Nothing cleared the improvement bar (executor never wins) → no patch.
    expect(run.fieldPatches).toBeUndefined();
    expect(run.fieldSearchWinner).toBeUndefined();
    // The published flow is untouched.
    const record = await flowStore.get("tuned-flow");
    expect(record?.published).toEqual(BASE_FLOW);
  });

  test("the winning candidate is recorded as a metadata.$include.patches patch", async () => {
    const flowStore = await makeStore();
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: echoingExecutor,
      judge: judgePicking("f-search-topK-8"),
      generatorModel: forbiddenModel,
    });

    const run = await optimizer.run({
      flowId: "tuned-flow",
      fieldSearch: true,
      fieldSearchMaxCandidates: 24,
      minSamples: 5,
    });

    expect(run.status).toBe("done");
    expect(run.fieldSearchWinner).toBe("f-search-topK-8");
    // Patch format: { <nodeId>: <partial node> } — exactly what
    // metadata.$include.patches accepts in a flow file.
    expect(run.fieldPatches).toEqual({ search: { config: { topK: 8 } } });
    // Still no promotion without autoPromote, and the original is unchanged.
    const record = await flowStore.get("tuned-flow");
    expect(record?.published).toEqual(BASE_FLOW);
  });

  test("AK: autoPromote publishes a valid draft; the original flow stays unchanged", async () => {
    const flowStore = await makeStore();
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: echoingExecutor,
      judge: judgePicking("f-search-topK-8"),
      generatorModel: forbiddenModel,
    });

    const run = await optimizer.run({
      flowId: "tuned-flow",
      fieldSearch: true,
      fieldSearchMaxCandidates: 24,
      minSamples: 5,
      autoPromote: true,
    });

    expect(run.status).toBe("done");
    expect(run.promotedVariant).toBe("f-search-topK-8");
    const record = await flowStore.get("tuned-flow");
    const published = record?.published;
    if (published == null) throw new Error("expected a published flow");
    // The promoted flow validates and carries the winning field value —
    // while everything else (ids, prompts, the non-whitelisted temperature)
    // is exactly as before.
    expect(validateFlow(published).valid).toBe(true);
    expect(published.id).toBe("tuned-flow");
    const search = published.nodes.find((n) => n.id === "search");
    expect(search?.config?.["topK"]).toBe(8);
    const responder = published.nodes.find((n) => n.id === "responder");
    expect(responder?.config?.["temperature"]).toBe(0.3);
    expect(responder?.systemPrompt).toBe("Answer the question.");
    // The draft history still contains the untouched original as its base.
    expect(BASE_FLOW.nodes[1]?.config?.["topK"]).toBe(4);
  });

  test("AK: a run against a cookbook flow with a mock model produces a valid draft; the original file stays unchanged", async () => {
    const file = path.join(
      import.meta.dir,
      "..",
      "..",
      "..",
      "..",
      "..",
      "deploy",
      "examples",
      "flows",
      "cookbook",
      "05-tool-loop-budget.yaml",
    );
    const originalText = fs.readFileSync(file, "utf8");
    // The real cookbook flow, loaded the way the runtime loads it (includes,
    // variables, model shortcuts resolved). It sets maxToolSteps,
    // toolResultBudget.* and toolLoopGuard.churn* — all whitelisted.
    const cookbookFlow = resolveFlowFile(file);
    expect(cookbookFlow.id).toBe("cb-tool-loop-budget");
    const flowStore = new InMemoryFlowStore();
    await flowStore.saveDraft(cookbookFlow.id, cookbookFlow, "test");
    await flowStore.publish(cookbookFlow.id, "test");
    const cookbookSnapshots = Array.from({ length: 6 }, (_, i) => ({
      ...makeSnapshot(i),
      flowId: cookbookFlow.id,
    }));
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(cookbookSnapshots),
      flowStore,
      executor: echoingExecutor,
      judge: judgePicking("f-research-maxToolSteps-16"),
      generatorModel: forbiddenModel,
    });

    const run = await optimizer.run({
      flowId: cookbookFlow.id,
      fieldSearch: true,
      fieldSearchMaxCandidates: 24,
      minSamples: 5,
      autoPromote: true,
    });

    expect(run.status).toBe("done");
    expect(run.fieldSearchWinner).toBe("f-research-maxToolSteps-16");
    expect(run.fieldPatches).toEqual({
      research: { config: { maxToolSteps: 16 } },
    });
    expect(run.promotedVariant).toBe("f-research-maxToolSteps-16");
    const record = await flowStore.get(cookbookFlow.id);
    const published = record?.published;
    if (published == null) throw new Error("expected a published flow");
    // The draft is a valid flow carrying the winning value — every other
    // knob (budgets, churn guard, prompts, tools) is untouched.
    expect(validateFlow(published).valid).toBe(true);
    expect(published.id).toBe("cb-tool-loop-budget");
    const research = published.nodes.find((n) => n.id === "research");
    expect(research?.config?.["maxToolSteps"]).toBe(16);
    expect(research?.config?.["toolResultBudget"]).toEqual({
      perResultChars: 4000,
      perTurnChars: 12000,
    });
    expect(research?.config?.["toolLoopGuard"]).toMatchObject({
      churnWarnAt: 3,
      churnBlockAt: 5,
    });
    // The original flow file on disk was not written to.
    expect(fs.readFileSync(file, "utf8")).toBe(originalText);
  });

  test("a flow without any set whitelisted field is skipped with a hint", async () => {
    const flowStore = new InMemoryFlowStore();
    const plain: FlowDefinition = {
      id: "plain-flow",
      name: "Plain",
      nodes: [{ id: "responder", type: "llm", systemPrompt: "Answer." }],
      edges: [],
    };
    await flowStore.saveDraft("plain-flow", plain, "test");
    await flowStore.publish("plain-flow", "test");
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(plainSnapshots),
      flowStore,
      executor: flatExecutor,
      judge: failingJudge,
      generatorModel: forbiddenModel,
    });

    const run = await optimizer.run({
      flowId: "plain-flow",
      fieldSearch: true,
      minSamples: 5,
    });
    // No target node needed for field search, but nothing is optimizable →
    // skipped with the whitelist hint (not the target-node hint).
    expect(run.status).toBe("skipped");
    expect(run.error).toContain("whitelisted field");
  });
});

describe("FlowOptimizer — compound candidates (WS-26, T04)", () => {
  /** Judge: the compound wins big, every single-field candidate improves a
   * little over the baseline, the baseline stays low. */
  const judgeCompoundWins: Judge = async ({ response }) => {
    if (response.includes("c-responder+search")) {
      return { score: 0.9, reasoning: "compound wins" };
    }
    if (response.includes("@variant/")) {
      return { score: 0.3, reasoning: "single improves a little" };
    }
    return { score: 0.2, reasoning: "baseline" };
  };

  test("compound winner spans both nodes and stays inside the budget", async () => {
    const flowStore = await makeStore();
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: echoingExecutor,
      judge: judgeCompoundWins,
      generatorModel: forbiddenModel,
    });

    const run = await optimizer.run({
      flowId: "tuned-flow",
      fieldSearch: true,
      compound: { maxFields: 2 },
      fieldSearchMaxCandidates: 6,
      minSamples: 5,
    });

    expect(run.status).toBe("done");
    // Singles + compounds together never exceed the total budget.
    expect(run.variants.length).toBeLessThanOrEqual(6);
    const compound = run.variants.find((v) => v.label.startsWith("c-"));
    if (compound === undefined) throw new Error("expected a compound candidate");
    expect(compound.label).toBe("c-responder+search");
    // The compound edit touches exactly the two nodes, one whitelisted field each.
    const touched = (compound.edit?.nodes ?? []).map((n) => n.nodeId).sort();
    expect(touched).toEqual(["responder", "search"]);
    // Winner + patch: one metadata.$include.patches value spanning both nodes.
    expect(run.fieldSearchWinner).toBe("c-responder+search");
    expect(run.fieldPatches).toEqual({
      responder: { config: { maxToolSteps: 2 } },
      search: { config: { topK: 2 } },
    });
    // No field outside the whitelist entered any candidate (single or compound).
    const whitelist = new Set([
      "maxToolSteps",
      "toolResultBudget",
      "toolLoopGuard",
      "historyCompression",
      "topK",
    ]);
    for (const v of run.variants) {
      for (const nodeEdit of v.edit?.nodes ?? []) {
        for (const key of Object.keys(nodeEdit.configPatch ?? {})) {
          expect(whitelist.has(key)).toBe(true);
        }
      }
    }
  });

  test("the compound budget is respected: singles + compounds ≤ max", async () => {
    const flowStore = await makeStore();
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: echoingExecutor,
      judge: judgeCompoundWins,
      generatorModel: forbiddenModel,
    });

    const run = await optimizer.run({
      flowId: "tuned-flow",
      fieldSearch: true,
      compound: { maxFields: 3 },
      fieldSearchMaxCandidates: 4,
      minSamples: 5,
    });

    expect(run.status).toBe("done");
    expect(run.variants.length).toBeLessThanOrEqual(4);
    // With a budget of 4, two singles leave room for the two-node compound.
    expect(run.variants.some((v) => v.label.startsWith("c-"))).toBe(true);
  });

  test("a budget fully spent on singles produces no compound", async () => {
    const flowStore = await makeStore();
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: echoingExecutor,
      judge: judgeCompoundWins,
      generatorModel: forbiddenModel,
    });

    const run = await optimizer.run({
      flowId: "tuned-flow",
      fieldSearch: true,
      compound: { maxFields: 2 },
      fieldSearchMaxCandidates: 2,
      minSamples: 5,
    });

    expect(run.status).toBe("done");
    expect(run.variants.length).toBeLessThanOrEqual(2);
    // No evaluation budget left after the singles → no compound candidate.
    expect(run.variants.some((v) => v.label.startsWith("c-"))).toBe(false);
  });

  test("compound is off by default — no multi-node candidate appears", async () => {
    const flowStore = await makeStore();
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: echoingExecutor,
      judge: judgeCompoundWins,
      generatorModel: forbiddenModel,
    });

    const run = await optimizer.run({
      flowId: "tuned-flow",
      fieldSearch: true,
      fieldSearchMaxCandidates: 6,
      minSamples: 5,
    });

    expect(run.status).toBe("done");
    expect(run.variants.some((v) => v.label.startsWith("c-"))).toBe(false);
  });

  test("a flow with only one optimizable node yields no compound", async () => {
    const flowStore = new InMemoryFlowStore();
    const singleNode: FlowDefinition = {
      id: "one-node",
      name: "One Node",
      nodes: [
        {
          id: "responder",
          type: "llm",
          systemPrompt: "Answer.",
          config: { maxToolSteps: 4 },
        },
      ],
      edges: [],
    };
    await flowStore.saveDraft("one-node", singleNode, "test");
    await flowStore.publish("one-node", "test");
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(
        snapshots.map((s) => ({ ...s, flowId: "one-node" })),
      ),
      flowStore,
      executor: echoingExecutor,
      judge: judgeCompoundWins,
      generatorModel: forbiddenModel,
    });

    const run = await optimizer.run({
      flowId: "one-node",
      fieldSearch: true,
      compound: { maxFields: 3 },
      fieldSearchMaxCandidates: 6,
      minSamples: 5,
    });

    expect(run.status).toBe("done");
    // Only one node has a whitelisted field → nothing to combine.
    expect(run.variants.some((v) => v.label.startsWith("c-"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Attribution steering (WS-26, T05)
// ---------------------------------------------------------------------------

function steerDiagnostic(code: string): DebugNodeDiagnostic {
  return { at: "2026-12-20T10:00:01.000Z", level: "warn", code, message: code };
}

function steerNode(overrides: Partial<DebugNodeTrace> = {}): DebugNodeTrace {
  return {
    node_id: "responder",
    node_type: "llm",
    status: "completed",
    started_at: "2026-12-20T10:00:00.000Z",
    finished_at: "2026-12-20T10:00:02.000Z",
    latency_ms: 2000,
    tool_calls: [],
    ...overrides,
  };
}

let steerSeq = 0;
function steerTrace(overrides: Partial<DebugTrace> = {}): DebugTrace {
  steerSeq += 1;
  return {
    execution_id: `steer-${steerSeq}`,
    flow_id: "tuned-flow",
    status: "error",
    started_at: "2026-12-20T10:00:00.000Z",
    finished_at: "2026-12-20T10:00:04.000Z",
    context: {},
    input_messages: [{ role: "user", content: "question" }],
    nodes: [steerNode()],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    errors: [],
    ...overrides,
  };
}

function loopTraceStore(count: number): InMemoryDebugTraceStore {
  const store = new InMemoryDebugTraceStore();
  for (let i = 0; i < count; i++) {
    store.startTrace(
      steerTrace({ nodes: [steerNode({ diagnostics: [steerDiagnostic("tool_loop_blocked")] })] }),
    );
  }
  return store;
}

describe("FlowOptimizer — attribution steering (WS-26, T05)", () => {
  test("dominant tool_loop restricts the grid to the mapped fields", async () => {
    const flowStore = await makeStore();
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: echoingExecutor,
      judge: judgePicking("f-responder-maxToolSteps-8"),
      generatorModel: forbiddenModel,
      debugTraceStore: loopTraceStore(3),
    });

    const run = await optimizer.run({
      flowId: "tuned-flow",
      fieldSearch: true,
      targetFromAttribution: true,
      fieldSearchMaxCandidates: 24,
      minSamples: 5,
    });

    expect(run.status).toBe("done");
    // tool_loop maps to the churn knobs + maxToolSteps; only maxToolSteps is
    // set on this flow, so topK candidates must not appear at all.
    expect(run.variants.length).toBeGreaterThan(0);
    for (const v of run.variants) {
      expect(v.label).toMatch(/^f-responder-maxToolSteps-\d+$/);
    }
    // The steering actually applied is recorded on the run.
    expect(run.attributionSteering).toEqual({
      class: "tool_loop",
      fieldKeys: [
        "toolLoopGuard.churnWarnAt",
        "toolLoopGuard.churnBlockAt",
        "maxToolSteps",
      ],
      executions: 3,
    });
    // The winner flows through the existing field-search machinery.
    expect(run.fieldSearchWinner).toBe("f-responder-maxToolSteps-8");
    expect(run.fieldPatches).toEqual({ responder: { config: { maxToolSteps: 8 } } });
  });

  test("no traces in the window → behaves exactly like an unsteered run", async () => {
    const flowStore = await makeStore();
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: flatExecutor,
      judge: failingJudge,
      generatorModel: forbiddenModel,
      debugTraceStore: new InMemoryDebugTraceStore(),
    });

    const run = await optimizer.run({
      flowId: "tuned-flow",
      fieldSearch: true,
      targetFromAttribution: true,
      fieldSearchMaxCandidates: 4,
      minSamples: 5,
    });

    expect(run.status).toBe("done");
    // Unrestricted round-robin over both fields — same as the T6.2 baseline.
    const fields = run.variants.map((v) =>
      v.label.startsWith("f-responder-") ? "maxToolSteps" : "topK",
    );
    expect(fields).toEqual(["maxToolSteps", "topK", "maxToolSteps", "topK"]);
    expect(run.attributionSteering).toBeUndefined();
  });

  test("dominant class without a field mapping → unrestricted, nothing recorded", async () => {
    const flowStore = await makeStore();
    const store = new InMemoryDebugTraceStore();
    for (let i = 0; i < 3; i++) {
      store.startTrace(
        steerTrace({
          nodes: [steerNode({ diagnostics: [steerDiagnostic("tool_denied_by_policy")] })],
        }),
      );
    }
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: flatExecutor,
      judge: failingJudge,
      generatorModel: forbiddenModel,
      debugTraceStore: store,
    });

    const run = await optimizer.run({
      flowId: "tuned-flow",
      fieldSearch: true,
      targetFromAttribution: true,
      fieldSearchMaxCandidates: 4,
      minSamples: 5,
    });

    expect(run.status).toBe("done");
    // policy_block is not a knob problem — the grid stays unrestricted.
    const fields = run.variants.map((v) =>
      v.label.startsWith("f-responder-") ? "maxToolSteps" : "topK",
    );
    expect(fields).toEqual(["maxToolSteps", "topK", "maxToolSteps", "topK"]);
    expect(run.attributionSteering).toBeUndefined();
  });

  test("without a debug trace store the search stays unrestricted", async () => {
    const flowStore = await makeStore();
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: flatExecutor,
      judge: failingJudge,
      generatorModel: forbiddenModel,
    });

    const run = await optimizer.run({
      flowId: "tuned-flow",
      fieldSearch: true,
      targetFromAttribution: true,
      fieldSearchMaxCandidates: 4,
      minSamples: 5,
    });

    expect(run.status).toBe("done");
    expect(run.variants.some((v) => v.label.startsWith("f-search-topK-"))).toBe(true);
    expect(run.attributionSteering).toBeUndefined();
  });

  test("steering off by default — traces alone do not restrict anything", async () => {
    const flowStore = await makeStore();
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(snapshots),
      flowStore,
      executor: flatExecutor,
      judge: failingJudge,
      generatorModel: forbiddenModel,
      debugTraceStore: loopTraceStore(3),
    });

    const run = await optimizer.run({
      flowId: "tuned-flow",
      fieldSearch: true,
      fieldSearchMaxCandidates: 4,
      minSamples: 5,
    });

    expect(run.status).toBe("done");
    // tool_loop traces exist, but without targetFromAttribution the grid is
    // the classic unrestricted one.
    expect(run.variants.some((v) => v.label.startsWith("f-search-topK-"))).toBe(true);
    expect(run.attributionSteering).toBeUndefined();
  });
});
