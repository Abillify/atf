// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * End-to-end CI test for the WS-26 release loop (ADR 0012, amendment):
 * a complete optimizer run with `objectives` AND `compound` runs through
 * the real components — optimizer → release gate → canary registrar — and
 * ends with a signed release receipt plus a canary entry referencing it.
 *
 * Everything model-side is mocked (WS26-T10): the judge is a fake scoring
 * the compound candidate, the generator model is a fake that throws when
 * called (a field-search + compound run must not need an LLM), and the
 * executor returns deterministic per-candidate cost/latency. The flow
 * store, the release gate, the receipt signing and the canary manager are
 * the real implementations; the only filesystem I/O is a temp directory.
 *
 * The chain asserted:
 *   1. the compound candidate wins the knee point and is auto-promoted;
 *   2. the release gate passes the flow's bench file and persists a
 *      verifiable signed receipt carrying the winner's objective vector;
 *   3. the registrar writes the `canary.yaml` entry with that receipt id
 *      and the real `CanaryManager` hot-reloads it.
 */

import { describe, test, expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import type { LanguageModel } from "ai";
import { createFlowOptimizer } from "../../graph/flow-optimizer.js";
import { InMemoryFlowStore } from "../../graph/flow-store.js";
import { createCanaryManager } from "../../graph/canary.js";
import type { ReplayStore, ExecutionSnapshot } from "../../graph/replay.js";
import type { FlowExecutor, Judge } from "../../eval/eval-runner.js";
import {
  FlowReleaseReceiptSchema,
  verifyReleaseReceiptSignature,
} from "../../eval/flow-release.js";
import type { FlowDefinition } from "../../types/flow.js";
import { parseEvidenceSigningKey } from "../../observability/evidence-key.js";
import {
  createCanaryReleaseGate,
  releaseReceiptFileName,
} from "../canary-release-gate.js";
import { createCanaryFileRegistrar } from "../canary-registrar.js";

// ---------------------------------------------------------------------------
// Fixtures (mock judge + mock model + deterministic executor)
// ---------------------------------------------------------------------------

const FLOW_ID = "tuned-flow";

/** Two optimizable nodes (both whitelisted fields SET); the compound
 * candidate spans them. `metadata.version` lets the gate sign a receipt. */
const BASE_FLOW: FlowDefinition = {
  id: FLOW_ID,
  name: "Tuned Flow",
  metadata: { version: "1.0.0" },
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
    flowId: FLOW_ID,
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
 * Mock executor with deterministic per-candidate cost/latency: the compound
 * (`c-…`) is cheaper AND faster than the baseline, plain field singles match
 * it. The baseline answers with the fixed text the bench case asserts.
 */
const executor: FlowExecutor = async (flowId) => {
  if (flowId.includes("@variant/c-")) {
    return { text: flowId, cost: 0.002, latencyMs: 200 };
  }
  if (flowId.includes("@variant/")) {
    return { text: flowId, cost: 0.01, latencyMs: 1000 };
  }
  return { text: "The answer is 42.", cost: 0.01, latencyMs: 1000 };
};

/** Mock judge: the compound wins, singles improve a little over baseline. */
const judge: Judge = async ({ response }) => {
  if (response.includes("c-responder+search")) {
    return { score: 0.9, reasoning: "compound wins" };
  }
  if (response.includes("@variant/")) {
    return { score: 0.3, reasoning: "single improves a little" };
  }
  return { score: 0.2, reasoning: "baseline" };
};

/** Mock model that must NEVER be called: field search plans without an LLM. */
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

const key = parseEvidenceSigningKey(Buffer.alloc(32, 7).toString("base64"));
if (key === undefined) throw new Error("fixture signing key missing");

/** Temp flows dir with a passing bench file for {@link FLOW_ID}. */
function makeFlowsDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atf-ws26-loop-"));
  fs.mkdirSync(path.join(dir, "bench"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "bench", `${FLOW_ID}.bench.yaml`),
    [
      "version: 1",
      `flow: ${FLOW_ID}`,
      "cases:",
      "  - id: answer",
      "    messages:",
      "      - role: user",
      "        content: What is the answer?",
      "    assert:",
      "      - type: contains",
      "        value: '42'",
      "thresholds:",
      "  passRate: 1",
      "",
    ].join("\n"),
    "utf-8",
  );
  return dir;
}

// ---------------------------------------------------------------------------
// The full loop
// ---------------------------------------------------------------------------

describe("WS-26 release loop — optimizer (objectives + compound) → receipt → canary", () => {
  test("a complete run ends with a signed receipt and a canary entry", async () => {
    const flowsDir = makeFlowsDir();
    const flowStore = new InMemoryFlowStore();
    await flowStore.saveDraft(FLOW_ID, BASE_FLOW, "test");
    await flowStore.publish(FLOW_ID, "test");

    // 1. Optimizer run: multi-objective selection over compound + singles.
    const optimizer = createFlowOptimizer({
      replayStore: makeReplayStore(Array.from({ length: 6 }, (_, i) => makeSnapshot(i))),
      flowStore,
      executor,
      judge,
      generatorModel: forbiddenModel,
    });
    const run = await optimizer.run({
      flowId: FLOW_ID,
      minSamples: 5,
      autoPromote: true,
      fieldSearch: true,
      compound: { maxFields: 2 },
      fieldSearchMaxCandidates: 6,
      objectives: ["quality", "cost", "latency"],
    });

    expect(run.status).toBe("done");
    // The compound dominates the front (best quality, lowest cost/latency)
    // and the knee-point promotion follows it onto version 2.
    expect(run.promotedVariant).toBe("c-responder+search");
    const candidateVersion = run.promotedVersion;
    if (candidateVersion === undefined) {
      throw new Error("expected the winner to be auto-promoted");
    }
    expect(candidateVersion).toBe(2);
    expect(run.fieldSearchWinner).toBe("c-responder+search");
    if (run.paretoTable === undefined || run.objectiveFront === undefined) {
      throw new Error("expected a Pareto table and front on a multi-objective run");
    }
    expect(run.paretoTable[0]?.candidate).toBe("baseline");
    expect(run.paretoTable[0]?.dominated).toBe(true);
    const compoundRow = run.paretoTable.find((r) => r.candidate === "c-responder+search");
    if (compoundRow === undefined) throw new Error("compound missing from the table");
    expect(compoundRow.dominated).toBe(false);
    expect(compoundRow.quality).toBeCloseTo(0.9, 10);
    expect(compoundRow.cost).toBeCloseTo(0.002, 10);
    expect(compoundRow.latencyP95).toBe(200);
    expect(run.objectiveFront.map((f) => f.label)).toEqual(["c-responder+search"]);

    // 2. Release gate: bench pass → signed receipt persisted on disk.
    const gate = createCanaryReleaseGate({
      flowsDir,
      flowStore,
      executor,
      evidenceKey: key,
    });
    const outcome = await gate({
      flowId: FLOW_ID,
      candidateVersion,
      optimizerRun: run,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const receiptFile = path.join(
      flowsDir,
      "receipts",
      releaseReceiptFileName(FLOW_ID, 2),
    );
    const receipt = FlowReleaseReceiptSchema.parse(
      JSON.parse(fs.readFileSync(receiptFile, "utf-8")),
    );
    expect(receipt.receiptId).toBe(outcome.receiptId);
    expect(receipt.flowId).toBe(FLOW_ID);
    expect(receipt.flowVersion).toBe("1.0.0");
    // The receipt carries the winner's objective vector and the field patch.
    const frontVector = run.objectiveFront.find(
      (f) => f.label === run.promotedVariant,
    )?.vector;
    if (frontVector === undefined) throw new Error("front vector missing");
    expect(receipt.objectiveVector).toEqual(frontVector);
    expect(Object.keys(receipt.patch ?? {}).sort()).toEqual(["responder", "search"]);
    // The parent revision (v1) is bound into the receipt.
    expect(receipt.parentDigest).toBeDefined();
    expect(receipt.signature.alg).toBe("EdDSA");
    expect(verifyReleaseReceiptSignature(receipt, key.publicKeyRaw)).toBe(true);

    // 3. Canary registration referencing the receipt, hot-reloaded live.
    const canaryManager = createCanaryManager(flowsDir);
    expect(canaryManager.enabled).toBe(false);
    const registrar = createCanaryFileRegistrar(flowsDir, canaryManager);
    await registrar({
      flowId: FLOW_ID,
      candidateVersion,
      trafficPercent: 10,
      receiptId: outcome.receiptId,
    });

    const policy = parseYaml(
      fs.readFileSync(path.join(flowsDir, "canary.yaml"), "utf-8"),
    ) as { deployments: Record<string, unknown>[] };
    expect(policy.deployments).toHaveLength(1);
    expect(policy.deployments[0]).toMatchObject({
      flow: FLOW_ID,
      candidate: `${FLOW_ID}@2`,
      trafficPercent: 10,
      receiptId: outcome.receiptId,
    });
    // The real manager accepted the entry on reload — the loop is closed.
    expect(canaryManager.enabled).toBe(true);
    const status = canaryManager.status();
    expect(status).toHaveLength(1);
    expect(status[0]).toMatchObject({
      flow: FLOW_ID,
      candidate: `${FLOW_ID}@2`,
      rolledBack: false,
    });
  });
});
